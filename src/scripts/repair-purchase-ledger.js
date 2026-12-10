/**
 * Repairs supplier statements damaged by the purchase delete / edit bugs (fixed in code):
 *
 *  1. Deleted purchases: deleting a purchase removed the purchase but left its supplier ledger lines
 *     (the purchase credit and any payment taken with it), so the statement kept showing it and the
 *     amount payable stayed inflated.
 *       → those lines are soft-deleted (deletedAt set), exactly as a delete now does.
 *  2. Edited purchases: editing a purchase or removing an item changed its total but never the
 *     amount on its ledger line.
 *       → the ledger line's amount is set to the purchase total.
 *     Skipped (reported only) when the stored total doesn't match the purchase's own items, because
 *     then it isn't clear which figure is right.
 *  3. Purchases moved to another supplier: the ledger lines stayed on the old supplier.
 *       → the lines are moved to the purchase's current supplier.
 *
 * Dry run by default: prints what would change and writes nothing. Re-running after --apply finds
 * nothing left to do.
 *
 * Usage:
 *   node src/scripts/repair-purchase-ledger.js --tenant tbm                 # dry run, one tenant
 *   node src/scripts/repair-purchase-ledger.js --tenant tbm --apply         # write changes
 *   node src/scripts/repair-purchase-ledger.js --tenant tbm --only deleted  # one kind: deleted|amount|supplier
 *   node src/scripts/repair-purchase-ledger.js                              # dry run, all tenants
 * Requires: MONGODB_URI
 */

require('dotenv').config();
const mongoose = require('mongoose');

const config = require('../config');
const tenantContext = require('../lib/tenantContext');
const cache = require('../lib/cache');
const Purchase = require('../models/Purchase');
const Supplier = require('../models/Supplier');
const LedgerEntry = require('../models/LedgerEntry');

const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const EPS = 0.005;
const money = (n) => `£${round2(n).toFixed(2)}`;
const idOf = (v) => (v && v._id ? v._id : v) || null;
const KINDS = ['deleted', 'amount', 'supplier'];

function parseArgs(argv) {
    const args = { apply: false, tenant: null, only: null };
    for (let i = 0; i < argv.length; i++) {
        if (argv[i] === '--apply') args.apply = true;
        else if (argv[i] === '--tenant') args.tenant = argv[++i];
        else if (argv[i] === '--only') args.only = argv[++i];
    }
    if (args.only && !KINDS.includes(args.only)) {
        console.error(`--only must be one of: ${KINDS.join(', ')}`);
        process.exit(1);
    }
    return args;
}

/** Same total the purchase controller computes from items. */
function itemsTotal(purchase) {
    let total = 0;
    for (const it of purchase.items || []) {
        if (it.isOtherItem) {
            const q = Number(it.quantity);
            total += (Number(it.purchasePrice) || 0) * (Number.isFinite(q) && q > 0 ? q : 1);
        } else {
            const n = Array.isArray(it.imeis) && it.imeis.length ? it.imeis.length : 1;
            total += (Number(it.purchasePrice) || 0) * n;
        }
    }
    return round2(total);
}

/** Plans every change for the current tenant without writing. */
async function planTenant(only) {
    const plan = { softDelete: [], setAmount: [], moveSupplier: [], notes: [], warnings: [], suppliers: new Map() };
    const want = (k) => !only || only === k;

    const lines = await LedgerEntry.find({
        accountType: 'supplier',
        type: { $in: ['purchase', 'payment_out'] },
        referenceId: { $ne: null },
        deletedAt: null
    }).lean();
    if (lines.length === 0) return plan;

    // Only references that have a 'purchase' line are purchases; payment_out lines from elsewhere are left alone.
    const purchaseRefs = [...new Set(lines.filter((l) => l.type === 'purchase').map((l) => String(l.referenceId)))];
    const purchases = await Purchase.find({ _id: { $in: purchaseRefs } })
        .select('purchaseNumber grandTotal supplier account items.isOtherItem items.quantity items.purchasePrice items.imeis')
        .lean();
    const byId = new Map(purchases.map((p) => [String(p._id), p]));

    const names = new Map();
    const nameOf = async (id) => {
        const k = String(id);
        if (!names.has(k)) {
            const s = await Supplier.findById(id).select('name contactPerson').lean();
            names.set(k, s ? [s.name, s.contactPerson].filter(Boolean).join(' · ') : `supplier ${k}`);
        }
        return names.get(k);
    };
    const addSupplier = (id, delta) => {
        const k = String(id);
        plan.suppliers.set(k, round2((plan.suppliers.get(k) || 0) + delta));
    };

    for (const ref of purchaseRefs) {
        const refLines = lines.filter((l) => String(l.referenceId) === ref);
        const purchaseLines = refLines.filter((l) => l.type === 'purchase');
        const label = purchaseLines[0]?.referenceLabel || ref;
        const purchase = byId.get(ref);

        if (!purchase) {
            if (!want('deleted')) continue;
            for (const l of refLines) {
                plan.softDelete.push(l._id);
                addSupplier(l.accountId, -Number(l.amount || 0));
                plan.notes.push(`${label} (deleted purchase): remove ${l.type} line ${money(l.amount)} from ${await nameOf(l.accountId)}`);
            }
            continue;
        }

        if (want('amount')) {
            const stored = round2(purchase.grandTotal);
            const fromItems = itemsTotal(purchase);
            for (const l of purchaseLines) {
                if (Math.abs(round2(l.amount) - stored) < EPS) continue;
                if (Math.abs(stored - fromItems) >= EPS) {
                    plan.warnings.push(`${label}: ledger ${money(l.amount)}, purchase total ${money(stored)}, items add up to ${money(fromItems)}. Not changed, check by hand.`);
                    continue;
                }
                plan.setAmount.push({ _id: l._id, amount: stored });
                addSupplier(l.accountId, stored - Number(l.amount || 0));
                plan.notes.push(`${label}: ${await nameOf(l.accountId)} ledger ${money(l.amount)} → ${money(stored)}`);
            }
        }

        if (want('supplier')) {
            const owner = idOf(purchase.supplier || purchase.account);
            if (!owner) continue;
            for (const l of refLines) {
                if (String(l.accountId) === String(owner)) continue;
                plan.moveSupplier.push({ _id: l._id, accountId: owner });
                addSupplier(l.accountId, -Number(l.amount || 0));
                addSupplier(owner, Number(l.amount || 0));
                plan.notes.push(`${label}: move ${l.type} line ${money(l.amount)} from ${await nameOf(l.accountId)} to ${await nameOf(owner)}`);
            }
        }
    }
    return plan;
}

async function applyPlan(tenantId, plan) {
    const now = new Date();
    if (plan.softDelete.length) {
        await LedgerEntry.updateMany({ _id: { $in: plan.softDelete }, deletedAt: null }, { $set: { deletedAt: now } });
    }
    for (const a of plan.setAmount) await LedgerEntry.updateOne({ _id: a._id }, { $set: { amount: a.amount } });
    for (const m of plan.moveSupplier) await LedgerEntry.updateOne({ _id: m._id }, { $set: { accountId: m.accountId } });
    await cache.bumpMany(['accounts:list', 'accounts:statement', 'purchases:list'], tenantId);
}

async function balanceReport(plan, applied) {
    const out = [];
    for (const [supplierId, delta] of plan.suppliers) {
        if (Math.abs(delta) < EPS) continue;
        const s = await Supplier.findById(supplierId).select('name contactPerson').lean();
        const entries = await LedgerEntry.find({ accountType: 'supplier', accountId: supplierId, deletedAt: null }).select('amount').lean();
        const now = round2(entries.reduce((sum, e) => sum + (Number(e.amount) || 0), 0));
        const label = s ? [s.name, s.contactPerson].filter(Boolean).join(' · ') : supplierId;
        out.push(applied
            ? `  ${label}: payable now ${money(now)} (change ${delta >= 0 ? '+' : ''}${money(delta)})`
            : `  ${label}: payable ${money(now)} → ${money(now + delta)}`);
    }
    return out;
}

async function run() {
    const args = parseArgs(process.argv.slice(2));
    await mongoose.connect(process.env.MONGODB_URI);
    const prefix = config.tenantDbPrefix || 'tenant_';
    const { databases } = await mongoose.connection.db.admin().listDatabases();
    let tenantDbs = databases.map((d) => d.name).filter((n) => n.startsWith(prefix));
    if (args.tenant) {
        const wanted = `${prefix}${args.tenant}`;
        if (!tenantDbs.includes(wanted)) {
            console.error(`No database ${wanted}. Tenants: ${tenantDbs.map((n) => n.slice(prefix.length)).join(', ')}`);
            process.exit(1);
        }
        tenantDbs = [wanted];
    }
    console.log(args.apply ? 'APPLY — writing changes' : 'DRY RUN — nothing will be written (pass --apply to write)');

    for (const dbName of tenantDbs) {
        const tenantId = dbName.slice(prefix.length);
        const tenantDb = mongoose.connection.useDb(dbName, { useCache: true });
        await tenantContext.run({ tenantDb, tenantId }, async () => {
            const plan = await planTenant(args.only);
            if (plan.notes.length === 0 && plan.warnings.length === 0) {
                console.log(`\n[${tenantId}] nothing to repair`);
                return;
            }
            console.log(`\n[${tenantId}]`);
            plan.notes.forEach((n) => console.log(`  ${n}`));
            plan.warnings.forEach((w) => console.log(`  ⚠ ${w}`));
            if (args.apply) await applyPlan(tenantId, plan);
            const balances = await balanceReport(plan, args.apply);
            if (balances.length) {
                console.log('  Supplier balances:');
                balances.forEach((l) => console.log(l));
            }
        });
    }

    await mongoose.disconnect();
    process.exit(0);
}

if (require.main === module) {
    run().catch((err) => {
        console.error(err);
        process.exit(1);
    });
}

module.exports = { planTenant, itemsTotal };
