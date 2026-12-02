const { normalizeSerial, serialLookupCandidates } = require('../src/utils/serialUtil');

describe('serialUtil.normalizeSerial', () => {
    it('trims leading and trailing whitespace', () => {
        expect(normalizeSerial('  351234567890123  ')).toBe('351234567890123');
        expect(normalizeSerial('\tIMEI123\n')).toBe('IMEI123');
    });

    it('collapses multiple spaces to one', () => {
        expect(normalizeSerial('35  12  34')).toBe('35 12 34');
    });

    it('returns empty string for null and undefined', () => {
        expect(normalizeSerial(null)).toBe('');
        expect(normalizeSerial(undefined)).toBe('');
    });

    it('converts non-string to string and trims', () => {
        expect(normalizeSerial(12345)).toBe('12345');
    });

    it('matches existing stock adjustment/transfer normalization (trim only for compatibility)', () => {
        expect(normalizeSerial('ABC123')).toBe('ABC123');
        expect(normalizeSerial('  single  ')).toBe('single');
    });
});

describe('serialUtil.serialLookupCandidates', () => {
    it('tries the serial as entered first', () => {
        expect(serialLookupCandidates('SLQ61ZP7H4H')[0]).toBe('SLQ61ZP7H4H');
    });

    it('finds a serial scanned on a German (QWERTZ) layout, which swaps Y and Z', () => {
        expect(serialLookupCandidates('SLQ61YP7H4H')).toContain('SLQ61ZP7H4H');
        expect(serialLookupCandidates('SLQ61ZP7H4H')).toContain('SLQ61YP7H4H');
        expect(serialLookupCandidates('ABYZ12')).toContain('ABZY12');
    });

    it('tries every exact and case form before any Y/Z-swapped form', () => {
        const c = serialLookupCandidates('slq61yp7h4h');
        const firstSwap = c.findIndex((s) => /z/i.test(s));
        expect(c.indexOf('SLQ61YP7H4H')).toBeLessThan(firstSwap);
        expect(c.indexOf('LQ61YP7H4H')).toBeLessThan(firstSwap);
        expect(c).toContain('LQ61ZP7H4H');
    });

    it('adds nothing for a serial with no Y or Z', () => {
        expect(serialLookupCandidates('356789012345678')).toEqual(['356789012345678']);
    });

    it('returns no candidates for an empty serial', () => {
        expect(serialLookupCandidates('  ')).toEqual([]);
    });
});
