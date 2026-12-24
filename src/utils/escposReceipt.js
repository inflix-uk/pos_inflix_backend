/**
 * Generate raw ESC/POS bytes for a sale receipt (80mm thermal).
 * Deterministic: same sale + settings => same bytes.
 * Commands: ESC @ init, ESC a alignment, ESC E bold, LF line feed, GS V cut.
 */
const { computeSaleVat } = require('./saleVat');
const { mergeReceiptPrinterSalesPrint } = require('./receiptPrinterPrintOptions');

const ESC = 0x1b;
const GS = 0x1d;
const LF = 0x0a;

function cmd(...bytes) {
    return Buffer.from(bytes);
}

/** Strip/replace Unicode so CP437 thermal printers do not print mojibake (e.g. ΓÇö for em dash). */
function escposSafeText(str) {
    return String(str || '')
        .replace(/^\uFEFF+/, '')
        .replace(/\u2022/g, '- ')
        .replace(/\u2014/g, '-')
        .replace(/\u2013/g, '-')
        .replace(/\u00b7/g, ' - ')
        .replace(/\u00a0/g, ' ')
        .replace(/[^\x09\x0a\x0d\x20-\x7e]/g, '')
        .trim();
}

function text(str) {
    if (str == null || str === '') return Buffer.alloc(0);
    return Buffer.from(escposSafeText(str), 'ascii');
}

function line(str) {
    return Buffer.concat([text(str || ''), cmd(LF)]);
}

function alignCenter() {
    return cmd(ESC, 0x61, 1);
}

function alignLeft() {
    return cmd(ESC, 0x61, 0);
}

function boldOn() {
    return cmd(ESC, 0x45, 1);
}

function boldOff() {
    return cmd(ESC, 0x45, 0);
}

function init() {
    return cmd(ESC, 0x40); // ESC @
}

function cut() {
    return cmd(GS, 0x56, 0); // GS V 0 (full cut)
}

/** Characters per line for Font A (12×24) by paper width — matches 80mm PDF layout. */
function lineCharsForPaper(paperWidthMm) {
    const w = Number(paperWidthMm);
    if (!Number.isFinite(w) || w <= 0) return 48;
    if (w <= 58) return 32;
    if (w <= 72) return 42;
    return 48;
}

function dividerLine(cols) {
    return '-'.repeat(Math.max(8, cols));
}

function feedLines(n) {
    const count = Math.max(0, Math.min(12, n));
    const bytes = new Array(count).fill(LF);
    return cmd(...bytes);
}

/**
 * Minimal init — only commands widely supported on Epson/Star clones.
 * GS ( W / GS L often print a literal "?" on cheap Windows RAW drivers.
 */
function printerInit() {
    return Buffer.concat([
        init(),
        cmd(ESC, 0x4d, 0), // Font A (48 cols on 80mm)
        cmd(ESC, 0x32) // default line spacing
    ]);
}

/** Double-height shop title (avoid ESC E bold — prints "?" on some firmware). */
function doubleHeightOn() {
    return cmd(ESC, 0x21, 0x10);
}

function doubleHeightOff() {
    return cmd(ESC, 0x21, 0);
}

/** Word-wrap one line to fit thermal column width (Font A). */
function wrapTextLine(text, maxChars) {
    const cols = Math.max(8, maxChars);
    const t = escposSafeText(text);
    if (!t) return [];
    if (t.length <= cols) return [t];

    const words = t.split(/\s+/).filter(Boolean);
    const out = [];
    let current = '';

    for (const word of words) {
        if (word.length > cols) {
            if (current) {
                out.push(current);
                current = '';
            }
            for (let i = 0; i < word.length; i += cols) {
                out.push(word.slice(i, i + cols));
            }
            continue;
        }
        const next = current ? `${current} ${word}` : word;
        if (next.length <= cols) {
            current = next;
        } else {
            out.push(current);
            current = word;
        }
    }
    if (current) out.push(current);
    return out;
}

/** Split receipt terms/body on newlines and wrap each paragraph for 80mm paper. */
function expandReceiptTextLines(text, maxChars, maxLines = 80) {
    const normalized = String(text || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
    const out = [];
    for (const para of normalized.split('\n')) {
        const trimmed = para.trim();
        if (!trimmed) {
            if (out.length && out[out.length - 1] !== '') out.push('');
            continue;
        }
        for (const ln of wrapTextLine(trimmed, maxChars)) {
            out.push(ln);
            if (out.length >= maxLines) return out;
        }
    }
    return out;
}

function pushCenteredLines(parts, lines, maxChars) {
    const rows = (lines || []).map((l) => String(l || '').trim()).filter(Boolean);
    if (!rows.length) return;
    parts.push(alignCenter());
    for (const row of rows) {
        for (const wrapped of wrapTextLine(row, maxChars)) {
            parts.push(line(wrapped));
        }
    }
    parts.push(alignLeft());
}

function pushLeftWrappedLines(parts, lines) {
    parts.push(alignLeft());
    for (const row of lines || []) {
        if (!row) {
            parts.push(line());
            continue;
        }
        parts.push(line(row));
    }
}

/** ASCII-safe amounts (UTF-8 £ often prints as ú on thermal drivers). */
function formatMoney(n) {
    const v = Number(n);
    if (!Number.isFinite(v)) return 'GBP 0.00';
    return `GBP ${v.toFixed(2)}`;
}

/** Date only (matches 80mm PDF ref/date row). */
function formatReceiptDate(iso) {
    if (!iso) return '';
    return new Date(iso).toLocaleDateString('en-GB', {
        day: '2-digit',
        month: 'short',
        year: 'numeric'
    });
}

/** One line with left and right text (ref + date, total amount). */
function lineLeftRight(cols, left, right) {
    const l = String(left || '');
    const r = String(right || '');
    const maxLeft = Math.max(8, cols - r.length - 1);
    const leftClip = l.slice(0, maxLeft);
    const pad = Math.max(1, cols - leftClip.length - r.length);
    return line(leftClip + ' '.repeat(pad) + r);
}

function appendPaymentBreakdown(parts, sale, cols) {
    const p = sale.payments;
    const hasWholesale =
        p &&
        (Number(p.cash) > 0 || Number(p.card) > 0 || Number(p.bank) > 0 || Number(p.credit) > 0);
    if (hasWholesale) {
        parts.push(line(dividerLine(cols)));
        parts.push(boldOn());
        parts.push(line('Payments'));
        parts.push(boldOff());
        const rows = [];
        if (Number(p.cash) > 0) rows.push({ method: 'Cash', amount: p.cash });
        if (Number(p.card) > 0) rows.push({ method: 'Card', amount: p.card });
        if (Number(p.bank) > 0) rows.push({ method: 'Bank', amount: p.bank });
        if (Number(p.credit) > 0) rows.push({ method: 'Balance to pay', amount: p.credit });
        for (const { method, amount } of rows) {
            parts.push(line(`${method} - ${formatMoney(amount)}`.slice(0, cols)));
        }
        parts.push(line());
        return;
    }
    const method = String(sale.paymentMethod || '').toLowerCase();
    if (!method || method === 'credit') return;
    const total = (sale.total != null ? Number(sale.total) : 0) - (sale.discount != null ? Number(sale.discount) : 0);
    const label = method.charAt(0).toUpperCase() + method.slice(1);
    parts.push(line(dividerLine(cols)));
    parts.push(boldOn());
    parts.push(line('Payments'));
    parts.push(boldOff());
    parts.push(line(`${label} - ${formatMoney(total)}`.slice(0, cols)));
    parts.push(line());
}

/** ESC p + real-time pulse (pin 0 = drawer kick connector on most Epson/Star). */
function drawerKick(pin = 0, onTime = 60, offTime = 120) {
    const m = pin === 1 ? 1 : 0;
    return Buffer.concat([
        cmd(ESC, 0x70, m, onTime & 0xff, offTime & 0xff),
        cmd(0x10, 0x14, 0x01, m, 0x19)
    ]);
}

function saleHasCashPayment(sale) {
    if (!sale) return false;
    if (String(sale.paymentMethod || '').toLowerCase() === 'cash') return true;
    const payments = sale.payments;
    if (payments && Number(payments.cash) > 0) return true;
    return false;
}

/** Match frontend invoicePrint SLUG_TO_SALE_FIELD (sale line flat fields). */
const SLUG_TO_SALE_FIELD = {
    grade: 'grade',
    condition: 'grade',
    brands: 'brand',
    brand: 'brand',
    brands_model: 'brandModel',
    brand_model: 'brandModel',
    model: 'brandModel',
    make: 'brandModel',
    storage: 'capacity',
    capacity: 'capacity',
    colour: 'colour',
    color: 'colour'
};

function summaryItemName(item) {
    const name = String(item.name || '').trim();
    const colour = String(item.colour || '').trim();
    if (!colour) return name || '-';
    const escaped = colour.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return name.replace(new RegExp(`\\s*\\b${escaped}\\b\\s*`, 'gi'), ' ').replace(/\s+/g, ' ').trim() || name || '-';
}

function withCategorySuffix(base, category) {
    const b = String(base || '').trim() || '-';
    const cat = String(category || '').trim();
    if (!cat) return b;
    if (b.toUpperCase().includes(cat.toUpperCase())) return b;
    return `${b} (${cat})`;
}

function itemsSummaryLineWithGrade(item, baseOverride) {
    const base = (baseOverride != null ? String(baseOverride).trim() : summaryItemName(item)) || '-';
    const g = String(item.grade || '').trim();
    if (!g) return base || '-';
    const upper = base.toUpperCase();
    const gUp = g.toUpperCase();
    if (
        upper.endsWith(` ${gUp}`) ||
        upper.endsWith(` - ${gUp}`) ||
        new RegExp(`\\b${gUp.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`).test(upper)
    ) {
        return base;
    }
    return `${base} - ${g}`.trim();
}

function saleItemValueForSlug(item, slug) {
    const s = String(slug).toLowerCase();
    const field = SLUG_TO_SALE_FIELD[s];
    if (!field) return '';
    const v = item[field];
    return v != null && String(v).trim() ? String(v).trim() : '';
}

function appendOrderedAttributes(baseLine, slugOrder, getValue) {
    const nm = String(baseLine || '').trim() || '-';
    const parts = [];
    for (const slug of slugOrder) {
        const v = getValue(slug);
        if (v) parts.push(v);
    }
    if (parts.length === 0) return nm;
    const nmUp = nm.toUpperCase();
    const extra = parts.filter((p) => !nmUp.includes(String(p).toUpperCase()));
    if (extra.length === 0) return nm;
    return `${nm} - ${extra.join(' - ')}`;
}

function receiptItemDescriptionLine(item, slugOrder, categoryName) {
    const rawName = summaryItemName(item).trim() || String(item.name || '').trim() || '-';
    const nm = withCategorySuffix(rawName, categoryName);
    if (!slugOrder || !slugOrder.length) return itemsSummaryLineWithGrade(item, nm);
    const out = appendOrderedAttributes(nm, slugOrder, (slug) => saleItemValueForSlug(item, slug));
    if (out === nm) return itemsSummaryLineWithGrade(item, nm);
    return out;
}

/**
 * @param {Object} sale - Sale document (lean): reference, type, items[], subtotal, tax, total, discount, customerName, payments, previousBalance, amountDue, createdAt
 * @param {Object} settings - { companyName, companyAddress, receiptTerms, salesPrint?, logoEscpos?: Buffer, qrEscpos?: Buffer }
 * @param {Record<string, string[]>} [variantAttributeSlugsOrderBySku] - SKU → slugs in category order (invoice PDF parity)
 * @param {Record<string, string>} [categoryNameBySku] - SKU → inventory category name (receipt line items)
 * @returns {Buffer} raw ESC/POS bytes
 */
function buildReceiptEscpos(sale, settings, variantAttributeSlugsOrderBySku = {}, categoryNameBySku = {}) {
    const parts = [];
    const shopName =
        escposSafeText(
            (settings && (settings.shopDisplayName || settings.companyName)) || 'Company'
        ) || 'Company';
    const companyAddress = (settings && settings.companyAddress) || '';
    const locationPhone = (settings && settings.locationPhone) || '';
    const locationEmail = (settings && settings.locationEmail) || '';
    const receiptTerms = (settings && settings.receiptTerms) || '';
    const saleVat = sale.vat && sale.vat.applied
        ? computeSaleVat(sale.items, { pricesInclude: sale.vat.pricesInclude, discount: sale.discount })
        : null;
    const vatNumber = String((settings && settings.vatNumber) || '').trim();
    const o = mergeReceiptPrinterSalesPrint((settings && settings.salesPrint) || {});
    const cols = lineCharsForPaper(o.paperWidthMm);

    const ref = (sale.reference || '').trim();
    const dateStr = formatReceiptDate(sale.createdAt);

    let hasMetaForDivider = false;
    const markMeta = () => {
        hasMetaForDivider = true;
    };
    const willPrintItems = o.showLineItems !== false && (sale.items || []).length > 0;
    let dividerBeforeItemsDone = false;
    const drawDividerBeforeItems = () => {
        if (dividerBeforeItemsDone) return;
        if (hasMetaForDivider || willPrintItems) {
            parts.push(line(dividerLine(cols)));
            dividerBeforeItemsDone = true;
        }
    };

    parts.push(printerInit());

    if (o.openCashDrawerOnCashPayment !== false && saleHasCashPayment(sale)) {
        const pin = o.cashDrawerPin === 1 ? 1 : 0;
        parts.push(drawerKick(pin));
    }

    for (const section of o.sectionOrder) {
        switch (section) {
            case 'logo': {
                if (o.showLogo === false) break;
                if (settings.logoEscpos && settings.logoEscpos.length) {
                    parts.push(settings.logoEscpos);
                    parts.push(line());
                }
                break;
            }
            case 'shop_name': {
                if (o.showShopName === false) break;
                parts.push(alignCenter());
                parts.push(doubleHeightOn());
                parts.push(line(shopName.slice(0, cols)));
                parts.push(doubleHeightOff());
                parts.push(alignLeft());
                parts.push(line());
                break;
            }
            case 'shop_address': {
                if (o.showShopAddress === false || !companyAddress) break;
                pushCenteredLines(
                    parts,
                    companyAddress.split('\n').slice(0, 6),
                    cols
                );
                parts.push(line());
                break;
            }
            case 'location_phone': {
                if (o.showLocationPhone === false || !String(locationPhone).trim()) break;
                parts.push(alignCenter());
                parts.push(line(`Tel: ${String(locationPhone).trim().slice(0, cols - 5)}`));
                parts.push(alignLeft());
                parts.push(line());
                markMeta();
                break;
            }
            case 'location_email': {
                if (o.showLocationEmail === false || !String(locationEmail).trim()) break;
                parts.push(alignCenter());
                parts.push(line(String(locationEmail).trim().slice(0, cols)));
                parts.push(alignLeft());
                parts.push(line());
                markMeta();
                break;
            }
            case 'receipt_title': {
                if (o.showReceiptTitle === false) break;
                parts.push(alignCenter());
                parts.push(boldOn());
                parts.push(line('RECEIPT'));
                parts.push(boldOff());
                parts.push(alignLeft());
                parts.push(line());
                break;
            }
            case 'ref_date': {
                if (o.showReferenceAndDate === false) break;
                parts.push(lineLeftRight(cols, `Ref: ${ref}`, dateStr));
                markMeta();
                break;
            }
            case 'reference_qr': {
                if (o.showReceiptReferenceQr === false) break;
                const qrPayload = ref || String(sale._id || '').trim();
                if (!qrPayload) break;
                if (settings.qrEscpos && settings.qrEscpos.length) {
                    parts.push(settings.qrEscpos);
                    parts.push(alignCenter());
                    parts.push(line(qrPayload.slice(0, cols)));
                    parts.push(alignLeft());
                    parts.push(line());
                    markMeta();
                }
                break;
            }
            case 'customer_name_address': {
                if (o.showCustomerNameAndAddress === false) break;
                parts.push(line(sale.customerName || 'Walk-in'));
                if (sale.customerAddress && String(sale.customerAddress).trim()) {
                    parts.push(line(String(sale.customerAddress).trim().replace(/\n/g, ', ').slice(0, cols)));
                }
                markMeta();
                break;
            }
            case 'customer_phone': {
                if (o.showCustomerPhone === false || !sale.customerPhone || !String(sale.customerPhone).trim()) break;
                parts.push(line(`Tel: ${String(sale.customerPhone).trim().slice(0, cols - 5)}`));
                markMeta();
                break;
            }
            case 'customer_email': {
                if (o.showCustomerEmail === false || !sale.customerEmail || !String(sale.customerEmail).trim()) break;
                parts.push(line(String(sale.customerEmail).trim().slice(0, cols)));
                markMeta();
                break;
            }
            case 'items': {
                drawDividerBeforeItems();
                if (o.showLineItems === false) break;
                (sale.items || []).forEach((item, idx) => {
                    const slugOrder = item.sku ? variantAttributeSlugsOrderBySku[item.sku] : undefined;
                    const categoryName = item.sku ? categoryNameBySku[item.sku] : undefined;
                    const desc = receiptItemDescriptionLine(item, slugOrder, categoryName);
                    parts.push(line(desc.slice(0, cols)));
                    if (o.showItemSerials !== false && item.serialNumbers && item.serialNumbers.length > 0) {
                        for (const ln of wrapTextLine(`IMEI: ${item.serialNumbers.join(', ')}`, cols)) {
                            parts.push(line(ln));
                        }
                    }
                    const qty = item.quantity || 1;
                    // Receipts always show what the customer pays, so VAT added on top is included.
                    const lineTotal = saleVat
                        ? saleVat.lines[idx].grossBeforeDiscount
                        : qty * (item.price != null ? Number(item.price) : 0);
                    const price = saleVat ? lineTotal / qty : (item.price != null ? Number(item.price) : 0);
                    parts.push(line(`${qty} x ${formatMoney(price)} = ${formatMoney(lineTotal)}`.slice(0, cols)));
                    parts.push(line());
                });
                break;
            }
            case 'total': {
                if (o.showTotal === false) break;
                parts.push(line(dividerLine(cols)));
                const subtotal = saleVat ? saleVat.total : sale.subtotal != null ? Number(sale.subtotal) : 0;
                const discount = sale.discount != null ? Number(sale.discount) : 0;
                // sale.total is pre-discount in this codebase; final amount is total - discount (mirrors A4 / 80mm PDF).
                const finalTotal = (sale.total != null ? Number(sale.total) : 0) - discount;
                if (discount > 0) {
                    parts.push(lineLeftRight(cols, 'Subtotal:', formatMoney(subtotal)));
                    const lbl = sale.discountType === 'percent' && sale.discountValue
                        ? `Discount (${Math.min(100, Number(sale.discountValue))}%):`
                        : 'Discount:';
                    parts.push(lineLeftRight(cols, lbl, `-${formatMoney(discount)}`));
                }
                parts.push(boldOn());
                parts.push(lineLeftRight(cols, 'Total:', formatMoney(finalTotal)));
                parts.push(boldOff());
                if (saleVat) {
                    for (const g of saleVat.summary) {
                        if (g.scheme === 'vat') {
                            parts.push(lineLeftRight(cols, `VAT ${g.rate}% in ${formatMoney(g.gross)}:`, formatMoney(g.vat)));
                        } else {
                            parts.push(lineLeftRight(cols, g.scheme === 'margin' ? 'Margin scheme items:' : 'VAT exempt items:', formatMoney(g.gross)));
                        }
                    }
                    if (saleVat.summary.some((g) => g.scheme === 'margin')) {
                        parts.push(line('Margin scheme - second hand goods'));
                    }
                    if (vatNumber) parts.push(line(`VAT no. ${vatNumber}`.slice(0, cols)));
                }
                parts.push(line());
                appendPaymentBreakdown(parts, sale, cols);
                break;
            }
            case 'terms': {
                if (o.showTermsText === false || !receiptTerms) break;
                const termLines = expandReceiptTextLines(receiptTerms, cols);
                if (!termLines.length) break;
                parts.push(line());
                pushLeftWrappedLines(parts, termLines);
                parts.push(line());
                break;
            }
            case 'thank_you': {
                if (o.showThankYou === false) break;
                parts.push(alignCenter());
                parts.push(line('Thank you'));
                parts.push(line());
                break;
            }
            default:
                break;
        }
    }

    parts.push(feedLines(5));
    parts.push(cut());

    return Buffer.concat(parts);
}

module.exports = {
    buildReceiptEscpos,
    saleHasCashPayment,
    drawerKick,
    lineCharsForPaper,
    dividerLine,
    wrapTextLine,
    expandReceiptTextLines
};
