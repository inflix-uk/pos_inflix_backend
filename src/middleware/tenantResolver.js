/**
 * Resolves the tenant (shop) for every request and runs the rest of the request in an
 * AsyncLocalStorage context so tenant models hit that shop's database (tenant_<subdomain>).
 *
 * Where the tenant comes from (no per-tenant env vars):
 *   - Origin header      https://fonfix.inflix.uk  -> fonfix  (browser calling the shared API domain)
 *   - Host header        fonfix.inflix.uk          -> fonfix  (API reached through the shop's own host)
 *   - X-Tenant-Id header fonfix                    -> fonfix  (server-to-server, e.g. Next.js route handlers)
 * "www.fonfix.inflix.uk" is treated as "fonfix". Reserved names (api, www, platform, ...)
 * are never tenants. If X-Tenant-Id is sent alongside Origin/Host they must agree, otherwise 400.
 *
 * The tenant must exist in the platform master DB (see lib/tenantRegistry). Unknown shops
 * get 404 TENANT_NOT_FOUND before any route runs, so a random subdomain can no longer
 * create an empty tenant_<x> database. Suspension is enforced by the auth middleware
 * (which lets platform admins through), and the resolved status is exposed on req.tenantStatus.
 *
 * Requests with no tenant at all (localhost, curl to the API domain) fall back to the
 * TENANT_ID env var (default "default"), as before. That is a dev convenience only.
 */
const mongoose = require('mongoose');
const config = require('../config');
const tenantContext = require('../lib/tenantContext');
const tenantRegistry = require('../lib/tenantRegistry');

const dbPrefix = config.tenantDbPrefix || 'tenant_';

const DEFAULT_RESERVED = [
    'api', 'www', 'admin', 'platform', 'platformapi', 'platform-api', 'console', 'app',
    'mail', 'smtp', 'ftp', 'cdn', 'static', 'assets', 'posbackendapi', 'backend', 'status',
    'docs', 'help', 'support', 'billing', 'dashboard', 'coolify', 'traefik'
];
const RESERVED = new Set([
    ...DEFAULT_RESERVED,
    ...String(process.env.RESERVED_SUBDOMAINS || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean)
]);
const TENANT_RE = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;

function normaliseTenantId(raw) {
    let id = String(raw || '').trim().toLowerCase();
    if (id.startsWith('www.')) id = id.slice(4);
    if (!id || RESERVED.has(id) || !TENANT_RE.test(id)) return null;
    return id;
}

/** "fonfix.inflix.uk" -> "fonfix"; "www.fonfix.inflix.uk" -> "fonfix"; anything else -> null */
function tenantFromHostname(hostname, domain = config.tenantUrlDomain) {
    const host = String(hostname || '').split(':')[0].trim().toLowerCase().replace(/\.$/, '');
    if (!domain || !host.endsWith('.' + domain)) return null;
    let sub = host.slice(0, -(domain.length + 1));
    if (sub.startsWith('www.')) sub = sub.slice(4);
    if (sub.includes('.')) return null;
    return normaliseTenantId(sub);
}

function tenantFromOrigin(origin) {
    if (!origin) return null;
    try {
        return tenantFromHostname(new URL(origin).hostname);
    } catch (_) {
        return null;
    }
}

/**
 * Pick the candidate tenant for a request.
 * Browser source first: Origin, else Host. X-Tenant-Id must agree with it when both exist.
 * @returns {{ tenantId: string|null, fromHostOnly?: boolean, error?: string }}
 */
function resolveTenantId(req) {
    const fromOrigin = tenantFromOrigin(req.headers.origin);
    // Raw Host header, not req.hostname: req.hostname honours X-Forwarded-Host, which any client can set.
    const fromHost = fromOrigin ? null : tenantFromHostname(req.headers.host);
    const browserTenant = fromOrigin || fromHost;

    const rawHeader = (req.headers['x-tenant-id'] || '').toString().trim();
    const fromHeader = rawHeader ? normaliseTenantId(rawHeader) : null;
    if (rawHeader && !fromHeader) return { tenantId: null, error: 'Invalid X-Tenant-Id' };

    if (browserTenant && fromHeader && browserTenant !== fromHeader) {
        return { tenantId: null, error: `Conflicting tenant (${browserTenant} vs ${fromHeader})` };
    }
    const tenantId = browserTenant || fromHeader || null;
    return { tenantId, fromHostOnly: !!tenantId && tenantId === fromHost && !fromHeader };
}

function enterTenant(req, tenantId, next) {
    const tenantDb = mongoose.connection.useDb(dbPrefix + tenantId, { useCache: true });
    req.tenantId = tenantId;
    req.tenantDb = tenantDb;
    tenantContext.run({ tenantDb, tenantId }, () => next());
}

function enterFallback(req, next) {
    // No shop on the request: localhost / direct API call. Dev fallback (TENANT_ID, default "default").
    req.resolvedTenant = null;
    return enterTenant(req, config.tenantId || 'default', next);
}

async function tenantResolver(req, res, next) {
    const { tenantId, fromHostOnly, error } = resolveTenantId(req);
    if (error) {
        return res.status(400).json({ success: false, message: error, code: 'TENANT_MISMATCH' });
    }
    if (!tenantId) return enterFallback(req, next);

    let tenant;
    try {
        tenant = await tenantRegistry.lookupTenant(tenantId);
    } catch (e) {
        console.error(`[tenantResolver] lookup failed for '${tenantId}': ${e.message}`);
        return res.status(503).json({ success: false, message: 'Service temporarily unavailable', code: 'TENANT_LOOKUP_FAILED' });
    }
    if (!tenant) {
        // A Host that is not a shop is most likely the API's own hostname (e.g. posbackendapi.inflix.uk
        // under a name we do not reserve). Treat it like "no tenant" instead of failing every request.
        if (fromHostOnly) return enterFallback(req, next);
        return res.status(404).json({
            success: false,
            message: `Shop not found: ${tenantId}. Check the web address.`,
            code: 'TENANT_NOT_FOUND'
        });
    }

    req.resolvedTenant = { tenantId, subdomain: tenantId, status: tenant.status };
    req.tenantStatus = tenant.status;
    return enterTenant(req, tenantId, next);
}

module.exports = tenantResolver;
module.exports.resolveTenantId = resolveTenantId;
module.exports.tenantFromHostname = tenantFromHostname;
module.exports.normaliseTenantId = normaliseTenantId;
module.exports.RESERVED_SUBDOMAINS = RESERVED;
