#!/usr/bin/env node
/**
 * Analytics Replay CLI
 * 
 * Rebuilds projections from event log for a specific tenant or all tenants.
 * Usage:
 *   node replayAnalytics.js --tenant=<tenantId>
 *   node replayAnalytics.js --all
 *   node replayAnalytics.js --tenant=<tenantId> --dry-run  # Count events without rebuilding
 */

const { replayProjections, acquireAnalyticsLock, releaseAnalyticsLock } = require('../services/analyticsService');
const { getMasterDb } = require('../lib/masterDb');

function parseArgs() {
    const args = process.argv.slice(2);
    const options = {
        tenant: null,
        all: false,
        dryRun: false,
        force: false
    };

    for (const arg of args) {
        if (arg.startsWith('--tenant=')) {
            options.tenant = arg.split('=')[1];
        } else if (arg === '--all') {
            options.all = true;
        } else if (arg === '--dry-run') {
            options.dryRun = true;
        } else if (arg === '--force') {
            options.force = true;
        } else if (arg === '--help') {
            console.log(`
Analytics Replay Tool

Usage:
  node replayAnalytics.js --tenant=<tenantId>   Replay specific tenant
  node replayAnalytics.js --all               Replay all tenants
  node replayAnalytics.js --tenant=<id> --dry-run  Count events without replaying

Options:
  --tenant=<id>    Target specific tenant
  --all            Target all tenants
  --dry-run        Count events without modifying projections
  --force          Force replay even if tenant is locked (DANGER: stops worker)
  --help           Show this help
            `);
            process.exit(0);
        }
    }

    if (!options.tenant && !options.all) {
        console.error('❌ Error: Must specify --tenant=<id> or --all');
        process.exit(1);
    }

    return options;
}

async function getTenantIds() {
    const masterDb = getMasterDb();
    const tenants = masterDb.prepare('SELECT id FROM tenants').all();
    return tenants.map(t => t.id);
}

async function countEvents(tenantId) {
    const { getAnalyticsDb } = require('../lib/analyticsDb');
    const db = getAnalyticsDb();
    
    const result = db.prepare('SELECT COUNT(*) as count FROM analytics_event_log WHERE tenant_id = ?').get(tenantId);
    return result.count;
}

async function main() {
    const options = parseArgs();

    console.log('🔄 Analytics Replay Tool');
    console.log('========================\n');

    const tenantIds = options.all ? await getTenantIds() : [options.tenant];

    if (tenantIds.length === 0) {
        console.log('No tenants found.');
        process.exit(0);
    }

    console.log(`Found ${tenantIds.length} tenant(s) to process\n`);

    for (const tenantId of tenantIds) {
        console.log(`📊 Tenant: ${tenantId}`);
        
        const eventCount = await countEvents(tenantId);
        console.log(`   Events in log: ${eventCount}`);

        if (options.dryRun) {
            console.log(`   [DRY RUN - no changes made]\n`);
            continue;
        }

        if (eventCount === 0) {
            console.log(`   ⚠️ No events found, skipping\n`);
            continue;
        }

        // Acquire lock (or force)
        if (options.force) {
            console.log(`   ⚠️ FORCE: Bypassing lock check (worker may be running)`);
            // Try to acquire anyway, but don't fail if already locked
            acquireAnalyticsLock(tenantId, 'replay-force');
        } else {
            if (!acquireAnalyticsLock(tenantId, 'replay')) {
                console.log(`   ❌ Tenant is locked (another replay in progress?)\n`);
                continue;
            }
        }

        try {
            const startTime = Date.now();
            const result = await replayProjections(tenantId);
            const duration = Date.now() - startTime;
            console.log(`   ✅ Replayed ${result.totalProcessed} events in ${duration}ms`);
        } catch (err) {
            console.error(`   ❌ Replay failed: ${err.message}`);
        } finally {
            // Always release lock
            releaseAnalyticsLock(tenantId);
        }

        console.log('');
    }

    console.log('========================');
    console.log('Replay complete!');
}

main().catch(err => {
    console.error('❌ Fatal error:', err);
    process.exit(1);
});
