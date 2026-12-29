/**
 * Hybrid Logical Clock (HLC) Implementation for Client
 * Provides causal ordering in distributed systems.
 * Format: [timestamp]:[counter]:[nodeId]
 * 
 * This is a lightweight client-side HLC that works alongside the server HLC.
 * The client uses its deviceId as the node identifier.
 */

const MAX_COUNT = 99999;

class HLC {
    constructor(timestamp, counter, nodeId) {
        this.ts = timestamp;
        this.count = counter;
        this.node = nodeId;
    }

    toString() {
        return `${this.ts.toString().padStart(15, '0')}:${this.count.toString().padStart(5, '0')}:${this.node}`;
    }

    static parse(str) {
        // FIX (M-2): Validate input to prevent NaN propagation from malformed strings.
        // A malformed HLC would cause all comparisons to return 0 (equal),
        // effectively disabling LWW conflict resolution.
        if (typeof str !== 'string' || !str.includes(':')) {
            throw new Error(`Invalid HLC format: ${str}`);
        }
        const parts = str.split(':');
        const ts = parseInt(parts[0]);
        const count = parseInt(parts[1]);
        if (isNaN(ts) || isNaN(count)) {
            throw new Error(`Invalid HLC format (NaN component): ${str}`);
        }
        const node = parts.slice(2).join(':');
        return new HLC(ts, count, node);
    }

    /**
     * Compare two HLCs (strings or objects)
     * Returns > 0 if a > b, < 0 if a < b, 0 if equal
     */
    static compare(a, b) {
        if (!a && !b) return 0;
        if (!a) return -1;
        if (!b) return 1;
        
        // Parse HLC strings if needed (format: "timestamp:counter:nodeId")
        const aParsed = typeof a === 'string' ? HLC.parse(a) : a;
        const bParsed = typeof b === 'string' ? HLC.parse(b) : b;
        
        // Compare timestamp first
        if (aParsed.ts !== bParsed.ts) {
            return aParsed.ts - bParsed.ts;
        }
        // Then counter
        if (aParsed.count !== bParsed.count) {
            return aParsed.count - bParsed.count;
        }
        // Finally nodeId (lexicographic)
        if (aParsed.node < bParsed.node) return -1;
        if (aParsed.node > bParsed.node) return 1;
        return 0;
    }
}

class HLCManager {
    constructor(nodeId, restoredHLC = null) {
        this.nodeId = nodeId;
        // Restore from persisted state or start fresh
        this.lastHLC = restoredHLC || new HLC(0, 0, nodeId);
        if (restoredHLC) {
            console.log(`🕐 HLC restored: ${this.lastHLC.toString()}`);
        }
    }

    /**
     * Serialize HLC state for persistence
     */
    serialize() {
        return {
            ts: this.lastHLC.ts,
            count: this.lastHLC.count,
            node: this.lastHLC.node
        };
    }

    /**
     * Deserialize HLC state from storage
     */
    static deserialize(data, nodeId) {
        if (!data || !data.ts) return null;
        return new HLC(data.ts, data.count, nodeId);
    }

    now() {
        const wallTime = Date.now();

        // HLC GUARD: Prevent backward clock movement
        // If system clock was manually adjusted backward, use last timestamp
        let effectiveTime = wallTime > this.lastHLC.ts ? wallTime : this.lastHLC.ts;
        
        if (wallTime < this.lastHLC.ts) {
            console.warn(`⚠️ HLC backward clock detected: wallTime ${wallTime} < lastHLC.ts ${this.lastHLC.ts}. Using last timestamp to maintain monotonicity.`);
        }

        let newCount;
        if (effectiveTime > this.lastHLC.ts) {
            newCount = 0;
        } else {
            newCount = this.lastHLC.count + 1;
        }

        // FIX (M-1): When counter overflows, advance the timestamp by 1ms and
        // reset the counter instead of throwing. This prevents a sustained burst
        // of local events from permanently crashing the sync engine.
        if (newCount > MAX_COUNT) {
            effectiveTime = this.lastHLC.ts + 1;
            newCount = 0;
            console.warn(`⚠️ HLC counter overflow, advanced timestamp to ${effectiveTime}`);
        }

        this.lastHLC = new HLC(effectiveTime, newCount, this.nodeId);
        // Persist HLC state to prevent regression on engine restart
        this._persist();
        return this.lastHLC.toString();
    }

    /**
     * Persist HLC state to localStorage (lightweight, synchronous)
     */
    _persist() {
        try {
            if (typeof localStorage !== 'undefined') {
                localStorage.setItem('__hlc_state', JSON.stringify(this.serialize()));
            }
        } catch (e) {
            // Ignore quota errors or private mode
        }
    }

    update(remoteHLCStr) {
        const remote = HLC.parse(remoteHLCStr);
        const wallTime = Date.now();
        
        let newTs = Math.max(wallTime, Math.max(this.lastHLC.ts, remote.ts));
        
        let newCount;
        if (newTs === this.lastHLC.ts && newTs === remote.ts) {
            newCount = Math.max(this.lastHLC.count, remote.count) + 1;
        } else if (newTs === this.lastHLC.ts) {
            newCount = this.lastHLC.count + 1;
        } else if (newTs === remote.ts) {
            newCount = remote.count + 1;
        } else {
            newCount = 0;
        }

        // FIX (M-1): Graceful recovery on overflow during update too.
        if (newCount > MAX_COUNT) {
            newTs = Math.max(wallTime, Math.max(this.lastHLC.ts, remote.ts)) + 1;
            newCount = 0;
            console.warn(`⚠️ HLC counter overflow during update, advanced timestamp to ${newTs}`);
        }

        this.lastHLC = new HLC(newTs, newCount, this.nodeId);
        // Persist HLC state after updating from remote
        this._persist();
        return this.lastHLC.toString();
    }
}

// Singleton instance - will be initialized with clientId from metaStore
let clientHLC = null;

export async function initHLC(clientId) {
    // Restore HLC state from persistence to prevent regression on engine restart
    let restoredHLC = null;
    try {
        if (typeof localStorage !== 'undefined') {
            const saved = localStorage.getItem('__hlc_state');
            if (saved) {
                const data = JSON.parse(saved);
                // Only restore if nodeId matches (prevents cross-device contamination)
                if (data.node === clientId) {
                    restoredHLC = HLCManager.deserialize(data, clientId);
                } else {
                    console.log(`🕐 HLC node mismatch (saved: ${data.node}, current: ${clientId}), starting fresh`);
                }
            }
        }
    } catch (e) {
        console.warn('⚠️ Failed to restore HLC state:', e);
    }

    clientHLC = new HLCManager(clientId || 'unknown', restoredHLC);
    // Expose globally for stores to access without circular dependencies
    if (typeof window !== 'undefined') {
        window.__hlc = clientHLC;
    }
    return clientHLC;
}

export function getHLC() {
    if (!clientHLC) {
        throw new Error('HLC not initialized. Call initHLC(clientId) first.');
    }
    return clientHLC;
}

export function now() {
    return getHLC().now();
}

export function update(remoteHLC) {
    return getHLC().update(remoteHLC);
}

export { HLC, HLCManager };
