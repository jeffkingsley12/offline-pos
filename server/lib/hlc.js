/**
 * Hybrid Logical Clock (HLC) Implementation
 * Provides causal ordering in distributed systems.
 * Format: [timestamp]:[counter]:[nodeId]
 */

const MAX_COUNT = 99999; // Maximum counter value (5 digits padded)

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
        if (typeof str !== 'string' || !str.includes(':')) {
            throw new Error(`Invalid HLC format: ${str}`);
        }
        const parts = str.split(':');
        const ts = parseInt(parts[0]);
        const count = parseInt(parts[1]);
        if (isNaN(ts) || isNaN(count)) {
            throw new Error(`Invalid HLC format (NaN component): ${str}`);
        }
        const node = parts.slice(2).join(':'); // Handle nodeIds containing colons (e.g., MAC addresses)
        return new HLC(ts, count, node);
    }

    /**
     * Compare two HLCs
     * Returns > 0 if a > b, < 0 if a < b, 0 if equal
     */
    static compare(aStr, bStr) {
        if (aStr === bStr) return 0;
        return aStr < bStr ? -1 : 1;
    }

    static ZERO = '000000000000000:00000:0';
}

class HLCManager {
    constructor(nodeId) {
        this.nodeId = nodeId;
        this.lastHLC = new HLC(0, 0, nodeId);
    }

    /**
     * Generate a new HLC for a local event
     */
    now() {
        const wallTime = Date.now();

        // HLC GUARD: Prevent backward clock movement
        let effectiveTime = wallTime > this.lastHLC.ts ? wallTime : this.lastHLC.ts;

        let newCount;
        if (effectiveTime > this.lastHLC.ts) {
            newCount = 0;
        } else {
            newCount = this.lastHLC.count + 1;
        }

        // FIX (M-1): When counter overflows, advance the timestamp by 1ms and
        // reset the counter instead of throwing.
        if (newCount > MAX_COUNT) {
            effectiveTime = this.lastHLC.ts + 1;
            newCount = 0;
            console.warn(`⚠️ HLC counter overflow, advanced timestamp to ${effectiveTime}`);
        }

        this.lastHLC = new HLC(effectiveTime, newCount, this.nodeId);
        return this.lastHLC.toString();
    }

    /**
     * Update the local clock based on a received remote HLC
     */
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
        return this.lastHLC.toString();
    }
}

// Singleton for server node
const serverHLC = new HLCManager('server');

module.exports = {
    HLC,
    HLCManager,
    serverHLC
};
