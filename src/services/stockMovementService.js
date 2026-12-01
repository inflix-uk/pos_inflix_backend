/**
 * Stock in / stock out for a date range (Products page, end-of-month report).
 *
 * Everything is valued at COST, like the stock value on the Products page.
 *
 * There is no single stock ledger to read: selling a non-serial item lowers `quantity` on the
 * purchase line itself, so a purchase no longer says how much was originally received. Received is
 * therefore rebuilt: remaining + sold - put back by customer returns + returned to supplier
 * + transferred out - later quantity edits.
 *
 * Editing a purchase regenerates its line _ids, so a sale can point at a line that no longer exists.
 * Those are matched to the purchase instead of the line, using the cost stored on the sale.
 */

const Purchase = require('../models/Purchase');
const Sale = require('../models/Sale');
const SalesReturn = require('../models/SalesReturn');
const PurchaseReturn = require('../models/PurchaseReturn');
const SerialHistory = require('../models/SerialHistory');
const StockTransfer = require('../models/StockTransfer');
const StockAdjustment = require('../models/StockAdjustment');
const AuditLog = require('../models/AuditLog');
const { getLondonDayStart } = require('../utils/dateKey');

const NO_IMEI_SUFFIX = '-no-imei';
/** AuditLog `changes.kind` written when a quantity is edited on the Products page. */
const QUANTITY_EDIT_KIND = 'item_quantity';
const MAX_RANGE_DAYS = 366;
const DAY_MS = 24 * 60 * 60 * 1000;

const IN_SOURCES = ['purchases', 'customerReturns', 'backFromSupplier', 'transfersIn', 'adjustmentsIn', 'quantityEditsIn'];
const OUT_SOURCES = ['sales', 'supplierReturns', 'transfersOut', 'adjustmentsOut', 'quantityEditsOut'];

const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
const idStr = (v) => (v == null ? '' : String(v._id || v));
const cleanSerials = (list) => [...new Set((list || []).map((s) => String(s || '').trim()).filter(Boolean))];

function parseDateKey(value) {
    const key = String(value || '').trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(key)) return null;
    const noon = new Date(`${key}T12:00:00.000Z`);
    // Rejects dates that roll over, e.g. 2026-02-31
    if (Number.isNaN(noon.getTime()) || noon.toISOString().slice(0, 10) !== key) return null;
    return noon;
}

/** London calendar days from..to (inclusive) as [start, end) UTC instants. */
function parseRange(from, to) {
    const fromNoon = parseDateKey(from);
    const toNoon = parseDateKey(to);
    if (!fromNoon || !toNoon) return { error: 'from and to must be valid dates (YYYY-MM-DD)' };
    if (fromNoon > toNoon) return { error: 'From date must be on or before To date' };
    if (Math.round((toNoon - fromNoon) / DAY_MS) + 1 > MAX_RANGE_DAYS) {
        return { error: `Date range cannot be longer than ${MAX_RANGE_DAYS} days` };
    }
    return { start: getLondonDayStart(fromNoon), end: getLondonDayStart(new Date(toNoon.getTime() + DAY_MS)) };
}

/** `purchaseId-itemId` or `purchaseId-itemId-no-imei` */
function parseSku(sku) {
    const s = String(sku || '').trim();
    const nonSerial = s.endsWith(NO_IMEI_SUFFIX);
    const m = /^([a-f0-9]{24})-([a-f0-9]{24})$/i.exec(nonSerial ? s.slice(0, -NO_IMEI_SUFFIX.length) : s);
    return m ? { purchaseId: m[1].toLowerCase(), itemId: m[2].toLowerCase(), nonSerial } : null;
}

/** Stock held by a sale / return line. null = not stock (repair payment, manual line). */
function stockOfLine(line) {
    const serials = cleanSerials(line.serialNumbers);
    const ref = parseSku(line.sku);
    const purchaseId = ref ? ref.purchaseId : idStr(line.purchaseId);
    const itemId = ref ? ref.itemId : idStr(line.purchaseItemId);
    if (serials.length > 0) return { serial: true, serials, qty: serials.length, purchaseId, itemId };
    if (ref && ref.nonSerial) return { serial: false, serials, qty: Math.max(0, num(line.quantity)), purchaseId, itemId };
    return null;
}

/** Find the purchase line behind a movement, surviving regenerated line _ids. */
function findLine(purchase, itemId, serials = []) {
    const items = (purchase && purchase.items) || [];
    const byId = items.find((i) => idStr(i._id) === itemId);
    if (byId) return byId;
    return items.find((i) => serials.some((s) => (i.imeis || []).some((x) => String(x).trim() === s))) || null;
}

/** Branch for a movement: the stock's own branch, else the purchase's only branch, else the document's. */
function branchOf(purchase, line, fallback) {
    if (line && line.sendTo) return idStr(line.sendTo);
    const branches = [...new Set(((purchase && purchase.items) || []).map((i) => idStr(i.sendTo)).filter(Boolean))];
    if (!line && branches.length === 1) return branches[0];
    return idStr(fallback);
}

function isSerialLine(item) {
    if (item.isOtherItem === true) return false;
    return (item.imeis || []).length > 0 || num(item.quantity) <= 0;
}

function createTotals(filter) {
    const make = (keys) => Object.fromEntries(keys.map((k) => [k, { quantity: 0, value: 0 }]));
    const sources = { ...make(IN_SOURCES), ...make(OUT_SOURCES) };
    let missingCost = 0;
    return {
        /** Stock with no branch shows under every branch on the Products page, so it counts here too. */
        add(source, { branch, serial, quantity, value }) {
            if (!quantity) return;
            if (filter.productType === 'serial' && !serial) return;
            if (filter.productType === 'non-serial' && serial) return;
            if (filter.branches && branch && !filter.branches.has(branch)) return;
            sources[source].quantity += quantity;
            sources[source].value += value;
            if (!value) missingCost += quantity;
        },
        result() {
            const side = (keys) => ({
                quantity: round2(keys.reduce((s, k) => s + sources[k].quantity, 0)),
                value: round2(keys.reduce((s, k) => s + sources[k].value, 0)),
                sources: Object.fromEntries(
                    keys.map((k) => [k, { quantity: round2(sources[k].quantity), value: round2(sources[k].value) }])
                ),
            });
            return { stockIn: side(IN_SOURCES), stockOut: side(OUT_SOURCES), unitsWithoutCost: round2(missingCost) };
        },
    };
}

const PURCHASE_FIELDS = 'date createdAt currency items._id items.sendTo items.purchasePrice items.imeis items.quantity items.isOtherItem';
/** Movement date: business time when recorded, else the fallback field. */
const datedBetween = (field, start, end) => ({
    $or: [
        { occurredAt: { $gte: start, $lt: end } },
        { occurredAt: null, [field]: { $gte: start, $lt: end } },
    ],
});

/**
 * @param {Object} opts
 * @param {string} opts.tenantId
 * @param {Date} opts.start inclusive
 * @param {Date} opts.end exclusive
 * @param {string[]|null} opts.locationIds null = all branches
 * @param {'all'|'serial'|'non-serial'} [opts.productType]
 */
async function getStockMovement({ tenantId, start, end, locationIds = null, productType = 'all' }) {
    const branches = locationIds ? new Set(locationIds.map(String)) : null;
    const totals = createTotals({ branches, productType });
    const inRange = { $gte: start, $lt: end };
    const editQuery = { entityType: 'Purchase', action: 'ADJUSTMENT', 'changes.kind': QUANTITY_EDIT_KIND, 'changes.tenantId': tenantId };

    const [received, sales, allSalesReturns, supplierReturns, repairsBack, edits, adjustments, transfers] = await Promise.all([
        Purchase.find({ tenantId, date: inRange }).select(PURCHASE_FIELDS).lean(),
        Sale.find({ tenantId, status: { $ne: 'voided' }, type: { $ne: 'repair' }, ...datedBetween('createdAt', start, end) })
            .select('items locationId').lean(),
        SalesReturn.find({ tenantId, ...datedBetween('date', start, end) }).select('items locationId linkedInvoiceRef restocksPurchases').lean(),
        PurchaseReturn.find({ tenantId, date: inRange }).select('purchase items').lean(),
        SerialHistory.find({ eventType: 'received_from_repair', createdAt: inRange }).select('serialNumber referenceId').lean(),
        AuditLog.find({ ...editQuery, performedAt: inRange }).select('changes').lean(),
        StockAdjustment.find({ tenantId, status: 'Posted', postedAtUtc: inRange }).lean(),
        // A transfer inside the selected branches moves nothing in or out, so "all branches" needs none.
        branches
            ? StockTransfer.find({
                tenantId,
                status: { $in: ['Dispatched', 'Received'] },
                $or: [{ dispatchedAtUtc: inRange }, { receivedAtUtc: inRange }],
            }).lean()
            : [],
    ]);

    const salesReturns = await dropReturnsOfVoidedSales(allSalesReturns, tenantId);

    // Purchases behind each movement (cost and branch)
    const repairReturnIds = [...new Set(repairsBack.map((h) => idStr(h.referenceId)).filter(Boolean))];
    const repairReturns = repairReturnIds.length
        ? await PurchaseReturn.find({ tenantId, _id: { $in: repairReturnIds } }).select('purchase items').lean()
        : [];
    const neededIds = new Set();
    for (const doc of [...sales, ...salesReturns]) {
        for (const line of doc.items || []) {
            const stock = stockOfLine(line);
            if (stock && stock.purchaseId) neededIds.add(stock.purchaseId);
        }
    }
    for (const r of [...supplierReturns, ...repairReturns]) neededIds.add(idStr(r.purchase));
    for (const t of transfers) for (const l of t.lines || []) if (l.purchaseId) neededIds.add(idStr(l.purchaseId));
    const transferSerials = cleanSerials(transfers.flatMap((t) => (t.serials || []).map((s) => s.serialOrImei)));

    const purchaseById = new Map(received.map((p) => [idStr(p._id), p]));
    const missing = [...neededIds].filter((id) => id && !purchaseById.has(id));
    const [extra, serialPurchases] = await Promise.all([
        missing.length ? Purchase.find({ tenantId, _id: { $in: missing } }).select(PURCHASE_FIELDS).lean() : [],
        transferSerials.length
            ? Purchase.find({ tenantId, 'items.imeis': { $in: transferSerials } }).select(PURCHASE_FIELDS).lean()
            : [],
    ]);
    for (const p of [...extra, ...serialPurchases]) purchaseById.set(idStr(p._id), p);
    const costBySerial = new Map();
    for (const p of serialPurchases) {
        for (const i of p.items || []) for (const s of cleanSerials(i.imeis)) costBySerial.set(s, num(i.purchasePrice));
    }

    // ── In: purchases (parcels and trade-ins), rebuilt to what was originally received ──
    await addReceived(totals, received, tenantId, editQuery);

    // ── Out: sales / In: customer returns ──
    for (const sale of sales) {
        for (const line of sale.items || []) {
            const stock = stockOfLine(line);
            if (!stock) continue;
            const purchase = purchaseById.get(stock.purchaseId);
            const item = findLine(purchase, stock.itemId, stock.serials);
            // Serial lines store the average cost per sold unit, so cost x line quantity is the line total.
            const units = stock.serial ? Math.max(1, num(line.quantity) || stock.qty) : stock.qty;
            const unitCost = num(line.unit_cost_at_sale) || num(item && item.purchasePrice);
            totals.add('sales', {
                branch: branchOf(purchase, item, sale.locationId),
                serial: stock.serial, quantity: stock.qty, value: unitCost * units,
            });
        }
    }
    for (const ret of salesReturns) {
        for (const line of ret.items || []) {
            const stock = stockOfLine(line);
            if (!stock) continue;
            const dest = line.returnDestination || 'restock';
            // A serial going on to the supplier is put back on the purchase first; its PurchaseReturn is the matching out.
            if (dest !== 'restock' && !(dest === 'return_to_supplier' && stock.serial)) continue;
            const purchase = purchaseById.get(stock.purchaseId);
            const item = findLine(purchase, stock.itemId, stock.serials);
            const unitCost = num(line.unit_cost_at_return) || num(item && item.purchasePrice);
            totals.add('customerReturns', {
                branch: branchOf(purchase, item, ret.locationId),
                serial: stock.serial, quantity: stock.qty, value: unitCost * stock.qty,
            });
        }
    }

    // ── Out: returned to supplier / In: received back from the supplier ──
    for (const ret of supplierReturns) {
        const purchase = purchaseById.get(idStr(ret.purchase));
        for (const line of ret.items || []) {
            const serials = cleanSerials(line.imeisReturned);
            const quantity = serials.length || num(line.quantityReturned);
            const item = findLine(purchase, idStr(line.purchaseItemId), serials);
            totals.add('supplierReturns', {
                branch: branchOf(purchase, item, null),
                serial: serials.length > 0, quantity, value: num(line.purchasePrice) * quantity,
            });
        }
    }
    const repairReturnById = new Map(repairReturns.map((r) => [idStr(r._id), r]));
    for (const h of repairsBack) {
        const ret = repairReturnById.get(idStr(h.referenceId));
        if (!ret) continue;
        const serial = String(h.serialNumber || '').trim();
        const line = (ret.items || []).find((l) => cleanSerials(l.imeisReturned).includes(serial));
        if (!line) continue;
        const purchase = purchaseById.get(idStr(ret.purchase));
        totals.add('backFromSupplier', {
            branch: branchOf(purchase, findLine(purchase, idStr(line.purchaseItemId), [serial]), null),
            serial: true, quantity: 1, value: num(line.purchasePrice),
        });
    }

    // ── Quantity edited by hand on the Products page ──
    for (const { changes } of edits) {
        const delta = num(changes.after) - num(changes.before);
        totals.add(delta > 0 ? 'quantityEditsIn' : 'quantityEditsOut', {
            branch: idStr(changes.locationId), serial: false,
            quantity: Math.abs(delta), value: Math.abs(delta) * num(changes.unitCost),
        });
    }

    // ── Stock adjustments ──
    for (const adj of adjustments) {
        const branch = idStr(adj.locationId);
        for (const l of adj.lines || []) {
            const quantity = Math.abs(num(l.deltaQty));
            totals.add(l.deltaQty > 0 ? 'adjustmentsIn' : 'adjustmentsOut', {
                branch, serial: false, quantity, value: num(l.valueSnapshot) || num(l.unitCostSnapshot) * quantity,
            });
        }
        for (const s of adj.serials || []) {
            totals.add(s.direction === 'IN' ? 'adjustmentsIn' : 'adjustmentsOut', {
                branch, serial: true, quantity: 1, value: num(s.valueSnapshot) || num(s.unitCostSnapshot),
            });
        }
    }

    // ── Transfers between branches: out when dispatched, in when received ──
    const within = (d) => d && d >= start && d < end;
    for (const t of transfers) {
        const from = idStr(t.fromLocationId);
        const to = idStr(t.toLocationId);
        if (branches.has(from) === branches.has(to)) continue;
        const leaves = branches.has(from);
        if (!within(leaves ? t.dispatchedAtUtc : t.receivedAtUtc)) continue;
        const source = leaves ? 'transfersOut' : 'transfersIn';
        const branch = leaves ? from : to;
        for (const l of t.lines || []) {
            const item = findLine(purchaseById.get(idStr(l.purchaseId)), idStr(l.purchaseItemId));
            totals.add(source, {
                branch, serial: false, quantity: num(l.qty),
                value: (num(l.unitCost) || num(item && item.purchasePrice)) * num(l.qty),
            });
        }
        for (const s of t.serials || []) {
            totals.add(source, {
                branch, serial: true, quantity: 1, value: costBySerial.get(String(s.serialOrImei).trim()) || 0,
            });
        }
    }

    return { ...totals.result(), currency: mainCurrency([...purchaseById.values()]) };
}

/** Voiding a sale gives back all its units and removes it from the report, so its returns must go too. */
async function dropReturnsOfVoidedSales(returns, tenantId) {
    const refs = [...new Set(returns.map((r) => String(r.linkedInvoiceRef || '').trim()).filter(Boolean))];
    if (refs.length === 0) return returns;
    const sales = await Sale.find({ tenantId, reference: { $in: refs } }).select('reference status').lean();
    const statusByRef = new Map(sales.map((s) => [s.reference, s.status]));
    return returns.filter((r) => {
        const ref = String(r.linkedInvoiceRef || '').trim();
        if (!ref) return true;
        // Permanently deleted sale: only drop returns known to have restocked.
        if (!statusByRef.has(ref)) return !r.restocksPurchases;
        return statusByRef.get(ref) !== 'voided';
    });
}

/** Add each purchase's originally received units. */
async function addReceived(totals, purchases, tenantId, editQuery) {
    if (purchases.length === 0) return;
    const ids = purchases.map((p) => p._id);
    const idStrings = ids.map(String);
    const firstCreated = purchases.reduce((m, p) => (p.createdAt && p.createdAt < m ? p.createdAt : m), new Date());

    const [sold, returned, edits, dispatched, restocks] = await Promise.all([
        // Stock can only be sold after its purchase was saved, which bounds the scan.
        Sale.aggregate([
            { $match: { tenantId, status: { $ne: 'voided' }, createdAt: { $gte: firstCreated } } },
            { $project: { locationId: 1, items: 1 } },
            { $unwind: '$items' },
            { $match: { 'items.sku': { $regex: `${NO_IMEI_SUFFIX}$` } } },
            {
                $group: {
                    _id: { sku: '$items.sku', cost: '$items.unit_cost_at_sale', locationId: '$locationId' },
                    quantity: { $sum: '$items.quantity' },
                },
            },
        ]),
        PurchaseReturn.find({ tenantId, purchase: { $in: ids } }).select('purchase items').lean(),
        AuditLog.find({ ...editQuery, entityId: { $in: idStrings } }).select('entityId changes').lean(),
        StockTransfer.find({ tenantId, status: { $in: ['Dispatched', 'Received'] }, 'lines.purchaseId': { $in: ids } })
            .select('lines fromLocationId').lean(),
        SalesReturn.find({ tenantId, 'items.restockPurchaseId': { $in: ids } })
            .select('items locationId linkedInvoiceRef restocksPurchases').lean(),
    ]);

    /** purchaseId -> units that were received but are no longer on the line */
    const gone = new Map(idStrings.map((id) => [id, []]));
    const note = (purchaseId, entry) => { const list = gone.get(purchaseId); if (list) list.push(entry); };

    for (const s of sold) {
        const ref = parseSku(s._id.sku);
        if (ref) note(ref.purchaseId, { itemId: ref.itemId, quantity: num(s.quantity), cost: num(s._id.cost), branch: s._id.locationId });
    }
    const returnedSerials = new Map();
    for (const r of returned) {
        for (const l of r.items || []) {
            const serials = cleanSerials(l.imeisReturned);
            if (serials.length === 0) {
                note(idStr(r.purchase), { itemId: idStr(l.purchaseItemId), quantity: num(l.quantityReturned), cost: num(l.purchasePrice) });
                continue;
            }
            const key = idStr(r.purchase);
            if (!returnedSerials.has(key)) returnedSerials.set(key, new Map());
            for (const s of serials) returnedSerials.get(key).set(s, { itemId: idStr(l.purchaseItemId), cost: num(l.purchasePrice) });
        }
    }
    for (const e of edits) {
        const c = e.changes;
        // Edits are their own dated movement, so take them back out of the purchase.
        note(String(e.entityId), { itemId: idStr(c.itemId), quantity: num(c.before) - num(c.after), cost: num(c.unitCost), branch: c.locationId });
    }
    for (const r of await dropReturnsOfVoidedSales(restocks, tenantId)) {
        for (const it of r.items || []) {
            if (it.restockedQty > 0) {
                note(idStr(it.restockPurchaseId), {
                    itemId: idStr(it.restockPurchaseItemId), quantity: -it.restockedQty,
                    cost: num(it.unit_cost_at_return), branch: r.locationId,
                });
            }
        }
    }
    for (const t of dispatched) {
        for (const l of t.lines || []) {
            if (l.purchaseId) note(idStr(l.purchaseId), { itemId: idStr(l.purchaseItemId), quantity: num(l.qty), cost: num(l.unitCost), branch: t.fromLocationId });
        }
    }

    for (const p of purchases) {
        const pid = idStr(p._id);
        const onPurchase = new Set();
        for (const item of p.items || []) {
            const serial = isSerialLine(item);
            const serials = cleanSerials(item.imeis);
            serials.forEach((s) => onPurchase.add(s));
            const quantity = serial ? serials.length : num(item.quantity);
            totals.add('purchases', { branch: branchOf(p, item, null), serial, quantity, value: quantity * num(item.purchasePrice) });
        }
        for (const g of gone.get(pid)) {
            const item = findLine(p, g.itemId);
            const cost = item ? num(item.purchasePrice) : g.cost;
            totals.add('purchases', { branch: branchOf(p, item, g.branch), serial: false, quantity: g.quantity, value: g.quantity * cost });
        }
        for (const [serial, info] of returnedSerials.get(pid) || []) {
            if (onPurchase.has(serial)) continue; // came back from the supplier
            totals.add('purchases', { branch: branchOf(p, findLine(p, info.itemId), null), serial: true, quantity: 1, value: info.cost });
        }
    }
}

function mainCurrency(purchases) {
    const counts = {};
    for (const p of purchases) if (p.currency) counts[p.currency] = (counts[p.currency] || 0) + 1;
    return Object.keys(counts).sort((a, b) => counts[b] - counts[a])[0] || 'GBP';
}

module.exports = { getStockMovement, parseRange, parseSku, stockOfLine, createTotals, QUANTITY_EDIT_KIND };
