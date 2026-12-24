const Purchase = require('../models/Purchase');
const {
    computeSaleVat,
    normalizeTreatment,
    resolveTreatment,
    splitLineByTreatment,
    treatmentFromTax,
} = require('../utils/saleVat');

const NO_IMEI_SKU = /^([a-f0-9]{24})-([a-f0-9]{24})-no-imei$/i;
const isId = (v) => /^[a-f0-9]{24}$/i.test(String(v || ''));

/**
 * Tax option (Settings → Tax) chosen on the purchase: by IMEI for serial units (a line can mix
 * units from different purchases), by purchase line for everything else.
 * @returns {Promise<{ items: Object<string, object|null>, serials: Object<string, object|null> }>}
 */
async function lookupPurchaseTaxes({ items = [], serials = [] }, tenantId) {
    const toTax = (t) => (t && typeof t === 'object' && t.name
        ? { taxId: String(t._id), name: t.name, rate: Number(t.rate) || 0, type: t.type || 'percentage' }
        : null);

    const itemsOut = {};
    if (items.length > 0) {
        const itemIds = new Set(items.map((x) => String(x.purchaseItemId)));
        const purchases = await Purchase.find(
            { _id: { $in: [...new Set(items.map((x) => String(x.purchaseId)))] }, tenantId },
            { 'items._id': 1, 'items.tax': 1 }
        ).populate('items.tax', 'name rate type').lean();
        for (const p of purchases) {
            for (const it of p.items || []) {
                const id = it._id ? String(it._id) : '';
                if (id && itemIds.has(id)) itemsOut[id] = toTax(it.tax);
            }
        }
    }

    const serialsOut = {};
    if (serials.length > 0) {
        const wantedSerials = new Set(serials);
        // Oldest first, so the latest purchase of a re-bought serial wins.
        const purchases = await Purchase.find(
            { tenantId, 'items.imeis': { $in: serials } },
            { createdAt: 1, 'items.imeis': 1, 'items.tax': 1 }
        ).sort({ createdAt: 1 }).populate('items.tax', 'name rate type').lean();
        for (const p of purchases) {
            for (const it of p.items || []) {
                for (const imei of it.imeis || []) {
                    const sn = String(imei).trim();
                    if (wantedSerials.has(sn)) serialsOut[sn] = toTax(it.tax);
                }
            }
        }
    }
    return { items: itemsOut, serials: serialsOut };
}

const cleanSerials = (item) => (Array.isArray(item.serialNumbers) ? item.serialNumbers : [])
    .map((s) => String(s || '').trim())
    .filter(Boolean);

/** IMEIs (or SKUs, for lines without IMEIs) sold on the margin scheme. */
function soldOnMarginKeys(items) {
    return new Set((items || [])
        .filter((i) => i.vatScheme === 'margin')
        .flatMap((i) => { const s = cleanSerials(i); return s.length > 0 ? s : [String(i.sku)]; }));
}

function purchaseLineOf(item) {
    const m = NO_IMEI_SKU.exec(String(item.sku || '').trim());
    if (m) return { purchaseId: m[1], purchaseItemId: m[2] };
    if (isId(item.purchaseId) && isId(item.purchaseItemId)) {
        return { purchaseId: String(item.purchaseId), purchaseItemId: String(item.purchaseItemId) };
    }
    return null;
}

/**
 * Give every sale line its VAT treatment (staff choice, else the purchase's tax option, else 20%)
 * and work out the sale's VAT.
 * @param {Set<string>} [opts.soldOnMargin] what an edited sale already sold on the margin scheme
 *   (soldOnMarginKeys); it stays there even if the purchase's tax option was changed since.
 */
async function applyVatToSaleItems(items, { tenantId, pricesInclude, discount, soldOnMargin = new Set() }) {
    const serials = [...new Set(items.flatMap(cleanSerials))];
    const wanted = items.filter((i) => cleanSerials(i).length === 0).map(purchaseLineOf).filter(Boolean);
    const taxes = await lookupPurchaseTaxes({ items: wanted, serials }, tenantId);

    const outItems = items.flatMap((item) => {
        const chosen = normalizeTreatment(item.vatScheme, item.vatRate);
        const ref = purchaseLineOf(item);
        return splitLineByTreatment(item, (serial) => {
            const tax = serial != null ? taxes.serials[serial] : ref && taxes.items[ref.purchaseItemId];
            const keepMargin = chosen && chosen.scheme === 'margin' && soldOnMargin.has(serial != null ? serial : String(item.sku));
            return keepMargin ? chosen : resolveTreatment(chosen, treatmentFromTax(tax));
        });
    });
    const result = computeSaleVat(outItems, { pricesInclude, discount });
    return {
        items: outItems.map((item, i) => ({ ...item, vatAmount: result.lines[i].vat })),
        subtotal: result.subtotal,
        tax: result.tax,
        total: result.total,
        vat: { applied: true, pricesInclude, summary: result.summary },
    };
}

/** True when the screen that sent the sale charged a different total from the one just worked out. */
function vatTotalMismatch(clientTotal, serverTotal) {
    return Math.abs((Number(clientTotal) || 0) - serverTotal) > 0.005;
}

const VAT_MISMATCH_RESPONSE = Object.freeze({
    success: false,
    code: 'VAT_TOTAL_MISMATCH',
    message: 'The VAT on this order has changed. Refresh the page, check the total and try again.',
});

module.exports = { lookupPurchaseTaxes, applyVatToSaleItems, soldOnMarginKeys, vatTotalMismatch, VAT_MISMATCH_RESPONSE };
