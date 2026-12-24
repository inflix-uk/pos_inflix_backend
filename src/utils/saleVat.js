/**
 * VAT on normal sales. Pure maths; the frontend's src/lib/saleVat.ts must give the same answers.
 *
 * Every line has one treatment:
 * - vat:    VAT at vatRate % (0 = zero-rated)
 * - margin: second-hand margin scheme. The invoice must not show VAT for it (HMRC).
 * - exempt: no VAT
 *
 * VAT is worked out per line, after the discount is shared across the lines, so the lines
 * always add up to the totals on the invoice.
 */
const VAT_SCHEMES = ['vat', 'margin', 'exempt'];
/** UK rates a tax option may carry; anything else on a purchase is not a VAT label. */
const UK_VAT_RATES = [0, 5, 20];
const DEFAULT_VAT_TREATMENT = Object.freeze({ scheme: 'vat', rate: 20 });

const toPence = (n) => Math.round((Number(n) || 0) * 100);
const toPounds = (p) => Math.round(p) / 100;

/**
 * Treatment for a tax option picked on the purchase (Settings → Tax).
 * null when the option says nothing usable about VAT, so callers fall back to the default.
 */
function treatmentFromTax(tax) {
    if (!tax || !tax.name) return null;
    const name = String(tax.name);
    if (/margin/i.test(name)) return { scheme: 'margin', rate: 0 };
    if (/exempt/i.test(name)) return { scheme: 'exempt', rate: 0 };
    if (tax.type && tax.type !== 'percentage') return null;
    const rate = Number(tax.rate) || 0;
    // "Normal VAT" saved with no rate must not turn into a 0% sale.
    if (rate === 0) return /zero|\b0\s*%/i.test(name) ? { scheme: 'vat', rate: 0 } : null;
    return UK_VAT_RATES.includes(rate) ? { scheme: 'vat', rate } : null;
}

/** Treatment sent by the client on a line, or null when missing or invalid. */
function normalizeTreatment(scheme, rate) {
    if (!VAT_SCHEMES.includes(scheme)) return null;
    if (scheme !== 'vat') return { scheme, rate: 0 };
    const r = Number(rate);
    return UK_VAT_RATES.includes(r) ? { scheme, rate: r } : null;
}

/**
 * Staff may change a line's treatment, except to put an item bought with VAT into the margin
 * scheme: those goods are not eligible.
 */
function resolveTreatment(chosen, label) {
    if (chosen && chosen.scheme === 'margin' && label && label.scheme !== 'margin') return label;
    return chosen || label || DEFAULT_VAT_TREATMENT;
}

/**
 * @param {Array<{price:number, quantity:number, vatScheme?:string, vatRate?:number}>} items
 * @param {{ pricesInclude: boolean, discount?: number }} opts discount is taken off the VAT-inclusive total
 */
function computeSaleVat(items, { pricesInclude, discount = 0 }) {
    const base = (items || []).map((item) => {
        const { scheme, rate } = normalizeTreatment(item.vatScheme, item.vatRate) || DEFAULT_VAT_TREATMENT;
        const amount = toPence(item.price) * (Number(item.quantity) || 0);
        const taxed = scheme === 'vat' && rate > 0;
        const vat = !taxed ? 0 : Math.round(pricesInclude ? (amount * rate) / (100 + rate) : (amount * rate) / 100);
        return { scheme, rate, taxed, amount, vat, gross: pricesInclude ? amount : amount + vat };
    });
    const total = base.reduce((s, l) => s + l.gross, 0);
    const off = Math.min(Math.max(0, toPence(discount)), total);

    let running = 0;
    let shared = 0;
    const groups = new Map();
    const lines = base.map((l) => {
        running += l.gross;
        const upTo = total > 0 ? Math.round((off * running) / total) : 0;
        const gross = l.gross - (upTo - shared);
        shared = upTo;
        const vat = off === 0 ? l.vat : l.taxed ? Math.round((gross * l.rate) / (100 + l.rate)) : 0;
        const key = `${l.scheme}|${l.rate}`;
        const g = groups.get(key) || { scheme: l.scheme, rate: l.rate, net: 0, vat: 0, gross: 0 };
        g.net += gross - vat;
        g.vat += vat;
        g.gross += gross;
        groups.set(key, g);
        return {
            scheme: l.scheme,
            rate: l.rate,
            netBeforeDiscount: toPounds(l.gross - l.vat),
            grossBeforeDiscount: toPounds(l.gross),
            net: toPounds(gross - vat),
            vat: toPounds(vat),
            gross: toPounds(gross),
        };
    });
    const summary = [...groups.values()].map((g) => ({
        ...g, net: toPounds(g.net), vat: toPounds(g.vat), gross: toPounds(g.gross),
    }));
    return {
        subtotal: toPounds(base.reduce((s, l) => s + l.amount, 0)),
        /** Before discount and including VAT, like every sale.total in this codebase. */
        total: toPounds(total),
        /** VAT contained in what the customer pays after the discount. */
        tax: toPounds([...groups.values()].reduce((s, g) => s + g.vat, 0)),
        lines,
        summary,
    };
}

/** Split serial lines whose units were bought under different VAT treatments. */
function splitLineByTreatment(item, treatmentForSerial) {
    const serials = (Array.isArray(item.serialNumbers) ? item.serialNumbers : [])
        .map((s) => String(s || '').trim())
        .filter(Boolean);
    const withTreatment = (line, t) => ({ ...line, vatScheme: t.scheme, vatRate: t.rate });
    if (serials.length === 0) return [withTreatment(item, treatmentForSerial(null))];

    const groups = new Map();
    for (const s of serials) {
        const t = treatmentForSerial(s);
        const key = `${t.scheme}|${t.rate}`;
        if (!groups.has(key)) groups.set(key, { t, serials: [] });
        groups.get(key).serials.push(s);
    }
    const parts = [...groups.values()];
    if (parts.length === 1) return [withTreatment(item, parts[0].t)];
    if (Number(item.quantity) !== serials.length) {
        // Units can't be told apart, so tax the whole line rather than under-declare.
        return [withTreatment(item, (parts.find((p) => p.t.scheme === 'vat' && p.t.rate > 0) || parts[0]).t)];
    }
    return parts.map((p) => withTreatment({ ...item, serialNumbers: p.serials, quantity: p.serials.length }, p.t));
}

module.exports = {
    VAT_SCHEMES,
    DEFAULT_VAT_TREATMENT,
    treatmentFromTax,
    normalizeTreatment,
    resolveTreatment,
    computeSaleVat,
    splitLineByTreatment,
};
