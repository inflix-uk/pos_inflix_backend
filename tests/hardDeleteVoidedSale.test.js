/**
 * Permanently deleting a sale gives its stock back once. A voided sale already did, so deleting it
 * must not add the stock a second time. No DB: models and services are replaced.
 */

jest.mock('../src/services/auditService', () => ({ logFromReq: jest.fn(async () => {}) }));
jest.mock('../src/services/activityLogService', () => ({ logFromReq: jest.fn(async () => {}) }));
jest.mock('../src/services/metricsService', () => ({ decrementSaleVoided: jest.fn(async () => {}) }));
jest.mock('../src/services/returnRestockService', () => ({
    ...jest.requireActual('../src/services/returnRestockService'),
    restockedBySku: jest.fn(async () => ({})),
}));
jest.mock('../src/lib/cache', () => {
    const actual = jest.requireActual('../src/lib/cache');
    return { ...actual, bumpMany: jest.fn(async () => {}), bumpNs: jest.fn(async () => {}) };
});

const Sale = require('../src/models/Sale');
const Product = require('../src/models/Product');
const Purchase = require('../src/models/Purchase');
const PaymentLedgerEntry = require('../src/models/PaymentLedgerEntry');
const { hardDeleteSale } = require('../src/controllers/salesController');

const P = 'a'.repeat(24);
const I = 'b'.repeat(24);

async function hardDelete(status) {
    const line = { _id: I, isOtherItem: true, quantity: 10 };
    const purchase = { items: [line], save: jest.fn(async () => {}) };
    const sale = {
        _id: 'c'.repeat(24), tenantId: 'default', type: 'retail', status, reference: 'INV-000001',
        items: [{ sku: `${P}-${I}-no-imei`, quantity: 4, serialNumbers: [] }], total: 8,
    };
    Sale.findOne = jest.fn(() => ({ lean: async () => sale }));
    // Kept in a variable: the tenant model proxy hands back bound copies, which hide the mock.
    const remove = jest.fn(async () => sale);
    Sale.findByIdAndDelete = remove;
    Purchase.findById = jest.fn(async () => purchase);
    Product.findOneAndUpdate = jest.fn(async () => null);
    PaymentLedgerEntry.find = jest.fn(() => ({ lean: async () => [] }));
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
    const next = jest.fn();
    const req = {
        params: { id: sale._id },
        headers: {},
        body: { confirmInvoiceRef: 'INV-000001' },
        user: { id: 'u', role: 'admin', tenantId: 'default' },
    };
    await hardDeleteSale(req, res, next);
    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(200);
    expect(remove).toHaveBeenCalled();
    return line.quantity;
}

describe('hardDeleteSale stock', () => {
    it('gives stock back for an active sale', async () => {
        expect(await hardDelete('active')).toBe(14);
    });

    it('does not give it back again for a voided sale', async () => {
        expect(await hardDelete('voided')).toBe(10);
    });
});
