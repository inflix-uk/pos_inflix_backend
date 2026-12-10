module.exports = {
    port: process.env.PORT || 5000,
    nodeEnv: process.env.NODE_ENV || 'development',
    jwtSecret: process.env.JWT_SECRET,
    jwtExpire: process.env.JWT_EXPIRE || '90d',
    platformJwtSecret: process.env.PLATFORM_JWT_SECRET || (process.env.JWT_SECRET ? process.env.JWT_SECRET + '_platform' : undefined),
    platformJwtExpire: process.env.PLATFORM_JWT_EXPIRE || process.env.JWT_EXPIRE || '90d',
    bcryptSaltRounds: parseInt(process.env.BCRYPT_SALT_ROUNDS) || 10,
    mongodbUri: process.env.MONGODB_URI,
    tenantDbPrefix: process.env.TENANT_DB_PREFIX || 'tenant_',
    // Platform (centralised entitlements + usage). One POS instance serves every tenant;
    // the tenant comes from the request (see middleware/tenantResolver).
    platformBaseUrl: process.env.PLATFORM_BASE_URL || '',
    platformSharedSecret: process.env.PLATFORM_SHARED_SECRET || '',
    // Dev only: tenant used when the request carries no subdomain (localhost).
    tenantId: process.env.TENANT_ID || 'default',
    // Shops live at <subdomain>.<tenantUrlDomain>; the subdomain picks DB tenant_<subdomain>.
    tenantUrlDomain: (process.env.TENANT_URL_DOMAIN || 'inflix.uk').trim().toLowerCase(),
    // Platform master DB holding the `tenants` collection (written by the platform console).
    masterDbName: process.env.MASTER_DB_NAME || 'inflix_master',
    // true = only tenants with a platform record are served (no legacy fallback).
    tenantStrict: String(process.env.TENANT_STRICT || '').toLowerCase() === 'true',
    platformTimeoutMs: parseInt(process.env.PLATFORM_TIMEOUT_MS, 10) || 5000,
    platformEntitlementsCacheTtlSec: parseInt(process.env.PLATFORM_ENTITLEMENTS_CACHE_TTL_SEC, 10) || 60,
    platformEntitlementsMaxStaleSec: parseInt(process.env.PLATFORM_ENTITLEMENTS_MAX_STALE_SEC, 10) || 900
};
