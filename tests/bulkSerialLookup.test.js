/**
 * Bulk IMEI lookups must answer for every serial sent. They used to stop at 500 without saying so,
 * which left phones off the invoice. No DB: models are mocked.
 */

jest.mock('../src/services/serialIndexService', () => {
    const actual = jest.requireActual('../src/services/serialIndexService');
    return {
        ...actual,
        // Nothing indexed yet, so every serial goes through the purchase lookup.
        lookupSerials: jest.fn(async (_tenant, serials) => ({
            results: serials.map((serial) => ({ serial, status: 'not_found' })),
        })),
        upsertFromResult: jest.fn(async () => {}),
    };
});
jest.mock('../src/utils/returnedToSupplierQueries', () => {
    const actual = jest.requireActual('../src/utils/returnedToSupplierQueries');
    return { ...actual, findBlockingReturnedToSupplierAmong: jest.fn(async () => []) };
});

const Purchase = require('../src/models/Purchase');
const SoldSerial = require('../src/models/SoldSerial');
const {
    getFindInStockSerialsBatch,
    getPurchaseItemTaxes,
    legacyFindInStockSerials,
} = require('../src/controllers/purchaseController');

const serialNo = (i) => String(350000000000000 + i);
const serialList = (n) => Array.from({ length: n }, (_, i) => serialNo(i));
const SOLD = serialNo(750);

function call(handler, body) {
    return new Promise((resolve, reject) => {
        const res = {
            statusCode: 200,
            status(code) { this.statusCode = code; return this; },
            json(payload) { resolve({ status: this.statusCode, body: payload }); },
        };
        handler({ body, user: {}, headers: {}, query: {} }, res, reject);
    });
}

beforeEach(() => {
    const purchase = {
        _id: '65f0a1b2c3d4e5f6a7b8c9d0',
        createdAt: new Date('2026-09-16T15:48:00Z'),
        items: [{
            _id: '65f0a1b2c3d4e5f6a7b8c9d1',
            category: { name: 'Mobile Phones' },
            brand: 'APPLE',
            brandModel: 'IPHONE 15',
            purchasePrice: 140,
            salePrice: 165,
            tax: { _id: 't1', name: 'Marginal VAT', rate: 0 },
            imeis: serialList(1200),
        }],
    };
    const query = { sort: () => query, populate: () => query, lean: async () => [purchase] };
    // Models are Proxies (lib/tenantModel): assign mocks on the underlying model, delete afterwards.
    Purchase.find = jest.fn(() => query);
    SoldSerial.find = jest.fn(({ serialNumber }) => ({
        select: () => ({
            populate: () => ({
                lean: async () => (serialNumber.$in.includes(SOLD)
                    ? [{ serialNumber: SOLD, saleId: { reference: 'INV-1', customerName: 'Rehman', status: 'completed' } }]
                    : []),
            }),
        }),
    }));
});
afterEach(() => {
    delete Purchase.find;
    delete SoldSerial.find;
});

it('answers for all 1,201 serials, in the order they were sent', async () => {
    const serials = [...serialList(1200), 'UNKNOWN1'];
    const { status, body } = await call(getFindInStockSerialsBatch, { serials });

    expect(status).toBe(200);
    const { results } = body.data;
    expect(results.map((r) => r.serial)).toEqual(serials);
    expect(results.filter((r) => r.status === 'in_stock')).toHaveLength(1199);
    expect(results[750]).toMatchObject({ status: 'already_sold', soldInfo: { reference: 'INV-1' } });
    expect(results[1200].status).toBe('not_found');
});

it('refuses a list that is too long instead of shortening it', async () => {
    const { status, body } = await call(getFindInStockSerialsBatch, { serials: serialList(10001) });
    expect(status).toBe(400);
    expect(body.message).toMatch(/10001/);
});

it('the purchase lookup used by void and edit covers every serial', async () => {
    const results = await legacyFindInStockSerials(serialList(1200), 'shop');
    expect(results).toHaveLength(1200);
});

it('returns the purchase tax option for every serial', async () => {
    const { body } = await call(getPurchaseItemTaxes, { serials: serialList(1200) });
    expect(Object.keys(body.data.serials)).toHaveLength(1200);
    expect(body.data.serials[serialNo(1199)].name).toBe('Marginal VAT');
});
