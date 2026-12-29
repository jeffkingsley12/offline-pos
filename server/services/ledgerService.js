const { nanoid } = require('nanoid');
const { serverHLC } = require('../lib/hlc');

/**
 * Standard Account Names with normal balance conventions
 * Debit-Normal: Assets, Expenses (DEBIT increases balance)
 * Credit-Normal: Liabilities, Equity, Revenue (CREDIT increases balance)
 */
const ACCOUNTS = {
    CASH: 'Assets:Cash',                    // Debit-normal
    AR: 'Assets:AccountsReceivable',       // Debit-normal
    SALES: 'Revenue:Sales',                // Credit-normal
    INVENTORY: 'Assets:Inventory',         // Debit-normal
    COGS: 'Expenses:CostOfGoodsSold'       // Debit-normal
};

/**
 * Normal balance convention for each account prefix
 * Maps account prefix to its normal balance side: 'DEBIT' or 'CREDIT'
 */
const ACCOUNT_NORMAL_BALANCE = {
    'Assets:': 'DEBIT',
    'Expenses:': 'DEBIT',
    'Liabilities:': 'CREDIT',
    'Equity:': 'CREDIT',
    'Revenue:': 'CREDIT'
};

function getAccountNormalBalance(accountId) {
    for (const [prefix, normal] of Object.entries(ACCOUNT_NORMAL_BALANCE)) {
        if (accountId.startsWith(prefix)) {
            return normal;
        }
    }
    // Default to debit-normal for unknown accounts (safe conservative choice)
    return 'DEBIT';
}
/**
 * Record a double-entry transaction in the ledger
 * @param {Object} db - SQLite database connection
 * @param {Object} params
 * @param {Array} params.entries - List of entries { accountId, type, amount, description }
 * @param {string} params.referenceType - 'SALE' | 'PAYMENT' | 'ADJUSTMENT'
 * @param {string} params.referenceId - ID of the source document
 */
function recordTransaction(db, { entries, referenceType, referenceId, hlc: providedHlc = null }) {
    // Validate entries array
    if (!Array.isArray(entries) || entries.length === 0) {
        throw new Error('entries must be a non-empty array');
    }

    // Validate each entry
    for (const entry of entries) {
        if (entry.type !== 'DEBIT' && entry.type !== 'CREDIT') {
            throw new Error(`Invalid entry type: ${entry.type}; must be DEBIT or CREDIT`);
        }
        if (typeof entry.amount !== 'number' || isNaN(entry.amount) || entry.amount < 0) {
            throw new Error(`Invalid entry amount: ${entry.amount}; must be a non-negative number`);
        }
        if (!entry.accountId) {
            throw new Error('entry.accountId is required');
        }
    }

    // Validate double-entry balance: debits must equal credits
    const debitTotal = entries.filter(e => e.type === 'DEBIT').reduce((s, e) => s + e.amount, 0);
    const creditTotal = entries.filter(e => e.type === 'CREDIT').reduce((s, e) => s + e.amount, 0);
    if (Math.abs(debitTotal - creditTotal) > 0.001) {
        throw new Error(`Unbalanced transaction: debits ${debitTotal} ≠ credits ${creditTotal}`);
    }

    const hlc = providedHlc || serverHLC.now();

    // FIX: Wrap all ledger entry inserts in a single database transaction.
    //      The original code inserted each entry in its own implicit transaction,
    //      meaning a failure mid-way (e.g. on the second of four entries) would
    //      leave the ledger in a partially-written, unbalanced state — violating
    //      the fundamental double-entry invariant and corrupting account balances.
    //
    //      If the caller is already inside a transaction (better-sqlite3 supports
    //      nested transactions via savepoints), this transaction becomes a
    //      savepoint automatically, which is the desired behaviour.
    const insertEntries = db.transaction(() => {
        // Use a sequence counter to ensure deterministic ordering within the transaction
        // Since all entries share the same HLC timestamp, we need a monotonic sequence
        // to guarantee consistent balance_after calculation order
        let entrySeq = 0;

        for (const entry of entries) {
            // 1. Get current balance for the account to calculate balance_after
            const lastEntry = db.prepare(`
                SELECT balance_after FROM ledger_entries
                WHERE account_id = ?
                ORDER BY created_at DESC, entry_seq DESC
                LIMIT 1
            `).get(entry.accountId);

            let currentBalance = lastEntry ? lastEntry.balance_after : 0;

             // 2. Calculate new balance using normal balance convention
             // Debit-normal accounts (Assets, Expenses): DEBIT increases, CREDIT decreases
             // Credit-normal accounts (Liabilities, Equity, Revenue): CREDIT increases, DEBIT decreases
             const normalBalance = getAccountNormalBalance(entry.accountId);
             let balanceAfter;
             if (entry.type === normalBalance) {
                 balanceAfter = currentBalance + entry.amount;
             } else {
                 balanceAfter = currentBalance - entry.amount;
             }

            // 3. Insert entry with sequence number for deterministic ordering
            db.prepare(`
                INSERT INTO ledger_entries (
                    id, account_id, type, amount, balance_after,
                    reference_type, reference_id, description, created_at, entry_seq, updated_hlc
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            `).run(
                nanoid(),
                entry.accountId,
                entry.type,
                entry.amount,
                balanceAfter,
                referenceType,
                referenceId,
                entry.description || null,
                hlc,
                entrySeq++,
                hlc
            );
        }
    });

    insertEntries();
}

/**
 * Get the current balance of an account
 */
function getAccountBalance(db, accountId) {
    const row = db.prepare(`
        SELECT balance_after FROM ledger_entries 
        WHERE account_id = ? 
        ORDER BY created_at DESC, id DESC 
        LIMIT 1
    `).get(accountId);
    
    return row ? row.balance_after : 0;
}

module.exports = {
    ACCOUNTS,
    recordTransaction,
    getAccountBalance
};
