/**
 * Staff often scan a product barcode into the purchase line's Name box instead of Barcode,
 * e.g. name "6438409110596 NOKIA 105 UK MODEL 1GB NEW ACT". Barcodes are for scanning only,
 * so move them out of the name into the barcode field.
 *
 * A barcode token is a standalone run of 8–14 digits (EAN-8, UPC-A, EAN-13, GTIN-14).
 */
const BARCODE_TOKEN = /(^|\s)\d{8,14}(?=\s|$)/g;
const SKIP_VARIANT_SLUG = /grade|condition|colou?r/i;

function splitBarcodeFromName(value) {
    const raw = value == null ? '' : String(value);
    const matches = raw.match(BARCODE_TOKEN);
    if (!matches) return { name: raw, barcode: undefined };
    const cleaned = raw.replace(BARCODE_TOKEN, ' ').replace(/\s+/g, ' ').trim();
    return { name: cleaned, barcode: matches[0].trim() };
}

/** Name to use when the old name was only a barcode: brand + model + other non-grade/colour attributes. */
function fallbackNameFromAttributes(item) {
    const parts = [];
    const add = (v) => {
        const s = v == null ? '' : String(v).trim();
        if (!s) return;
        const joined = ` ${parts.join(' ').toUpperCase()} `;
        if (joined.includes(` ${s.toUpperCase()} `)) return;
        parts.push(s);
    };
    add(item.brand);
    add(item.brandModel);
    for (const vv of Array.isArray(item.variantValues) ? item.variantValues : []) {
        if (!vv || SKIP_VARIANT_SLUG.test(vv.slug || '')) continue;
        add(vv.value);
    }
    return parts.join(' ').toUpperCase();
}

/**
 * Returns { item, changed, barcode } for one non-serial purchase line.
 * Only moves when the line has no barcode yet; otherwise only strips the token from the name
 * if it equals the existing barcode.
 */
function moveBarcodeOutOfName(item) {
    if (!item || !item.isOtherItem || !item.name) return { item, changed: false };
    const split = splitBarcodeFromName(item.name);
    if (!split.barcode) return { item, changed: false };
    const existing = item.barcode != null ? String(item.barcode).trim() : '';
    if (existing && existing !== split.barcode) return { item, changed: false };
    const name = split.name || fallbackNameFromAttributes(item);
    return {
        item: { ...item, name: name || undefined, barcode: split.barcode },
        changed: true,
        barcode: split.barcode
    };
}

/**
 * Apply moveBarcodeOutOfName to every line of a parcel. A line is left as it is when its
 * name-barcode is already the barcode of another line in the parcel, so the parcel's
 * one-line-per-barcode dedupe never drops it.
 */
function moveBarcodesOutOfNames(items) {
    if (!Array.isArray(items) || items.length === 0) return items;
    const taken = new Set(
        items
            .filter((it) => it && it.isOtherItem && it.barcode != null && String(it.barcode).trim())
            .map((it) => String(it.barcode).trim())
    );
    return items.map((it) => {
        const res = moveBarcodeOutOfName(it);
        if (!res.changed) return it;
        const hadBarcode = it.barcode != null && String(it.barcode).trim();
        if (!hadBarcode && taken.has(res.barcode)) return it;
        taken.add(res.barcode);
        return res.item;
    });
}

module.exports = { splitBarcodeFromName, fallbackNameFromAttributes, moveBarcodeOutOfName, moveBarcodesOutOfNames };
