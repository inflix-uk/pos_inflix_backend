/**
 * Runtime tenant resolution from the request (no per-tenant env vars).
 */
jest.mock('../src/lib/tenantRegistry', () => ({ lookupTenant: jest.fn(), invalidate: jest.fn() }));

const tenantRegistry = require('../src/lib/tenantRegistry');
const tenantContext = require('../src/lib/tenantContext');
const tenantResolver = require('../src/middleware/tenantResolver');
const { resolveTenantId, tenantFromHostname } = tenantResolver;

function mockRes() {
    const res = { statusCode: 200, body: null };
    res.status = (c) => { res.statusCode = c; return res; };
    res.json = (b) => { res.body = b; return res; };
    return res;
}
function run(headers) {
    const req = { headers };
    const res = mockRes();
    return new Promise((resolve) => {
        const next = () => resolve({ req, res, store: tenantContext.getStore(), nextCalled: true });
        Promise.resolve(tenantResolver(req, res, next)).then(() => {
            if (res.body) resolve({ req, res, nextCalled: false });
        });
    });
}

beforeEach(() => {
    tenantRegistry.lookupTenant.mockReset();
    tenantRegistry.lookupTenant.mockImplementation(async (id) => {
        if (id === 'fonfix') return { tenantId: 'fonfix', status: 'active', source: 'master' };
        if (id === 'paused') return { tenantId: 'paused', status: 'suspended', source: 'master' };
        return null;
    });
});

describe('tenantFromHostname', () => {
    it('maps <shop>.inflix.uk and www.<shop>.inflix.uk to the shop', () => {
        expect(tenantFromHostname('fonfix.inflix.uk')).toBe('fonfix');
        expect(tenantFromHostname('FONFIX.inflix.uk:443')).toBe('fonfix');
        expect(tenantFromHostname('www.fonfix.inflix.uk')).toBe('fonfix');
    });
    it('ignores reserved names, the apex, other domains and deeper names', () => {
        expect(tenantFromHostname('posbackendapi.inflix.uk')).toBeNull();
        expect(tenantFromHostname('www.inflix.uk')).toBeNull();
        expect(tenantFromHostname('inflix.uk')).toBeNull();
        expect(tenantFromHostname('fonfix.evil.com')).toBeNull();
        expect(tenantFromHostname('a.b.inflix.uk')).toBeNull();
        expect(tenantFromHostname('localhost')).toBeNull();
    });
});

describe('resolveTenantId', () => {
    it('uses Origin when the browser calls the shared API domain', () => {
        expect(resolveTenantId({ headers: { origin: 'https://fonfix.inflix.uk', host: 'posbackendapi.inflix.uk' } }).tenantId).toBe('fonfix');
    });
    it('rejects X-Tenant-Id that disagrees with Origin', () => {
        const r = resolveTenantId({ headers: { origin: 'https://fonfix.inflix.uk', 'x-tenant-id': 'techvox' } });
        expect(r.error).toMatch(/Conflicting/);
    });
    it('accepts X-Tenant-Id alone (server-to-server)', () => {
        expect(resolveTenantId({ headers: { 'x-tenant-id': 'fonfix', host: 'posbackendapi.inflix.uk' } }).tenantId).toBe('fonfix');
    });
    it('does not trust X-Forwarded-Host', () => {
        expect(resolveTenantId({ headers: { host: 'posbackendapi.inflix.uk', 'x-forwarded-host': 'fonfix.inflix.uk' } }).tenantId).toBeNull();
    });
});

describe('tenantResolver middleware', () => {
    it('routes a known shop to tenant_<shop> inside the tenant context', async () => {
        const { req, store, nextCalled } = await run({ origin: 'https://fonfix.inflix.uk' });
        expect(nextCalled).toBe(true);
        expect(req.tenantId).toBe('fonfix');
        expect(store.tenantId).toBe('fonfix');
        expect(req.tenantDb.name).toBe('tenant_fonfix');
        expect(req.resolvedTenant).toEqual({ tenantId: 'fonfix', subdomain: 'fonfix', status: 'active' });
    });
    it('returns 404 TENANT_NOT_FOUND for an unknown shop', async () => {
        const { res, nextCalled } = await run({ origin: 'https://test158.inflix.uk' });
        expect(nextCalled).toBe(false);
        expect(res.statusCode).toBe(404);
        expect(res.body.code).toBe('TENANT_NOT_FOUND');
    });
    it('lets a suspended shop through to auth (which blocks it) and marks the status', async () => {
        const { req, nextCalled } = await run({ origin: 'https://paused.inflix.uk' });
        expect(nextCalled).toBe(true);
        expect(req.tenantStatus).toBe('suspended');
    });
    it('treats an unknown Host (API own name) as no tenant instead of failing', async () => {
        const { req, nextCalled } = await run({ host: 'pos-api.inflix.uk' });
        expect(nextCalled).toBe(true);
        expect(req.resolvedTenant).toBeNull();
    });
    it('falls back to TENANT_ID on localhost', async () => {
        const { req, nextCalled } = await run({ host: 'localhost:5001' });
        expect(nextCalled).toBe(true);
        expect(req.tenantId).toBe(process.env.TENANT_ID || 'default');
        expect(tenantRegistry.lookupTenant).not.toHaveBeenCalled();
    });
    it('returns 503 when the registry is unreachable', async () => {
        tenantRegistry.lookupTenant.mockRejectedValueOnce(new Error('down'));
        const { res } = await run({ origin: 'https://fonfix.inflix.uk' });
        expect(res.statusCode).toBe(503);
    });
    it('returns 400 on conflicting tenant sources', async () => {
        const { res } = await run({ origin: 'https://fonfix.inflix.uk', 'x-tenant-id': 'techvox' });
        expect(res.statusCode).toBe(400);
    });
});

describe('protect: token bound to its shop', () => {
    it('rejects a token issued for another shop before touching the DB', async () => {
        process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret';
        const config = require('../src/config');
        config.jwtSecret = config.jwtSecret || process.env.JWT_SECRET;
        const jwt = require('jsonwebtoken');
        const { protect } = require('../src/middleware/auth');
        const token = jwt.sign({ id: '507f1f77bcf86cd799439011', tid: 'fonfix' }, config.jwtSecret);
        const req = { headers: { authorization: `Bearer ${token}` }, tenantId: 'techvox' };
        const res = mockRes();
        const next = jest.fn();
        await protect(req, res, next);
        expect(next).not.toHaveBeenCalled();
        expect(res.statusCode).toBe(401);
        expect(res.body.code).toBe('TENANT_TOKEN_MISMATCH');
    });
});
