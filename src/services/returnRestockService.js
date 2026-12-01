/**
 * Put returned non-serial units back on the purchase line they were sold from.
 *
 * Serial units come back through SoldSerial. Non-serial stock is the `quantity` on the purchase line,
 * so a restock return has to raise it. Each return line records what it put back (`restockedQty`) so
 * that editing or deleting the return, or voiding / editing its sale, never counts a unit twice.
 */

const Purchase = require('../models/Purchase');
const Sale = require('../models/Sale');
const SalesReturn = require('../models/SalesReturn');

function parseNonSerialSku(sku) {
    const m = /^([a-f0-9]{24})-([a-f0-9]{24})-no-imei$/i.exec(String(sku || '').trim());
    return m ? { purchaseId: m[1], itemId: m[2] } : null;
}

const nameKey = (s) => String(s || '').trim().toUpperCase();

/** The purchase line to restock. Editing a purchase regenerates line _ids, so fall back to a unique name match. */
function findRestockLine(purchase, itemId, productName) {
    const others = ((purchase && purchase.items) || []).filter((i) => i.isOtherItem);
    const exact = others.find((i) => String(i._id) === String(itemId));
    if (exact) return exact;
    const named = others.filter((i) => nameKey(i.name) && nameKey(i.name) === nameKey(productName));
    return named.length === 1 ? named[0] : null;
}

/** sku -> units already put back by returns of this invoice. */
async function restockedBySku(tenantId, reference, { session = null, excludeReturnId = null } = {}) {
    const out = {};
    if (!reference) return out;
    const query = { tenantId, linkedInvoiceRef: reference, 'items.restockedQty': { $gt: 0 } };
    if (excludeReturnId) query._id = { $ne: excludeReturnId };
    const returns = await SalesReturn.find(query).session(session).select('items').lean();
    for (const r of returns) {
        for (const it of r.items || []) {
            if (it.restockedQty > 0) out[it.sku] = (out[it.sku] || 0) + it.restockedQty;
        }
    }
    return out;
}

/** Sale lines reduced by what returns already put back, for restoring stock on void / delete / edit. */
function withoutRestocked(lines, alreadyRestocked) {
    const left = { ...alreadyRestocked };
    return lines.map((line) => {
        const taken = Math.min(left[line.sku] || 0, line.quantity);
        left[line.sku] = (left[line.sku] || 0) - taken;
        return { ...line, quantity: line.quantity - taken };
    }).filter((line) => line.quantity > 0);
}

function findActiveSale(tenantId, reference, session = null) {
    return Sale.findOne({ tenantId, reference, status: { $ne: 'voided' } }).session(session).select('items').lean();
}

async function changeQuantity(tenantId, purchaseId, itemId, delta, session) {
    const result = await Purchase.updateOne(
        { _id: purchaseId, tenantId, 'items._id': itemId },
        { $inc: { 'items.$.quantity': delta } },
        { session }
    );
    return result.modifiedCount > 0;
}

/**
 * Restock the lines of a return (mutates them with restockedQty / restockPurchaseId / restockPurchaseItemId).
 * A linked invoice can never put back more than it sold, so a repeated submit does not inflate stock.
 */
async function applyRestock(items, { tenantId, reference = '', session = null, excludeReturnId = null }) {
    const lines = items.filter((it) => {
        it.restockedQty = 0;
        it.restockPurchaseId = null;
        it.restockPurchaseItemId = null;
        return it.returnDestination === 'restock' && it.quantity > 0
            && !(it.serialNumbers || []).length && parseNonSerialSku(it.sku);
    });
    if (lines.length === 0) return;

    let remaining = null;
    if (reference) {
        const sale = await findActiveSale(tenantId, reference, session);
        remaining = {};
        for (const l of (sale && sale.items) || []) remaining[l.sku] = (remaining[l.sku] || 0) + (Number(l.quantity) || 0);
        const done = await restockedBySku(tenantId, reference, { session, excludeReturnId });
        for (const sku of Object.keys(done)) remaining[sku] = (remaining[sku] || 0) - done[sku];
    }
    for (const it of lines) {
        const qty = remaining ? Math.max(0, Math.min(it.quantity, remaining[it.sku] || 0)) : it.quantity;
        if (qty <= 0) continue;
        const { purchaseId, itemId } = parseNonSerialSku(it.sku);
        const purchase = await Purchase.findOne({ _id: purchaseId, tenantId }).session(session).select('items').lean();
        const line = findRestockLine(purchase, itemId, it.product);
        if (!line || !(await changeQuantity(tenantId, purchase._id, line._id, qty, session))) continue;
        if (remaining) remaining[it.sku] -= qty;
        it.restockedQty = qty;
        it.restockPurchaseId = purchase._id;
        it.restockPurchaseItemId = line._id;
    }
}

/**
 * Take a return's units back out (return edited or deleted). Skipped once its sale was voided or deleted:
 * that already put back every unit, so nothing depends on the return any more.
 */
async function undoRestock(salesReturn, { tenantId, session = null }) {
    const lines = (salesReturn.items || []).filter((it) => it.restockedQty > 0 && it.restockPurchaseId);
    if (lines.length === 0) return;
    const reference = String(salesReturn.linkedInvoiceRef || '').trim();
    if (reference && !(await findActiveSale(tenantId, reference, session))) return;
    for (const it of lines) {
        const done = await changeQuantity(tenantId, it.restockPurchaseId, it.restockPurchaseItemId, -it.restockedQty, session);
        if (done) continue;
        const purchase = await Purchase.findOne({ _id: it.restockPurchaseId, tenantId }).session(session).select('items').lean();
        const line = findRestockLine(purchase, it.restockPurchaseItemId, it.product);
        if (line) await changeQuantity(tenantId, purchase._id, line._id, -it.restockedQty, session);
    }
}

/** Copy the new quantities to the sales-search index. Only these lines: a full rebuild would reset sold serials. */
async function refreshStockItems(items, tenantId) {
    const stockItemService = require('./stockItemService');
    const lines = new Map();
    for (const it of items || []) {
        if (it.restockPurchaseId) lines.set(String(it.restockPurchaseItemId), String(it.restockPurchaseId));
    }
    for (const [itemId, purchaseId] of lines) {
        const purchase = await Purchase.findOne({ _id: purchaseId, tenantId }).select('items._id items.quantity').lean();
        const line = ((purchase && purchase.items) || []).find((i) => String(i._id) === itemId);
        if (line) await stockItemService.setNonSerialQty(tenantId, purchaseId, itemId, line.quantity);
    }
}

module.exports = {
    parseNonSerialSku,
    findRestockLine,
    restockedBySku,
    withoutRestocked,
    applyRestock,
    undoRestock,
    refreshStockItems,
};
