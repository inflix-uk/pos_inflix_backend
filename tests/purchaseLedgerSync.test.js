/**
 * The supplier statement reads purchases from their ledger lines. Deleting a purchase must remove
 * those lines, and editing its total or supplier must carry over to them. No DB: models are mocked.
 */

jest.mock('../src/services/auditService', () => ({ logFromReq: jest.fn(async () => {}) }));
jest.mock('../src/services/activityLogService', () => ({
    logParcelEvent: jest.fn(async () => {}),
    logFromReq: jest.fn(async () => {})
}));
jest.mock('../src/services/stockItemService', () => ({
    rebuildForPurchase: jest.fn(async () => {}),
    removeForPurchase: jest.fn(async () => {})
}));
jest.mock('../src/lib/cache', () => {
    const actual = jest.requireActual('../src/lib/cache');
    return { ...actual, bumpMany: jest.fn(async () => {}), bumpNs: jest.fn(async () => {}) };
});

const mongoose = require('mongoose');
const auditService = require('../src/services/auditService');
const Purchase = require('../src/models/Purchase');
const Supplier = require('../src/models/Supplier');
const LedgerEntry = require('../src/models/LedgerEntry');
const {
    deletePurchase,
    deletePurchaseItem,
    updatePurchaseDetails
} = require('../src/controllers/purchaseController');
const { planTenant } = require('../src/scripts/repair-purchase-ledger');

const purchaseId = '65f0a1b2c3d4e5f6a7b8c9d0';
const supplierId = '65f0a1b2c3d4e5f6a7b8c9d2';
const otherSupplierId = '65f0a1b2c3d4e5f6a7b8c9d3';

function populated(doc) {
    const chain = {
        populate: () => chain,
        then: (resolve, reject) => Promise.resolve(doc).then(resolve, reject),
    };
    return chain;
}

function makeRes() {
    const res = { status: jest.fn(() => res), json: jest.fn(() => res) };
    return res;
}

async function call(handler, params, body = {}) {
    const req = { params, body, user: { id: 'u1', _id: 'u1' }, tenantId: 'fonewarehouse' };
    const res = makeRes();
    await handler(req, res, (err) => { if (err) throw err; });
    return res;
}

let ledgerUpdateMany;
let session;
const originalStartSession = mongoose.startSession;

beforeEach(() => {
    jest.clearAllMocks();
    ledgerUpdateMany = jest.fn(async () => ({ modifiedCount: 1 }));
    LedgerEntry.updateMany = ledgerUpdateMany;
    session = {
        withTransaction: jest.fn(async (fn) => fn()),
        endSession: jest.fn(async () => {})
    };
    mongoose.startSession = jest.fn(async () => session);
});

afterEach(() => {
    mongoose.startSession = originalStartSession;
    delete Purchase.findOne;
    delete Purchase.findOneAndUpdate;
    delete Purchase.find;
    delete LedgerEntry.updateMany;
    delete LedgerEntry.find;
    delete Supplier.findById;
});

describe('deletePurchase', () => {
    test('soft-deletes the purchase\'s supplier ledger lines with the purchase, in one transaction', async () => {
        const deleteOne = jest.fn(async () => {});
        const plain = { _id: purchaseId, purchaseNumber: 'PUR-001116', supplier: supplierId, grandTotal: 34500 };
        Purchase.findOne = jest.fn(async () => ({ ...plain, toObject: () => ({ ...plain }), deleteOne }));

        const res = await call(deletePurchase, { id: purchaseId });

        expect(res.status).toHaveBeenCalledWith(200);
        expect(session.withTransaction).toHaveBeenCalledTimes(1);
        expect(ledgerUpdateMany).toHaveBeenCalledTimes(1);
        const [filter, update, opts] = ledgerUpdateMany.mock.calls[0];
        expect(filter).toEqual({
            referenceId: purchaseId,
            accountType: 'supplier',
            type: { $in: ['purchase', 'payment_out'] },
            deletedAt: null
        });
        expect(update.$set.deletedAt).toBeInstanceOf(Date);
        expect(update.$set.deletedBy).toBe('u1');
        expect(opts).toEqual({ session });
        expect(deleteOne).toHaveBeenCalledWith({ session });
        expect(session.endSession).toHaveBeenCalled();
        expect(auditService.logFromReq).toHaveBeenCalledWith(expect.anything(), 'Purchase', purchaseId, 'DELETE', expect.any(Object));
    });

    test('a failed delete keeps the transaction from committing and reports the error', async () => {
        const deleteOne = jest.fn(async () => { throw new Error('boom'); });
        const plain = { _id: purchaseId, supplier: supplierId };
        Purchase.findOne = jest.fn(async () => ({ ...plain, toObject: () => ({ ...plain }), deleteOne }));

        const req = { params: { id: purchaseId }, body: {}, user: { id: 'u1' }, tenantId: 't' };
        const res = makeRes();
        const next = jest.fn();
        await deletePurchase(req, res, next);

        expect(next).toHaveBeenCalledWith(expect.objectContaining({ message: 'boom' }));
        expect(res.status).not.toHaveBeenCalledWith(200);
        expect(session.endSession).toHaveBeenCalled();
        expect(auditService.logFromReq).not.toHaveBeenCalled();
    });
});

describe('deletePurchaseItem', () => {
    // Non-serial quantities are live stock (sales reduce them), so the purchase total is not what
    // was owed: removing a line must not rewrite the supplier ledger amount.
    test('leaves the supplier ledger amount alone', async () => {
        const items = [
            { _id: 'a', isOtherItem: true, quantity: 2, purchasePrice: 100, name: 'Case' },
            { _id: 'b', isOtherItem: true, quantity: 1, purchasePrice: 50, name: 'Cable' }
        ];
        const doc = { _id: purchaseId, supplier: supplierId, items, grandTotal: 250, save: jest.fn(async () => {}) };
        Purchase.findOne = jest.fn()
            .mockResolvedValueOnce(doc)
            .mockReturnValue(populated({ ...doc, items: [items[0]] }));

        const res = await call(deletePurchaseItem, { purchaseId, itemId: 'b' });

        expect(res.status).toHaveBeenCalledWith(200);
        expect(doc.grandTotal).toBe(200);
        expect(ledgerUpdateMany).not.toHaveBeenCalled();
    });
});

describe('updatePurchaseDetails', () => {
    test('moving a purchase to another supplier moves its ledger lines', async () => {
        const before = { _id: purchaseId, supplier: supplierId, date: null, items: [] };
        Purchase.findOne = jest.fn(async () => ({ ...before, toObject: () => ({ ...before }) }));
        const after = { ...before, supplier: { _id: otherSupplierId, name: 'New' } };
        Purchase.findOneAndUpdate = jest.fn(() => populated({ ...after, toObject: () => ({ ...after }) }));

        const res = await call(updatePurchaseDetails, { id: purchaseId }, { supplier: otherSupplierId });

        expect(res.status).toHaveBeenCalledWith(200);
        expect(ledgerUpdateMany).toHaveBeenCalledWith(
            { referenceId: purchaseId, accountType: 'supplier', type: { $in: ['purchase', 'payment_out'] }, deletedAt: null },
            { $set: { accountId: otherSupplierId } }
        );
    });
});

describe('repair-purchase-ledger planTenant', () => {
    const lean = (v) => ({ select: () => ({ lean: async () => v }), lean: async () => v });

    test('finds lines of deleted purchases and wrong suppliers, never touches amounts', async () => {
        const gone = '65f0a1b2c3d4e5f6a7b8c9e1';
        const edited = '65f0a1b2c3d4e5f6a7b8c9e2';
        const moved = '65f0a1b2c3d4e5f6a7b8c9e3';
        const unclear = '65f0a1b2c3d4e5f6a7b8c9e4';
        LedgerEntry.find = jest.fn(() => lean([
            { _id: 'l1', type: 'purchase', referenceId: gone, referenceLabel: 'PUR-001116', accountId: supplierId, amount: 34500 },
            { _id: 'l2', type: 'payment_out', referenceId: gone, referenceLabel: 'PUR-001116', accountId: supplierId, amount: -500 },
            { _id: 'l3', type: 'purchase', referenceId: edited, referenceLabel: 'PUR-2', accountId: supplierId, amount: 1000 },
            { _id: 'l4', type: 'purchase', referenceId: moved, referenceLabel: 'PUR-3', accountId: supplierId, amount: 300 },
            { _id: 'l5', type: 'purchase', referenceId: unclear, referenceLabel: 'PUR-4', accountId: supplierId, amount: 900 },
            { _id: 'l6', type: 'payment_out', referenceId: '65f0a1b2c3d4e5f6a7b8c9ff', referenceLabel: 'Pay', accountId: supplierId, amount: -10 }
        ]));
        Purchase.find = jest.fn(() => lean([
            { _id: edited, grandTotal: 800, supplier: supplierId, items: [{ isOtherItem: true, quantity: 4, purchasePrice: 200 }] },
            { _id: moved, grandTotal: 300, supplier: otherSupplierId, items: [{ isOtherItem: true, quantity: 1, purchasePrice: 300 }] },
            { _id: unclear, grandTotal: 700, supplier: supplierId, items: [{ isOtherItem: true, quantity: 1, purchasePrice: 650 }] }
        ]));
        Supplier.findById = jest.fn(() => lean({ name: 'Zanco', contactPerson: 'Shazad Bhai' }));

        const plan = await planTenant(null);

        expect(plan.softDelete).toEqual(['l1', 'l2']);
        expect(plan.setAmount).toBeUndefined();
        expect(plan.moveSupplier).toEqual([{ _id: 'l4', accountId: otherSupplierId }]);
        expect(plan.warnings).toHaveLength(0);
        // Zanco: -34,500 +500 (deleted) -300 (moved away); edited totals (PUR-2, PUR-4) are ignored
        expect(plan.suppliers.get(supplierId)).toBe(-34300);
        expect(plan.suppliers.get(otherSupplierId)).toBe(300);
    });
});
