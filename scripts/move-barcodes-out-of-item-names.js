/**
 * Move barcodes that were scanned into a non-serial purchase line's Name into its Barcode field.
 * e.g. name "6438409110596 NOKIA 105 UK MODEL 1GB NEW ACT" -> name "NOKIA 105 UK MODEL 1GB NEW ACT",
 *      barcode "6438409110596". A name that was only a barcode becomes brand + model + attributes.
 *
 * Dry run by default: prints every change and writes nothing. Add --apply to write.
 * A line is skipped when it already has a different barcode, or when the barcode is already
 * on another line of the same parcel.
 *
 * Usage (on the backend container):
 *   TENANT_ID=tbm node scripts/move-barcodes-out-of-item-names.js
 *   TENANT_ID=tbm node scripts/move-barcodes-out-of-item-names.js --apply
 *   node scripts/move-barcodes-out-of-item-names.js --all-tenants          (every tenant_* database)
 */
require('dotenv').config();
const mongoose = require('mongoose');
const config = require('../src/config');
const tenantContext = require('../src/lib/tenantContext');
const { moveBarcodesOutOfNames } = require('../src/utils/barcodeInName');

const APPLY = process.argv.includes('--apply');
const ALL = process.argv.includes('--all-tenants');
const NAME_HAS_BARCODE = /(^|\s)\d{8,14}(\s|$)/;

async function tenantIds(dbPrefix) {
    if (!ALL) {
        const ids = String(process.env.TENANT_ID || '').split(',').map((s) => s.trim()).filter(Boolean);
        if (ids.length === 0) {
            console.error('Set TENANT_ID=<shop> (comma-separated for several) or pass --all-tenants');
            process.exit(1);
        }
        return ids;
    }
    const { databases } = await mongoose.connection.db.admin().listDatabases({ nameOnly: true });
    return databases.map((d) => d.name).filter((n) => n.startsWith(dbPrefix)).map((n) => n.slice(dbPrefix.length));
}

async function runTenant(tenantId, dbPrefix) {
    const tenantDb = mongoose.connection.useDb(`${dbPrefix}${tenantId}`, { useCache: true });
    let lines = 0;
    await tenantContext.run({ tenantDb, tenantId }, async () => {
        const Purchase = require('../src/models/Purchase');
        const purchases = await Purchase.find({
            tenantId,
            items: { $elemMatch: { isOtherItem: true, name: { $regex: NAME_HAS_BARCODE } } }
        }).select('purchaseNumber items').lean();

        for (const p of purchases) {
            const before = p.items || [];
            const after = moveBarcodesOutOfNames(before);
            for (let i = 0; i < before.length; i++) {
                if (after[i] === before[i]) continue;
                const cur = before[i];
                const next = after[i];
                lines += 1;
                console.log(`  [${tenantId}] ${p.purchaseNumber} line ${i + 1}`);
                console.log(`    name:    "${cur.name || ''}" -> "${next.name || ''}"`);
                console.log(`    barcode: "${cur.barcode || ''}" -> "${next.barcode || ''}"`);
                if (APPLY) {
                    const update = { $set: { 'items.$.barcode': next.barcode } };
                    if (next.name) update.$set['items.$.name'] = next.name;
                    else update.$unset = { 'items.$.name': '' };
                    await Purchase.updateOne({ _id: p._id, tenantId, 'items._id': cur._id }, update);
                }
            }
        }
        console.log(`[${tenantId}] parcels with a barcode-like name: ${purchases.length}, lines ${APPLY ? 'updated' : 'to update'}: ${lines}`);
    });
    return lines;
}

async function run() {
    if (!process.env.MONGODB_URI) {
        console.error('MONGODB_URI missing');
        process.exit(1);
    }
    await mongoose.connect(process.env.MONGODB_URI);
    const dbPrefix = config.tenantDbPrefix || 'tenant_';
    console.log(`Mode: ${APPLY ? 'APPLY' : 'DRY-RUN (nothing is written; add --apply to write)'}`);
    let total = 0;
    for (const id of await tenantIds(dbPrefix)) total += await runTenant(id, dbPrefix);
    console.log(`Done. ${total} line(s) ${APPLY ? 'updated' : 'would be updated'}.`);
    await mongoose.disconnect();
}

run().catch(async (err) => {
    console.error(err);
    await mongoose.disconnect().catch(() => {});
    process.exit(1);
});
