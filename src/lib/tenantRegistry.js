/**
 * Tenant registry: answers "is this subdomain a real shop, and is it active?"
 *
 * Source of truth is the platform master DB (`inflix_master.tenants`, written by the
 * platform console's "Create tenant"). Results are cached per tenant so the lookup
 * costs one Mongo query per tenant per minute, not one per request.
 *
 * Legacy fallback: shops created before the platform console existed may have no
 * master record. Unless TENANT_STRICT=true, a subdomain whose `tenant_<sub>` DB
 * already has users is treated as an active legacy tenant, so existing shops keep
 * working. Run `npm run tenants:audit` to list them, add them in the platform
 * console, then set TENANT_STRICT=true.
 */
const mongoose = require('mongoose');
const config = require('../config');

const FOUND_TTL_MS = 60 * 1000;
const NOT_FOUND_TTL_MS = 15 * 1000;
const MAX_ENTRIES = 2000;

const cache = new Map(); // tenantId -> { value, expiresAt }
const inflight = new Map(); // tenantId -> Promise

function masterDb() {
    return mongoose.connection.client.db(config.masterDbName || 'inflix_master');
}

function tenantDb(tenantId) {
    return mongoose.connection.client.db((config.tenantDbPrefix || 'tenant_') + tenantId);
}

async function lookupUncached(tenantId) {
    const rec = await masterDb().collection('tenants').findOne(
        { $or: [{ tenantSubdomain: tenantId }, { tenantId }] },
        { projection: { tenantId: 1, tenantSubdomain: 1, status: 1 } }
    );
    if (rec) {
        if (rec.tenantId && rec.tenantId !== tenantId) {
            // The POS stores data in tenant_<subdomain>. If the platform record uses a
            // different tenantId, platform-side edits land in another DB. Flag it loudly.
            console.warn(`[tenantRegistry] subdomain '${tenantId}' maps to platform tenantId '${rec.tenantId}'; POS uses DB ${(config.tenantDbPrefix || 'tenant_') + tenantId}`);
        }
        return { tenantId, status: rec.status === 'suspended' ? 'suspended' : 'active', source: 'master' };
    }
    if (config.tenantStrict) return null;

    // Legacy shop: no master record, but its DB exists and has users.
    const users = await tenantDb(tenantId).collection('users').estimatedDocumentCount();
    if (users > 0) {
        console.warn(`[tenantRegistry] '${tenantId}' has no platform record; allowed as legacy tenant (add it in the platform console, then set TENANT_STRICT=true)`);
        return { tenantId, status: 'active', source: 'legacy' };
    }
    return null;
}

/**
 * @param {string} tenantId - normalised subdomain (lowercase)
 * @returns {Promise<{tenantId: string, status: 'active'|'suspended', source: 'master'|'legacy'}|null>}
 *   null when the tenant does not exist. Throws when the DB is unreachable.
 */
async function lookupTenant(tenantId) {
    const now = Date.now();
    const hit = cache.get(tenantId);
    if (hit && now < hit.expiresAt) return hit.value;
    if (inflight.has(tenantId)) return inflight.get(tenantId);

    const p = lookupUncached(tenantId)
        .then((value) => {
            if (cache.size >= MAX_ENTRIES) cache.delete(cache.keys().next().value);
            cache.set(tenantId, { value, expiresAt: Date.now() + (value ? FOUND_TTL_MS : NOT_FOUND_TTL_MS) });
            return value;
        })
        .finally(() => inflight.delete(tenantId));
    inflight.set(tenantId, p);
    return p;
}

function invalidate(tenantId) {
    if (tenantId == null) cache.clear();
    else cache.delete(tenantId);
}

module.exports = { lookupTenant, invalidate };
