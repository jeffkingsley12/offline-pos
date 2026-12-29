const { HLC } = require('./hlc');
function compareHLC(a, b) { return !a || !b ? (a ? 1 : b ? -1 : 0) : HLC.compare(a, b); }

class LWWRegister {
    constructor(value = null, hlc = '000000000000000:00000:0') { this.value = value; this.hlc = hlc; }
    merge(incomingValue, incomingHLC) {
        if (compareHLC(incomingHLC, this.hlc) > 0) {
            this.value = incomingValue; this.hlc = incomingHLC;
            return { changed: true };
        }
        return { changed: false };
    }
    toJSON() { return { value: this.value, hlc: this.hlc }; }
    static fromJSON(json) { return json ? new LWWRegister(json.value, json.hlc) : new LWWRegister(); }
}

class PNCounter {
    constructor() { this.p = {}; this.n = {}; }
    increment(node, delta, hlc) {
        if (!this.p[node] || compareHLC(hlc, this.p[node].hlc) > 0) {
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

class ORSet {
    constructor() { this.adds = {}; this.removes = {}; }
    add(tag, hlc) { if (!this.adds[tag] || compareHLC(hlc, this.adds[tag]) > 0) this.adds[tag] = hlc; }
    remove(tag, hlc) { if (!this.removes[tag] || compareHLC(hlc, this.removes[tag]) > 0) this.removes[tag] = hlc; }
    has(tag) {
        const addHlc = this.adds[tag], removeHlc = this.removes[tag];
        return addHlc && (!removeHlc || compareHLC(addHlc, removeHlc) > 0);
    }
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

module.exports = { LWWRegister, PNCounter, ORSet, compareHLC };
