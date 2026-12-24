/**
 * VAT on normal sales: the maths, tax-option mapping, server-side enforcement on edit, refund
 * price and the thermal receipt. No DB: models are mocked.
 */
jest.mock('../src/services/salesTransactionService', () => ({
    resolveCostsForSaleItems: jest.fn(async (items) => items.map(() => ({ unit_cost_at_sale: 0, cost_missing: false }))),
    createSaleInTransaction: jest.fn(async (session, saleData) => ({ sale: { _id: 'new', reference: 'INV-1', ...saleData }, timings: {} })),
}));
jest.mock('../src/services/transactionService', () => ({ runWithTransaction: jest.fn(async (fn) => fn(null)) }));
jest.mock('../src/utils/returnedToSupplierQueries', () => ({ findBlockingReturnedToSupplierAmong: jest.fn(async () => []) }));
jest.mock('../src/utils/activeSoldSerialQueries', () => ({ findActiveSoldSerialsAmong: jest.fn(async () => []) }));
jest.mock('../src/utils/effectiveRetailMode', () => ({ getEffectiveRetailModeEnabled: jest.fn(async () => false) }));
jest.mock('../src/services/auditService', () => ({ logFromReq: jest.fn(async () => {}), log: jest.fn(async () => {}) }));
jest.mock('../src/services/activityLogService', () => ({ logFromReq: jest.fn(async () => {}), log: jest.fn(async () => {}), contextFromReq: () => ({}) }));
jest.mock('../src/services/metricsService', () => ({ saleTotalEditDelta: jest.fn(async () => {}), incrementSaleCreated: jest.fn(async () => {}) }));
jest.mock('../src/lib/cache', () => {
    const actual = jest.requireActual('../src/lib/cache');
    return { ...actual, bumpMany: jest.fn(async () => {}), bumpNs: jest.fn(async () => {}) };
});

const Sale = require('../src/models/Sale');
const Purchase = require('../src/models/Purchase');
const Product = require('../src/models/Product');
const Location = require('../src/models/Location');
const GeneralSettings = require('../src/models/GeneralSettings');
const AboutSettings = require('../src/models/AboutSettings');
const { createSale, updateSale, getReturnLines } = require('../src/controllers/salesController');
const { updateSalesVat } = require('../src/controllers/generalSettingsController');
const { computeSaleVat, treatmentFromTax, resolveTreatment, splitLineByTreatment } = require('../src/utils/saleVat');
const { applyVatToSaleItems, soldOnMarginKeys } = require('../src/services/saleVatService');
const { buildReceiptEscpos } = require('../src/utils/escposReceipt');

const std = (price, quantity = 1, rate = 20) => ({ price, quantity, vatScheme: 'vat', vatRate: rate });
const margin = (price, quantity = 1) => ({ price, quantity, vatScheme: 'margin', vatRate: 0 });

// Models are tenant proxies, which jest.spyOn cannot patch; assign and delete instead.
const stubbed = [];
function stub(model, method, fn) {
    model[method] = fn;
    stubbed.push([model, method]);
}
afterEach(() => { while (stubbed.length) { const [m, k] = stubbed.pop(); delete m[k]; } });

/** Purchases: IMEI "111" bought on the margin scheme, "222" with normal VAT. */
function mockPurchases() {
    const tax = (name, rate) => ({ _id: name, name, rate, type: 'percentage' });
    const docs = [{ items: [
        { _id: 'a'.repeat(24), imeis: ['111'], tax: tax('Marginal VAT', 0) },
        { _id: 'b'.repeat(24), imeis: ['222'], tax: tax('Normal VAT', 20) },
    ] }];
    const chain = { sort: () => chain, populate: () => chain, lean: async () => docs };
    stub(Purchase, 'find', () => (chain));
}

function mockRes() {
    const res = { status: jest.fn(() => res), json: jest.fn(() => res) };
    return res;
}
const rethrow = (err) => { if (err) throw err; };

describe('computeSaleVat', () => {
    test('prices that include VAT: the total is unchanged and VAT is taken from inside it', () => {
        const r = computeSaleVat([std(120)], { pricesInclude: true });
        expect(r).toMatchObject({ subtotal: 120, total: 120, tax: 20 });
        expect(r.summary).toEqual([{ scheme: 'vat', rate: 20, net: 100, vat: 20, gross: 120 }]);
    });

    test('prices before VAT: VAT is added on top', () => {
        expect(computeSaleVat([std(100, 2)], { pricesInclude: false })).toMatchObject({ subtotal: 200, total: 240, tax: 40 });
    });

    test('margin and exempt lines never carry VAT', () => {
        const r = computeSaleVat([std(120), margin(300), { price: 50, quantity: 1, vatScheme: 'exempt' }], { pricesInclude: true });
        expect(r).toMatchObject({ total: 470, tax: 20 });
        expect(r.lines.map((l) => l.vat)).toEqual([20, 0, 0]);
    });

    test('a discount is shared across the lines and lowers the VAT', () => {
        const r = computeSaleVat([std(120), margin(120)], { pricesInclude: true, discount: 24 });
        expect(r.total).toBe(240);
        expect(r.lines.map((l) => l.gross)).toEqual([108, 108]);
        expect(r.tax).toBe(18);
    });

    test('lines always add up to the summary and the amount paid, to the penny', () => {
        for (let n = 0; n < 300; n += 1) {
            const items = Array.from({ length: 1 + (n % 6) }, (_, i) => (i % 3 === 2
                ? margin(((n * 37 + i * 991) % 9000) / 100)
                : std(((n * 53 + i * 577) % 9000) / 100, 1 + (i % 3), i % 2 ? 5 : 20)));
            const discount = (n % 40) * 1.37;
            const r = computeSaleVat(items, { pricesInclude: n % 2 === 0, discount });
            const cents = (list, k) => list.reduce((s, x) => s + Math.round(x[k] * 100), 0);
            const paid = Math.round(r.total * 100) - Math.min(Math.round(discount * 100), Math.round(r.total * 100));
            expect(cents(r.lines, 'gross')).toBe(paid);
            expect(cents(r.summary, 'gross')).toBe(paid);
            expect(cents(r.lines, 'net') + cents(r.lines, 'vat')).toBe(paid);
            expect(cents(r.lines, 'vat')).toBe(Math.round(r.tax * 100));
        }
    });
});

describe('treatment of an item', () => {
    test.each([
        [{ name: 'Marginal VAT', rate: 0 }, { scheme: 'margin', rate: 0 }],
        [{ name: 'Margin', rate: 20 }, { scheme: 'margin', rate: 0 }],
        [{ name: 'Normal VAT', rate: 20 }, { scheme: 'vat', rate: 20 }],
        [{ name: 'Zero rated', rate: 0 }, { scheme: 'vat', rate: 0 }],
        [{ name: 'VAT exempt', rate: 0 }, { scheme: 'exempt', rate: 0 }],
        // Unusable options fall back to standard VAT rather than selling at 0%.
        [{ name: 'Normal VAT', rate: 0 }, null],
        [{ name: 'Eco fee', rate: 2, type: 'fixed' }, null],
        [null, null],
    ])('%j', (tax, expected) => expect(treatmentFromTax(tax)).toEqual(expected));

    test('an item bought with VAT cannot be moved into the margin scheme', () => {
        const vat = { scheme: 'vat', rate: 20 };
        const marginT = { scheme: 'margin', rate: 0 };
        expect(resolveTreatment(marginT, vat)).toEqual(vat);
        expect(resolveTreatment(marginT, null)).toEqual(marginT);
        expect(resolveTreatment(vat, marginT)).toEqual(vat);
        expect(resolveTreatment(null, null)).toEqual(vat);
    });

    test('a line mixing margin and VAT units is split', () => {
        const parts = splitLineByTreatment(
            { sku: 'X', price: 100, quantity: 3, serialNumbers: ['1', '2', '3'] },
            (s) => (s === '2' ? { scheme: 'margin', rate: 0 } : { scheme: 'vat', rate: 20 })
        );
        expect(parts.map((p) => [p.serialNumbers, p.quantity, p.vatScheme])).toEqual([[['1', '3'], 2, 'vat'], [['2'], 1, 'margin']]);
    });

    test('the tax option comes from the purchase of each IMEI', async () => {
        mockPurchases();
        const r = await applyVatToSaleItems(
            [{ sku: 'P', price: 120, quantity: 2, serialNumbers: ['111', '222'] }],
            { tenantId: 't', pricesInclude: true, discount: 0 }
        );
        expect(r.items.map((i) => [i.serialNumbers, i.vatScheme, i.vatAmount])).toEqual([[['111'], 'margin', 0], [['222'], 'vat', 20]]);
        expect(r).toMatchObject({ total: 240, tax: 20 });
    });
});

test('an edit keeps units already sold on the margin scheme there, but not newly added VAT units', async () => {
    mockPurchases();
    const r = await applyVatToSaleItems(
        [{ sku: 'P', price: 120, quantity: 2, serialNumbers: ['222', '333'], vatScheme: 'margin' }],
        { tenantId: 't', pricesInclude: true, discount: 0, soldOnMargin: soldOnMarginKeys([{ sku: 'P', serialNumbers: ['222'], vatScheme: 'margin' }]) }
    );
    expect(r.tax).toBe(0);
    const added = await applyVatToSaleItems(
        [{ sku: 'P', price: 120, quantity: 1, serialNumbers: ['222'], vatScheme: 'margin' }],
        { tenantId: 't', pricesInclude: true, discount: 0, soldOnMargin: soldOnMarginKeys([{ sku: 'P', serialNumbers: ['111'], vatScheme: 'margin' }]) }
    );
    expect(added.tax).toBe(20);
});

describe('createSale', () => {
    const { createSaleInTransaction } = require('../src/services/salesTransactionService');
    async function create(settings, body) {
        createSaleInTransaction.mockClear();
        stub(GeneralSettings, 'getSettings', async () => ({ allowNegativeStock: true, ...settings }));
        stub(Location, 'findById', () => ({ select: () => ({ lean: async () => ({ _id: 'l', isActive: true }) }), lean: async () => ({ _id: 'l', isActive: true }) }));
        const res = mockRes();
        await createSale({
            tenantId: 't', headers: {}, query: {},
            user: { _id: '65f0a1b2c3d4e5f6a7b8c9d1', id: '65f0a1b2c3d4e5f6a7b8c9d1', role: 'admin' },
            body: { type: 'retail', locationId: '65f0a1b2c3d4e5f6a7b8c9d2', paymentMethod: 'cash', ...body },
        }, res, rethrow);
        return { res, saved: createSaleInTransaction.mock.calls[0]?.[1] };
    }
    const items = [{ sku: 'CASE', name: 'Case', price: 100, quantity: 1, brandModel: 'X' }];

    test('VAT off: the sale is stored exactly as sent, with no VAT fields', async () => {
        const { saved } = await create({}, { items, subtotal: 100, tax: 0, total: 100 });
        expect(saved).toMatchObject({ subtotal: 100, tax: 0, total: 100 });
        expect(saved.vat).toBeUndefined();
        expect(new Sale(saved).toObject().vat).toBeUndefined();
        expect(new Sale(saved).toObject().items[0]).not.toHaveProperty('vatScheme');
    });

    test('VAT on: the server works out the VAT and keeps it on the sale', async () => {
        const { saved } = await create({ vatRegistered: true, vatPricesInclude: false }, { items, subtotal: 100, tax: 0, total: 120 });
        expect(saved).toMatchObject({ subtotal: 100, tax: 20, total: 120 });
        const doc = new Sale(saved).toObject();
        expect(doc.vat).toMatchObject({ applied: true, pricesInclude: false, summary: [{ scheme: 'vat', rate: 20, net: 100, vat: 20, gross: 120 }] });
        expect(doc.items[0]).toMatchObject({ vatScheme: 'vat', vatRate: 20, vatAmount: 20 });
    });

    test('a screen that charged a different total is refused, both ways round', async () => {
        const stale = await create({ vatRegistered: true, vatPricesInclude: false }, { items, total: 100 });
        expect(stale.res.status).toHaveBeenCalledWith(409);
        expect(stale.saved).toBeUndefined();
        const switchedOff = await create({}, { items: [{ ...items[0], vatScheme: 'vat', vatRate: 20 }], total: 120 });
        expect(switchedOff.res.status).toHaveBeenCalledWith(409);
    });
});

describe('updateSale', () => {
    async function edit(sale, body) {
        const doc = {
            _id: '65f0a1b2c3d4e5f6a7b8c9d0', tenantId: 't', type: 'retail', status: 'active', reference: 'INV-1',
            customerId: null, locationId: null, discount: 0, payments: {}, ...sale,
            save: jest.fn(async () => doc),
            toObject() { const { save, toObject, ...rest } = doc; return JSON.parse(JSON.stringify(rest)); },
        };
        stub(Sale, 'findOne', async () => doc);
        stub(Product, 'findOneAndUpdate', async () => (null));
        stub(Product, 'findOne', async () => (null));
        const res = mockRes();
        await updateSale({ params: { id: doc._id }, tenantId: 't', user: { _id: 'u', id: 'u', role: 'cashier' }, body }, res, rethrow);
        return { doc, res };
    }
    const vatSale = {
        items: [{ sku: 'A', name: 'A', price: 100, quantity: 1, serialNumbers: [], vatScheme: 'vat', vatRate: 20, vatAmount: 20 }],
        subtotal: 100, tax: 20, total: 120, vat: { applied: true, pricesInclude: false, summary: [] },
    };

    test('a VAT sale is recalculated on the price basis it was sold on', async () => {
        const { doc } = await edit(vatSale, { items: [{ sku: 'A', name: 'A', price: 200, quantity: 1, vatScheme: 'vat', vatRate: 20 }], total: 240, tax: 0 });
        expect(doc).toMatchObject({ subtotal: 200, tax: 40, total: 240 });
        expect(doc.items[0].vatAmount).toBe(40);
    });

    test('changing only the discount moves the VAT too', async () => {
        const { doc } = await edit(vatSale, { discount: 12 });
        expect(doc).toMatchObject({ total: 120, tax: 18, discount: 12 });
        expect(doc.items[0].vatAmount).toBe(18);
    });

    test('an older sale without VAT is left alone', async () => {
        const { doc } = await edit(
            { items: [{ sku: 'A', name: 'A', price: 100, quantity: 1 }], tax: 0, total: 100 },
            { items: [{ sku: 'A', name: 'A', price: 90, quantity: 1 }], total: 90, tax: 0 }
        );
        expect(doc).toMatchObject({ total: 90, tax: 0 });
        expect(doc.vat).toBeUndefined();
        expect(doc.items[0]).not.toHaveProperty('vatScheme');
    });
});

describe('getReturnLines', () => {
    async function price(vat) {
        stub(Sale, 'findOne', () => ({ lean: async () => ({ _id: 's', reference: '', vat, items: [{ sku: 'A', name: 'A', ...std(100, 2) }] }) }));
        const res = mockRes();
        await getReturnLines({ params: { id: 's' }, tenantId: 't' }, res, rethrow);
        return res.json.mock.calls[0][0].data.lines[0].price;
    }
    test('refunds the VAT that was added on top, and only then', async () => {
        expect(await price({ applied: true, pricesInclude: false })).toBe(120);
        expect(await price({ applied: true, pricesInclude: true })).toBe(100);
        expect(await price(undefined)).toBe(100);
    });
});

describe('thermal receipt', () => {
    const settings = { companyName: 'Shop', vatNumber: 'GB123456789' };
    test('shows VAT per rate, the VAT number and the margin scheme wording', () => {
        const sale = {
            reference: 'INV-1', items: [{ name: 'Case', ...std(10) }, { name: 'iPhone', ...margin(300) }],
            subtotal: 310, total: 312, tax: 2, discount: 0, vat: { applied: true, pricesInclude: false },
        };
        const text = buildReceiptEscpos(sale, settings).toString('latin1');
        expect(text).toMatch(/VAT 20% in GBP 12\.00:\s+GBP 2\.00/);
        expect(text).toMatch(/Margin scheme items:\s+GBP 300\.00/);
        expect(text).toContain('Margin scheme - second hand goods');
        expect(text).toContain('VAT no. GB123456789');
    });
    test('is unchanged for a sale without VAT', () => {
        const sale = { reference: 'INV-1', items: [{ name: 'Case', price: 10, quantity: 1 }], subtotal: 10, total: 10, tax: 0 };
        expect(buildReceiptEscpos(sale, settings)).toEqual(buildReceiptEscpos(sale, { companyName: 'Shop' }));
    });
});

describe('turning VAT on', () => {
    async function save(body, { aboutNumber = '', missing = 1 } = {}) {
        const about = { vatNumber: aboutNumber, save: jest.fn(async () => {}) };
        const settings = { vatRegistered: false, vatPricesInclude: true, save: jest.fn(async () => {}) };
        stub(AboutSettings, 'getSettings', async () => (about));
        stub(GeneralSettings, 'getSettings', async () => (settings));
        stub(Location, 'countDocuments', async (q) => (q.vatNumber ? missing : 1));
        const res = mockRes();
        await updateSalesVat({ tenantId: 't', user: { _id: 'u' }, body }, res, rethrow);
        return { res, about, settings };
    }
    test('needs a VAT number', async () => {
        const { res, settings } = await save({ vatRegistered: true, vatPricesInclude: true });
        expect(res.status).toHaveBeenCalledWith(400);
        expect(settings.save).not.toHaveBeenCalled();
    });
    test('refuses a number that is not a UK VAT number', async () => {
        const { res } = await save({ vatRegistered: true, vatPricesInclude: true, vatNumber: '12345' });
        expect(res.status).toHaveBeenCalledWith(400);
    });
    test('saves the number and the setting', async () => {
        const { res, about, settings } = await save({ vatRegistered: true, vatPricesInclude: false, vatNumber: 'gb 123 4567 89' });
        expect(res.status).toHaveBeenCalledWith(200);
        expect(about.vatNumber).toBe('GB123456789');
        expect(settings).toMatchObject({ vatRegistered: true, vatPricesInclude: false });
    });
    test('is off by default', () => {
        const doc = new GeneralSettings();
        expect(doc.vatRegistered).toBe(false);
    });
});
