/**
 * Lists every shop database (tenant_<x>) and whether the platform console knows about it.
 * Read-only. Use it before setting TENANT_STRICT=true:
 *   - "platform"  : has a record in inflix_master.tenants  -> served
 *   - "LEGACY"    : DB has users but no platform record     -> served only while TENANT_STRICT is off
 *   - "EMPTY"     : DB has no users and no platform record  -> not served (junk from old visits; safe to drop after checking)
 * Usage: npm run tenants:audit
 */
require('dotenv').config();
const mongoose = require('mongoose');
const config = require('../config');

async function main() {
    const uri = process.env.MONGODB_URI || process.env.MONGO_URI;
    if (!uri) throw new Error('MONGODB_URI is not set');
    await mongoose.connect(uri);
    const client = mongoose.connection.client;
    const prefix = config.tenantDbPrefix || 'tenant_';

    const { databases } = await client.db().admin().listDatabases({ nameOnly: true });
    const dbTenants = databases.map((d) => d.name).filter((n) => n.startsWith(prefix) && n.length > prefix.length).map((n) => n.slice(prefix.length));

    const master = await client.db(config.masterDbName).collection('tenants')
        .find({}, { projection: { tenantId: 1, tenantSubdomain: 1, status: 1 } }).toArray();
    const bySub = new Map();
    for (const t of master) bySub.set(String(t.tenantSubdomain || t.tenantId), t);

    const all = [...new Set([...dbTenants, ...bySub.keys()])].sort();
    const rows = [];
    for (const id of all) {
        const rec = bySub.get(id);
        const hasDb = dbTenants.includes(id);
        const users = hasDb ? await client.db(prefix + id).collection('users').estimatedDocumentCount() : 0;
        let state;
        if (rec) state = rec.status === 'suspended' ? 'platform (suspended)' : 'platform';
        else state = users > 0 ? 'LEGACY' : 'EMPTY';
        if (rec && rec.tenantId && rec.tenantId !== id) state += ` (platform tenantId=${rec.tenantId}!)`;
        rows.push({ subdomain: id, db: hasDb ? prefix + id : '(none)', users, state });
    }
    console.table(rows);
    const legacy = rows.filter((r) => r.state === 'LEGACY').map((r) => r.subdomain);
    if (legacy.length) {
        console.log(`\n${legacy.length} legacy shop(s) without a platform record: ${legacy.join(', ')}`);
        console.log('Add them in the platform console (same subdomain) before setting TENANT_STRICT=true.');
    } else {
        console.log('\nEvery shop with users has a platform record. TENANT_STRICT=true is safe.');
    }
    await mongoose.disconnect();
}

main().catch((e) => { console.error(e.message); process.exit(1); });
