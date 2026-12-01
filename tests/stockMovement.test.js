/** Stock in / out report: date range, what counts as stock, and branch / type totals. */
const { parseRange, parseSku, stockOfLine, createTotals } = require('../src/services/stockMovementService');

const P = 'a'.repeat(24);
const I = 'b'.repeat(24);

describe('parseRange', () => {
    it('covers whole London days in winter (GMT)', () => {
        const r = parseRange('2026-11-01', '2026-11-30');
        expect(r.start.toISOString()).toBe('2026-11-01T00:00:00.000Z');
        expect(r.end.toISOString()).toBe('2026-12-01T00:00:00.000Z');
    });

    it('covers whole London days in summer (BST) and across the clock change', () => {
        expect(parseRange('2026-07-01', '2026-07-31').start.toISOString()).toBe('2026-06-30T23:00:00.000Z');
        const oct = parseRange('2026-10-25', '2026-10-25');
        expect(oct.start.toISOString()).toBe('2026-10-24T23:00:00.000Z');
        expect(oct.end.toISOString()).toBe('2026-10-26T00:00:00.000Z');
    });

    it.each([
        ['', ''],
        ['2026-02-31', '2026-03-01'],
        ['01/11/2026', '30/11/2026'],
        ['2026-11-30', '2026-11-01'],
        ['2025-01-01', '2026-11-01'],
    ])('rejects %s to %s', (from, to) => {
        expect(parseRange(from, to).error).toBeTruthy();
    });
});

describe('parseSku / stockOfLine', () => {
    it('reads non-serial and serial SKUs', () => {
        expect(parseSku(`${P}-${I}-no-imei`)).toEqual({ purchaseId: P, itemId: I, nonSerial: true });
        expect(parseSku(`${P}-${I}`)).toEqual({ purchaseId: P, itemId: I, nonSerial: false });
        expect(parseSku('REPAIR')).toBeNull();
    });

    it('counts serial lines by their serials, ignoring duplicates and blanks', () => {
        const s = stockOfLine({ sku: `${P}-${I}`, quantity: 1, serialNumbers: ['1', '1', ' 2 ', ''] });
        expect(s).toMatchObject({ serial: true, qty: 2, purchaseId: P, itemId: I });
    });

    it('ignores lines that are not stock', () => {
        expect(stockOfLine({ sku: 'REPAIR', quantity: 1 })).toBeNull();
        expect(stockOfLine({ sku: 'MANUAL', quantity: 2, serialNumbers: [] })).toBeNull();
    });
});

describe('createTotals', () => {
    const line = (o) => ({ branch: 'A', serial: false, quantity: 2, value: 3, ...o });

    it('splits in and out and adds sources up', () => {
        const t = createTotals({ branches: null, productType: 'all' });
        t.add('purchases', line());
        t.add('customerReturns', line({ quantity: 1, value: 1.5 }));
        t.add('sales', line({ quantity: 4, value: 6 }));
        const r = t.result();
        expect(r.stockIn).toMatchObject({ quantity: 3, value: 4.5 });
        expect(r.stockOut).toMatchObject({ quantity: 4, value: 6 });
    });

    it('filters by branch, keeping stock that has no branch', () => {
        const t = createTotals({ branches: new Set(['A']), productType: 'all' });
        t.add('sales', line());
        t.add('sales', line({ branch: 'B' }));
        t.add('sales', line({ branch: '' }));
        expect(t.result().stockOut.quantity).toBe(4);
    });

    it('filters by product type', () => {
        const t = createTotals({ branches: null, productType: 'serial' });
        t.add('sales', line());
        t.add('sales', line({ serial: true, quantity: 1, value: 100 }));
        expect(t.result().stockOut).toMatchObject({ quantity: 1, value: 100 });
    });

    it('reports units that have no cost', () => {
        const t = createTotals({ branches: null, productType: 'all' });
        t.add('sales', line({ value: 0 }));
        expect(t.result().unitsWithoutCost).toBe(2);
    });
});
