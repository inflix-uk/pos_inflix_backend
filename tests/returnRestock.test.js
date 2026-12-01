/** Returned non-serial units: which purchase line they go back to, and never counting a unit twice. */
const { parseNonSerialSku, findRestockLine, withoutRestocked } = require('../src/services/returnRestockService');

const P = 'a'.repeat(24);
const I = 'b'.repeat(24);

describe('parseNonSerialSku', () => {
    it('accepts only non-serial purchase SKUs', () => {
        expect(parseNonSerialSku(`${P}-${I}-no-imei`)).toEqual({ purchaseId: P, itemId: I });
        expect(parseNonSerialSku(`${P}-${I}`)).toBeNull();
        expect(parseNonSerialSku('MANUAL-no-imei')).toBeNull();
        expect(parseNonSerialSku(undefined)).toBeNull();
    });
});

describe('findRestockLine', () => {
    const line = (o) => ({ _id: I, name: 'CABLE', isOtherItem: true, ...o });

    it('prefers the exact line', () => {
        const purchase = { items: [line({ _id: 'x' }), line()] };
        expect(findRestockLine(purchase, I, 'OTHER')._id).toBe(I);
    });

    it('falls back to a unique name when the purchase was edited', () => {
        expect(findRestockLine({ items: [line({ _id: 'new' })] }, I, 'cable')._id).toBe('new');
    });

    it('does not guess between lines with the same name', () => {
        expect(findRestockLine({ items: [line({ _id: 'x' }), line({ _id: 'y' })] }, I, 'cable')).toBeNull();
    });

    it('never picks a serial line or a missing purchase', () => {
        expect(findRestockLine({ items: [line({ isOtherItem: false })] }, I, 'cable')).toBeNull();
        expect(findRestockLine(null, I, 'cable')).toBeNull();
    });
});

describe('withoutRestocked', () => {
    it('leaves out units that returns already put back', () => {
        expect(withoutRestocked([{ sku: 'a', quantity: 6 }], { a: 2 })).toEqual([{ sku: 'a', quantity: 4 }]);
    });

    it('spreads them over repeated lines and drops empty ones', () => {
        const lines = [{ sku: 'a', quantity: 1 }, { sku: 'a', quantity: 3 }, { sku: 'b', quantity: 2 }];
        expect(withoutRestocked(lines, { a: 2 })).toEqual([{ sku: 'a', quantity: 2 }, { sku: 'b', quantity: 2 }]);
    });

    it('does not change the input', () => {
        const restocked = { a: 2 };
        withoutRestocked([{ sku: 'a', quantity: 6 }], restocked);
        expect(restocked).toEqual({ a: 2 });
    });
});
