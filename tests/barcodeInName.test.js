const { splitBarcodeFromName, moveBarcodesOutOfNames } = require('../src/utils/barcodeInName');

describe('splitBarcodeFromName', () => {
    it('removes a leading EAN-13', () => {
        expect(splitBarcodeFromName('6438409110596 NOKIA 105 UK MODEL 1GB NEW ACT'))
            .toEqual({ name: 'NOKIA 105 UK MODEL 1GB NEW ACT', barcode: '6438409110596' });
    });
    it('leaves normal names alone', () => {
        expect(splitBarcodeFromName('NOKIA 105 4MB NEW ACT').barcode).toBeUndefined();
        expect(splitBarcodeFromName('IPHONE 15 128GB').barcode).toBeUndefined();
    });
});

describe('moveBarcodesOutOfNames', () => {
    const base = { isOtherItem: true, brand: 'NOKIA', brandModel: 'HMD 110', variantValues: [{ slug: 'colour', value: 'BLACK' }, { slug: 'storage', value: '1GB' }] };

    it('moves a name-only barcode into barcode and names the line from its attributes', () => {
        const [out] = moveBarcodesOutOfNames([{ ...base, name: '5055105235050' }]);
        expect(out.barcode).toBe('5055105235050');
        expect(out.name).toBe('NOKIA HMD 110 1GB');
    });

    it('keeps an existing different barcode and the name untouched', () => {
        const item = { ...base, name: '5055105235050', barcode: '111' };
        expect(moveBarcodesOutOfNames([item])[0]).toBe(item);
    });

    it('does not touch serial lines', () => {
        const item = { name: '5055105235050', isOtherItem: false };
        expect(moveBarcodesOutOfNames([item])[0]).toBe(item);
    });

    it('does not create a duplicate barcode inside one parcel', () => {
        const a = { ...base, name: 'X', barcode: '5055105235050' };
        const b = { ...base, name: '5055105235050' };
        const out = moveBarcodesOutOfNames([a, b]);
        expect(out[1]).toBe(b);
    });
});
