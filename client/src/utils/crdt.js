import { HLC } from './hlc.js';

export function compareHLC(a, b) {
    if (!a) return b ? -1 : 0;
    if (!b) return 1;
    return HLC.compare(a, b);
}

export class LWWRegister {
    constructor(value = null, hlc = '000000000000000:00000:0') {
        this.value = value;
        this.hlc = hlc;
    }
    merge(incomingValue, incomingHLC) {
        if (compareHLC(incomingHLC, this.hlc) > 0) {
            this.value = incomingValue;
            this.hlc = incomingHLC;
            return { changed: true };
        }
        return { changed: false };
    }
    toJSON() { return { value: this.value, hlc: this.hlc }; }
    static fromJSON(json) { return json ? new LWWRegister(json.value, json.hlc) : new LWWRegister(); }
}

export class PNCounter {
    constructor() { this.p = {}; this.n = {}; }
    increment(node, delta, hlc) {
        if (!this.p[node] || compareHLC(hlc, this.p[node].hlc) > 0) {
            // FIX (C-2 REVERTED): PNCounter MUST accumulate. Absolute delta replacement
            // broke local state when multiple sales occurred before sync (10->9, then 9->9).
            // Idempotency on retry is handled by stable HLCs in the sync engine.
            const current = this.p[node]?.value || 0;
            this.p[node] = { value: current + delta, hlc };
        }
    }
    decrement(node, delta, hlc) {
        if (!this.n[node] || compareHLC(hlc, this.n[node].hlc) > 0) {
            const current = this.n[node]?.value || 0;
            this.n[node] = { value: current + delta, hlc };
        }
    }
    value() {
        const pSum = Object.values(this.p).reduce((s, v) => s + (v?.value || 0), 0);
        const nSum = Object.values(this.n).reduce((s, v) => s + (v?.value || 0), 0);
        return pSum - nSum;
    }
    toJSON() { return { p: this.p, n: this.n }; }
    static fromJSON(json) {
        const c = new PNCounter();
        // FIX: Deep clone to prevent mutation of original object's counters
        if (json?.p) c.p = JSON.parse(JSON.stringify(json.p));
        if (json?.n) c.n = JSON.parse(JSON.stringify(json.n));
        return c;
    }
}

export class ORSet {
    constructor() { this.adds = {}; this.removes = {}; }
    add(tag, hlc) { if (!this.adds[tag] || compareHLC(hlc, this.adds[tag]) > 0) this.adds[tag] = hlc; }
    remove(tag, hlc) { if (!this.removes[tag] || compareHLC(hlc, this.removes[tag]) > 0) this.removes[tag] = hlc; }
    has(tag) { return this.adds[tag] && (!this.removes[tag] || compareHLC(this.adds[tag], this.removes[tag]) > 0); }
    values() { return Object.keys(this.adds).filter(t => this.has(t)); }
    toJSON() { return { adds: this.adds, removes: this.removes }; }
    static fromJSON(json) {
        const s = new ORSet();
        // FIX: Deep clone to prevent mutation of original object's registers
        if (json?.adds) s.adds = JSON.parse(JSON.stringify(json.adds));
        if (json?.removes) s.removes = JSON.parse(JSON.stringify(json.removes));
        return s;
    }
}

export const ProductCRDT = {
    applyOp(product, op) {
        const { type, field, value, delta, node, hlc, action } = op;
        switch (type) {
            case 'lww': this._lww(product, field, value, hlc); break;
            case 'pn_counter': this._pn(product, field, delta, node, hlc); break;
            case 'or_set': this._orset(product, field, action, value, hlc); break;
        }
        if (!product.updated_hlc || compareHLC(hlc, product.updated_hlc) > 0) {
            product.updated_hlc = hlc;
        }
        return product;
    },
    mergeProduct(product, ops) {
        for (const op of (Array.isArray(ops) ? ops : [ops])) {
            this.applyOp(product, op);
        }
        return this.materialize(product);
    },
    materialize(product) {
        if (product.stock_p || product.stock_n) {
            product.stock = PNCounter.fromJSON({ p: product.stock_p, n: product.stock_n }).value();
        }
        if (product.tags_add || product.tags_remove) {
            product.tags = ORSet.fromJSON({ adds: product.tags_add, removes: product.tags_remove }).values();
        }
        return product;
    },
    bootstrap(product, clientId = 'server') {
        const hlc = product.updated_hlc || '0:0:0';
        if (product.stock !== undefined && !product.stock_p && !product.stock_n) {
            product.stock_p = { [clientId]: { value: product.stock, hlc } };
            product.stock_n = {};
        }
        if (!product._meta) product._meta = {};
        for (const f of ['name', 'price']) {
            if (product[f] !== undefined && !product._meta[f]) product._meta[f] = { hlc };
        }
        return product;
    },
    generateOps(product, prev = null, clientId, hlcInstance = null) {
        const ops = [];
        // FIX (M-7): Accept hlcInstance as a parameter instead of reading from
        // window.__hlc. Falls back to window.__hlc for backwards compatibility.
        const hlcSource = hlcInstance || (typeof window !== 'undefined' ? window.__hlc : null);
        // FIX: Use the product's own updated_hlc if it exists to ensure that
        // retries of the same pending change use the same HLC, providing idempotency.
        const hlc = product.updated_hlc || hlcSource?.now() || `${Date.now()}:0:client`;
        for (const f of ['name', 'price', 'category']) {
            if (product[f] !== undefined && (!prev || product[f] !== prev[f])) {
                ops.push({ type: 'lww', field: f, value: product[f], hlc });
            }
        }
        // Sync stock using absolute counter values for the current node (and 'initial' if it was repaired).
        // This provides idempotency and allows the server to repair corrupted accumulated counters.
        const pk = 'stock_p', nk = 'stock_n';
        const pCounters = product[pk] || {}, nCounters = product[nk] || {};
        const prevP = prev?.[pk] || {}, prevN = prev?.[nk] || {};

        // 1. Sync current node's counters
        if (pCounters[clientId]?.value !== prevP[clientId]?.value) {
            ops.push({ type: 'pn_counter', field: 'stock', delta: pCounters[clientId]?.value || 0, node: clientId, hlc });
        }
        if (nCounters[clientId]?.value !== prevN[clientId]?.value) {
            // Note: delta is positive in the op, the server's decrement handler will negate it
            ops.push({ type: 'pn_counter', field: 'stock', delta: -(nCounters[clientId]?.value || 0), node: clientId, hlc });
        }

        // 2. Sync 'initial' node if it was modified (e.g. by the data repair mechanism)
        if (pCounters['initial']?.value !== prevP['initial']?.value) {
            ops.push({ type: 'pn_counter', field: 'stock', delta: pCounters['initial']?.value || 0, node: 'initial', hlc });
        }
        
        // 3. Handle repairs: If the user cleared nodes, we must send 0-value ops to the server
        // to overwrite the corrupted counters there.
        for (const node of Object.keys(prevP)) {
            if (node !== clientId && node !== 'initial' && !pCounters[node]) {
                ops.push({ type: 'pn_counter', field: 'stock', delta: 0, node, hlc });
            }
        }
        for (const node of Object.keys(prevN)) {
            if (node !== clientId && node !== 'initial' && !nCounters[node]) {
                ops.push({ type: 'pn_counter', field: 'stock', delta: 0, node, hlc });
            }
        }
        return ops;
    },
    _lww(p, f, v, h) {
        if (!p._meta) p._meta = {};
        if (!p._meta[f]?.hlc || compareHLC(h, p._meta[f].hlc) > 0) { p[f] = v; p._meta[f] = { hlc: h }; }
    },
    _pn(p, f, d, n, h) {
        const pk = `${f}_p`, nk = `${f}_n`;
        if (!p[pk]) p[pk] = {};
        if (!p[nk]) p[nk] = {};
        // FIX: Use absolute delta value, not accumulated. Each node's counter
        // represents the total increment/decrement from that node, not a running sum.
        if (d > 0) {
            if (!p[pk][n] || compareHLC(h, p[pk][n].hlc) > 0) p[pk][n] = { value: Math.abs(d), hlc: h };
        } else if (d < 0) {
            if (!p[nk][n] || compareHLC(h, p[nk][n].hlc) > 0) p[nk][n] = { value: Math.abs(d), hlc: h };
        }
    },
    _orset(p, f, a, v, h) {
        const ak = `${f}_add`, rk = `${f}_remove`;
        if (!p[ak]) p[ak] = {};
        if (!p[rk]) p[rk] = {};
        if (a === 'add') { if (!p[ak][v] || compareHLC(h, p[ak][v]) > 0) p[ak][v] = h; }
        else if (a === 'remove') { if (!p[rk][v] || compareHLC(h, p[rk][v]) > 0) p[rk][v] = h; }
    }
};
