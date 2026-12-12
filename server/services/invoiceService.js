const { query, withTransaction, setActor } = require('../db/postgres');
const { todayStoreDate } = require('../utils/dates');
const { AppError, ERROR_CODES } = require('../../shared/errorCodes');
const { assertNotOwnRequest } = require('../../shared/authzPolicy');
const { nextDocumentNumber } = require('../utils/docNumbers');
const { checkSelection: checkBatchSelection } = require('./batchService');
const paymentFeeService = require('./paymentFeeService');
const lineCogs = require('./lineCogsService');
const { applyStockMovement, lockVariants, emitDeferred } = require('./stockService');
const { assertQuantity } = require('../utils/quantity');
const { assertWithinCreditLimit } = require('./customerService');
const { emitCustomerChanged } = require('../utils/customerEvents');
const { logActivity } = require('../utils/activityLog');
const { snapshotInvoiceCustomer } = require('../utils/customerSnapshot');
const { getStoreSettings } = require('../config/storeSettings');
const {
  createWarrantiesFromInvoice,
  voidWarrantiesForInvoice,
} = require('./warrantyService');
const cashService = require('./cashService');
const bankService = require('./bankService');
const journalService = require('./journalService');
const notificationService = require('./notificationService');
const pricingRestrictionService = require('./pricingRestrictionService');
const { emitEvent } = require('../socket/events');

// Lazy-require to avoid circular deps and to keep puppeteer cold-start cost
// off the boot path. Returns null if PDF generation is unavailable.
function safeLoadPdfService() {
  try {
    // eslint-disable-next-line global-require
    return require('./pdfService');
  } catch (err) {
    console.warn('[invoiceService] pdfService unavailable:', err.message);
    return null;
  }
}

const DEFAULT_TAX_RATE = 5.0;

// Authoritative VAT rate for new/recalculated invoices — never trust the client.
async function resolveInvoiceTaxRate(client = null) {
  const q = client ? client.query.bind(client) : query;
  const { rows } = await q(
    `SELECT vat_enabled, vat_rate
       FROM app_settings
      ORDER BY updated_at DESC
      LIMIT 1`,
  );
  const row = rows[0];
  if (!row || row.vat_enabled === false) return 0;
  const rate = Number(row.vat_rate);
  return Number.isFinite(rate) ? rate : DEFAULT_TAX_RATE;
}

function money(n) {
  n = Number(n) || 0;
  // Math.round(n*100)/100 alone mis-rounds values that land exactly on a
  // half-cent boundary due to IEEE-754 float representation (e.g. 2.90*0.05
  // is stored as 0.14499999999999999, rounding down to 0.14 instead of 0.15).
  // A tiny epsilon nudges genuine .xx5 boundaries the right way without
  // affecting any other value.
  return n < 0 ? -Math.round(-n * 100 + 1e-9) / 100 : Math.round(n * 100 + 1e-9) / 100;
}

function clampNonNegative(n) {
  const v = money(n);
  return v < 0 ? 0 : v;
}

// Sanitize a PC identifier ("PC-1", "pc 2", "p1") into the compact form used
// inside invoice numbers (P1, P2). Anything not alphanumeric is stripped.
function shortenPcCode(raw) {
  if (!raw) return 'P0';
  const s = String(raw).toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (!s) return 'P0';
  return s.length > 6 ? s.slice(0, 6) : s;
}

// Generate the next invoice number for the given PC. Format:
//   INV-{YEAR}-{PC_CODE}-{SEQ5}
// e.g. INV-2026-P1-00042. Sequences are per (year × PC).
async function generateInvoiceNumber(client, { year, pcIdentifier }) {
  const pc = shortenPcCode(pcIdentifier);
  const { formatted } = await nextDocumentNumber(client, 'INV', year, {
    scope: pc,
    padWidth: 5,
  });
  return { invoiceNumber: formatted, pcCode: pc };
}

// Compute totals from items + payments + invoice-level discount/tax rate.
function computeTotals({ items, payments, invoiceDiscount = 0, taxRate = DEFAULT_TAX_RATE }) {
  const subtotal = items.reduce(
    (sum, it) => sum + money(Number(it.quantity) * Number(it.unit_price)),
    0,
  );
  const itemDiscount = items.reduce(
    (sum, it) => sum + money(it.discount_amount || 0),
    0,
  );
  const invDisc = clampNonNegative(invoiceDiscount || 0);
  const discount = money(itemDiscount + invDisc);
  const taxable = clampNonNegative(money(subtotal - discount));
  const tax = money(taxable * (Number(taxRate) / 100));
  const total = money(taxable + tax);
  const amountPaid = payments.reduce(
    (sum, p) => sum + money(p.amount || 0),
    0,
  );
  const balanceDue = clampNonNegative(money(total - amountPaid));
  let paymentStatus = 'unpaid';
  // Nothing owed means paid, regardless of amountPaid — otherwise a
  // fully-discounted (total = 0) invoice with amountPaid = 0 never reaches
  // 'paid' and stays flagged as outstanding forever.
  if (balanceDue <= 0.001) paymentStatus = 'paid';
  else if (amountPaid > 0.001) paymentStatus = 'partial';

  return {
    subtotal: money(subtotal),
    discountAmount: discount,
    invoiceDiscount: invDisc,
    taxableAmount: taxable,
    taxRate: Number(taxRate),
    taxAmount: tax,
    total,
    amountPaid: money(amountPaid),
    balanceDue,
    paymentStatus,
  };
}

// Sales audit SI-02: a draft sale belongs to the cashier who started it
// (owner_id). Only the owner changes, pays or confirms it; anyone else takes
// it over first (POST /invoices/:id/take-over), which is logged. Drafts the
// system made itself (replacements) have no owner. Call under the invoice's
// row lock.
async function assertDraftOwner(client, invoice, userId) {
  if (invoice.status !== 'draft' || !invoice.owner_id || invoice.owner_id === userId) return;
  const { rows } = await client.query(
    `SELECT COALESCE(e.name, u.username) AS name FROM users u
       LEFT JOIN employees e ON e.id = u.employee_id WHERE u.id = $1`,
    [invoice.owner_id],
  );
  const owner = rows[0]?.name || 'another cashier';
  throw new AppError(ERROR_CODES.BIZ_INVOICE_LOCKED,
    `This sale belongs to ${owner}. Take it over to continue.`,
    { status: 409, details: { reason: 'draft_owned_by_other', ownerId: invoice.owner_id, ownerName: owner } });
}

// Sale quantities (invoice audit F13) follow the shared stock quantity rule.
function assertSaleQuantity(quantity, { soldBy = null, name = 'item' } = {}) {
  assertQuantity(quantity, { soldBy, name });
}

// Compute per-line subtotal/total honouring percent OR amount discount.
function computeLineFigures(item) {
  const qty = money(item.quantity);
  const unit = money(item.unit_price);
  const subtotal = money(qty * unit);
  let discountAmount = money(item.discount_amount || 0);
  const discountPercent = Number(item.discount_percent || 0);
  if (discountPercent > 0 && !discountAmount) {
    discountAmount = money(subtotal * (discountPercent / 100));
  }
  if (discountAmount > subtotal) discountAmount = subtotal;
  const total = money(subtotal - discountAmount);
  return { lineSubtotal: subtotal, lineTotal: total, discountAmount };
}

// Persist the cart items for a draft invoice. Removes existing rows and
// inserts the new ones. Snapshots product_name/variant_attributes/sku from
// product_variants at this moment so a draft re-save reflects current data.
//
// Batch approach: two queries load ALL variants + attributes at once (via
// ANY($1)) instead of 2 queries per item, cutting a 20-item invoice from
// 40 queries + inserts down to 2 + 20 inserts.
async function replaceItems(client, invoiceId, items, { append = false, startPosition = 0, allowPriceOverride = false } = {}) {
  if (!append) {
    await client.query(`DELETE FROM invoice_items WHERE invoice_id = $1`, [invoiceId]);
  }

  // Custom (non-catalog, third-party) lines carry their own description and
  // price — they never touch product_variants or stock, so they're kept
  // out of the batch variant/attribute lookup below and inserted inline,
  // in their original position among the catalog items.
  const validItems = items.filter((i) => i.is_custom || i.variant_id);
  if (!validItems.length) return;

  // Deduplicate variant IDs — a cart may have the same variant twice.
  const variantIds = [...new Set(validItems.filter((i) => !i.is_custom).map((i) => i.variant_id))];

  const [{ rows: variantRows }, { rows: attrRows }] = await Promise.all([
    client.query(
      `SELECT v.id, v.product_id, v.sku, v.cost_price, v.selling_price,
              v.is_active AND p.is_active AS sellable,
              p.name AS product_name, p.unit_label, p.sold_by
         FROM product_variants v
         JOIN products p ON p.id = v.product_id
        WHERE v.id = ANY($1)`,
      [variantIds],
    ),
    client.query(
      `SELECT pva.variant_id, a.name, a.unit, av.value
         FROM product_variant_attributes pva
         JOIN product_attribute_values av ON av.id = pva.attribute_value_id
         JOIN product_attributes a        ON a.id = av.attribute_id
        WHERE pva.variant_id = ANY($1)`,
      [variantIds],
    ),
  ]);

  const variantMap = new Map(variantRows.map((v) => [v.id, v]));
  const restrictionMap = await pricingRestrictionService.getRestrictionsMap(
    client,
    variantRows.map((v) => v.product_id),
  );

  // Group flat attribute rows into { variant_id → { name: value } } map.
  const attrMap = new Map();
  for (const r of attrRows) {
    if (!attrMap.has(r.variant_id)) attrMap.set(r.variant_id, {});
    const attrs = attrMap.get(r.variant_id);
    attrs[r.name] = r.unit ? `${r.value}${r.unit}` : r.value;
  }

  let position = startPosition;
  for (const raw of validItems) {
    if (raw.is_custom) {
      // Custom line: no variant, no catalog price to compare against —
      // the caller (invoicesController.assertCanAddItems) already checked
      // invoice.custom_item before we got here, so the client-supplied
      // price/cost are trusted the same way an override_price caller's
      // price is. cost_price_at_time reuses the normal column so every
      // COGS-reading query (getKPIs, reports, journal COGS split) picks it
      // up with no separate code path.
      // A custom line has no catalog unit, so only the decimal/bound rules apply.
      assertSaleQuantity(raw.quantity, { soldBy: 'custom', name: raw.custom_description || 'custom item' });
      const item = {
        quantity: money(raw.quantity),
        unit_price: money(raw.unit_price || 0),
        discount_amount: money(raw.discount_amount || 0),
        discount_percent: Number(raw.discount_percent || 0),
      };
      const figures = computeLineFigures(item);
      await client.query(
        `INSERT INTO invoice_items (
          invoice_id, product_id, variant_id, product_name, variant_attributes,
          sku, unit_label, quantity, unit_price, cost_price_at_time,
          discount_percent, discount_amount, line_subtotal, line_total, position,
          serial_number, is_custom, third_party_name
        ) VALUES ($1,NULL,NULL,$2,'{}',NULL,$3,$4,$5,$6,$7,$8,$9,$10,$11,NULL,true,$12)`,
        [
          invoiceId,
          String(raw.custom_description || '').trim().slice(0, 200),
          'pcs',
          item.quantity,
          item.unit_price,
          money(raw.custom_cost_price || 0),
          item.discount_percent,
          figures.discountAmount,
          figures.lineSubtotal,
          figures.lineTotal,
          position++,
          raw.third_party_name ? String(raw.third_party_name).trim().slice(0, 200) : null,
        ],
      );
      continue;
    }

    const v = variantMap.get(raw.variant_id);
    if (!v) {
      throw new AppError(
        ERROR_CODES.RESOURCE_NOT_FOUND,
        `Variant ${raw.variant_id} not found.`,
        { status: 404 },
      );
    }
    // The till hides deactivated products, but the API took any variant id.
    if (v.sellable === false) {
      throw new AppError(
        ERROR_CODES.BIZ_INVALID_STATE,
        `${v.product_name} has been deactivated and can't be sold.`,
        { status: 409, details: { variantId: raw.variant_id } },
      );
    }
    const variantAttrs = attrMap.get(raw.variant_id) || {};
    assertSaleQuantity(raw.quantity, { soldBy: v.sold_by, name: v.product_name });

    // Price is server-authoritative: a client-supplied unit_price is only
    // honoured for callers holding invoice.override_price (checked by the
    // caller and passed in as allowPriceOverride). Everyone else always
    // gets the product's current selling_price, no matter what they send —
    // the discount fields remain the normal, unprivileged way to mark down
    // a line.
    const item = {
      quantity: money(raw.quantity),
      unit_price: money(allowPriceOverride && raw.unit_price != null ? raw.unit_price : v.selling_price),
      discount_amount: money(raw.discount_amount || 0),
      discount_percent: Number(raw.discount_percent || 0),
    };
    const figures = computeLineFigures(item);

    // Net per-unit price after discount — checked against any restriction
    // regardless of allowPriceOverride, so a permitted price override
    // can't be combined with a discount to slip under a configured floor.
    pricingRestrictionService.assertPriceAllowed({
      restriction: restrictionMap.get(v.product_id),
      catalogPrice: v.selling_price,
      netUnitPrice: item.quantity > 0 ? figures.lineTotal / item.quantity : item.unit_price,
      productName: v.product_name,
    });

    const serial =
      raw.serial_number && String(raw.serial_number).trim()
        ? String(raw.serial_number).trim()
        : null;

    const batchSelection = await checkBatchSelection(client, v.id, raw.batch_selection, item.quantity);

    await client.query(
      `INSERT INTO invoice_items (
        invoice_id, product_id, variant_id, product_name, variant_attributes,
        sku, unit_label, quantity, unit_price, cost_price_at_time,
        discount_percent, discount_amount, line_subtotal, line_total, position,
        serial_number, batch_selection
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)`,
      [
        invoiceId,
        v.product_id,
        v.id,
        v.product_name,
        JSON.stringify(variantAttrs),
        v.sku,
        v.unit_label || 'pcs',
        item.quantity,
        item.unit_price,
        money(v.cost_price || 0),
        item.discount_percent,
        figures.discountAmount,
        figures.lineSubtotal,
        figures.lineTotal,
        position++,
        serial,
        batchSelection ? JSON.stringify(batchSelection) : null,
      ],
    );
  }
}

async function loadItemsForInvoice(client, invoiceId) {
  const { rows } = await client.query(
    `SELECT * FROM invoice_items WHERE invoice_id = $1 ORDER BY position ASC, created_at ASC`,
    [invoiceId],
  );
  return rows;
}

async function loadPaymentsForInvoice(client, invoiceId) {
  const { rows } = await client.query(
    `SELECT * FROM invoice_payments WHERE invoice_id = $1 ORDER BY timestamp ASC`,
    [invoiceId],
  );
  return rows;
}

// The invoice-level discount is not part of any line, so replaceItems can't
// see it. Spread it across lines in proportion to their line totals and
// re-check every restricted product — otherwise an invoice discount would
// slip a restricted item below its minimum / max-discount floor. Only call
// where the invoice discount can be set or changed (draft create/update,
// edit-request approval), never on payment/return recalculations.
// Decision (review 5 Nov): a held sale keeps the price the customer was quoted,
// but at confirm it must still be allowed today. Drafts never expire, so
// before, a product deactivated or given a minimum price after the sale was
// parked still went through at the old terms.
async function assertDraftStillSellable(client, invoiceId) {
  const { rows: items } = await client.query(
    `SELECT it.product_id, it.product_name, it.quantity, it.line_total, it.is_custom,
            v.selling_price, v.is_active AND p.is_active AS sellable
       FROM invoice_items it
       LEFT JOIN product_variants v ON v.id = it.variant_id
       LEFT JOIN products p ON p.id = v.product_id
      WHERE it.invoice_id = $1`,
    [invoiceId],
  );
  const catalog = items.filter((it) => !it.is_custom && it.product_id);
  const retired = catalog.find((it) => it.sellable === false);
  if (retired) {
    throw new AppError(ERROR_CODES.BIZ_INVALID_STATE,
      `${retired.product_name} has been deactivated since this sale was started. Remove it to continue.`,
      { status: 409 });
  }
  const { rows: [inv] } = await client.query(`SELECT invoice_discount FROM invoices WHERE id = $1`, [invoiceId]);
  await assertLinesWithinRestrictions(client, items, money(inv?.invoice_discount || 0));
}

// Spreads the invoice discount across lines by their totals and checks each
// restricted product's net price (custom lines have no product and are skipped).
async function assertLinesWithinRestrictions(client, items, invDisc) {
  const catalog = items.filter((it) => it.product_id);
  const restrictions = await pricingRestrictionService.getRestrictionsMap(
    client, catalog.map((it) => it.product_id),
  );
  if (!restrictions.size) return;
  const base = money(items.reduce((s, it) => s + Number(it.line_total || 0), 0));
  for (const it of catalog) {
    const restriction = restrictions.get(it.product_id);
    const qty = Number(it.quantity);
    if (!restriction || !(qty > 0)) continue;
    const lineTotal = Number(it.line_total || 0);
    const share = base > 0 ? (invDisc * lineTotal) / base : 0;
    pricingRestrictionService.assertPriceAllowed({
      restriction,
      catalogPrice: it.selling_price,
      netUnitPrice: (lineTotal - share) / qty,
      productName: it.product_name,
    });
  }
}

async function assertInvoiceDiscountAllowed(client, invoiceId) {
  const { rows: invRows } = await client.query(
    `SELECT invoice_discount FROM invoices WHERE id = $1`,
    [invoiceId],
  );
  const invDisc = money(invRows[0]?.invoice_discount || 0);
  if (invDisc <= 0) return;

  const { rows: items } = await client.query(
    `SELECT it.product_id, it.product_name, it.quantity, it.line_total, v.selling_price
       FROM invoice_items it
       LEFT JOIN product_variants v ON v.id = it.variant_id
      WHERE it.invoice_id = $1`,
    [invoiceId],
  );
  const base = money(items.reduce((s, it) => s + Number(it.line_total || 0), 0));
  // Sales audit SI-04: computeTotals would clamp the taxable amount at zero
  // and still store the oversized discount, so refuse it here instead.
  if (invDisc > base + 0.001) {
    throw new AppError(ERROR_CODES.VALIDATION_FAILED,
      `The invoice discount can't be more than the items' total (AED ${base.toFixed(2)}).`,
      { status: 400, details: { maxInvoiceDiscount: base } });
  }

  await assertLinesWithinRestrictions(client, items, invDisc);
}

// Recompute and persist invoice totals on the row itself. Used after items
// or payments change. Returns the totals object.
async function recalculateAndPersistTotals(
  client,
  invoiceId,
  { invoiceDiscount = null } = {},
) {
  const { rows: invRows } = await client.query(
    `SELECT invoice_discount, tax_rate FROM invoices WHERE id = $1`,
    [invoiceId],
  );
  if (!invRows.length) {
    throw new AppError(ERROR_CODES.RESOURCE_NOT_FOUND, 'Invoice not found.', {
      status: 404,
    });
  }
  const items = await loadItemsForInvoice(client, invoiceId);
  const payments = await loadPaymentsForInvoice(client, invoiceId);
  // Preserve the rate fixed on this invoice at creation — never re-derive
  // from current app_settings here, or an old invoice's tax/total would
  // silently drift every time this runs (item edits, payments, edit-request
  // approvals) after the shop's VAT rate later changes. resolveInvoiceTaxRate
  // is only for stamping a brand-new invoice; this is just a defensive
  // fallback for the (should-never-happen) case of a null persisted rate.
  const taxRate = invRows[0].tax_rate != null
    ? Number(invRows[0].tax_rate)
    : await resolveInvoiceTaxRate(client);

  const totals = computeTotals({
    items,
    payments,
    invoiceDiscount:
      invoiceDiscount != null ? invoiceDiscount : invRows[0].invoice_discount,
    taxRate,
  });

  if (totals.amountPaid > totals.total) {
    throw new AppError(ERROR_CODES.BIZ_PAYMENT_EXCEEDS_BALANCE,
      'Recorded payments exceed the invoice total.', { status: 409 });
  }

  await client.query(
    `UPDATE invoices
        SET subtotal = $1,
            discount_amount = $2,
            invoice_discount = $3,
            taxable_amount = $4,
            tax_rate = $5,
            tax_amount = $6,
            total = $7,
            amount_paid = $8,
            balance_due = $9,
            payment_status = $10,
            updated_at = NOW()
      WHERE id = $11`,
    [
      totals.subtotal,
      totals.discountAmount,
      totals.invoiceDiscount,
      totals.taxableAmount,
      totals.taxRate,
      totals.taxAmount,
      totals.total,
      totals.amountPaid,
      totals.balanceDue,
      totals.paymentStatus,
      invoiceId,
    ],
  );
  return totals;
}

// Verify each invoice item still has enough on-hand stock to be sold. Returns
// a list of shortfalls so the caller can build a useful error response.
// Negative stock is not supported (invoice audit F24): the stock service
// refuses any movement below zero, so the confirmation precheck must agree
// with it whatever the old setting says.
async function posAllowsNegativeStock(_client) {
  return false;
}

async function findMissingSerialNumbers(client, invoiceId) {
  const { rows } = await client.query(
    `SELECT ii.id, ii.product_name, ii.serial_number, ii.variant_id,
            COALESCE(c.requires_serial, false) AS requires_serial
       FROM invoice_items ii
       JOIN products p ON p.id = ii.product_id
       LEFT JOIN product_categories c ON c.id = p.category_id
      WHERE ii.invoice_id = $1
        AND ii.is_custom = false
        AND ii.variant_id IS NOT NULL`,
    [invoiceId],
  );
  return rows.filter(
    (r) => r.requires_serial && (!r.serial_number || !String(r.serial_number).trim()),
  );
}

async function findStockShortfalls(client, items, { allowNegative = false } = {}) {
  if (allowNegative || !items.length) return [];
  const rows = await lockVariants(client, items.map((i) => i.variant_id));
  const stockMap = new Map(rows.map((r) => [r.id, Number(r.stock_qty)]));
  const shortfalls = [];
  for (const it of items) {
    const have = stockMap.get(it.variant_id);
    if (have == null) {
      shortfalls.push({
        variantId: it.variant_id,
        productName: it.product_name,
        sku: it.sku,
        available: 0,
        requested: Number(it.quantity),
      });
      continue;
    }
    if (have + 0.0001 < Number(it.quantity)) {
      shortfalls.push({
        variantId: it.variant_id,
        productName: it.product_name,
        sku: it.sku,
        available: have,
        requested: Number(it.quantity),
      });
    }
  }
  return shortfalls;
}

// Confirm a draft invoice — the heart of the POS flow. Atomically:
//   1. validates stock for every line
//   2. applies stock movements (sale)
//   3. validates payments (credit needs customer + within limit)
//   4. updates customer credit_balance when credit is used
//   5. recomputes totals server-side
//   6. transitions status → confirmed
//   7. writes invoice_history + activity_log
//
// Returns { invoice, items, payments, totals } so the caller can emit
// sockets with the right payload and persist the response.
// closedDrawerReason: a manager's reason for taking cash while the drawer is
// closed (sales audit SI-06). Without it, a cash sale needs an open drawer;
// the caller checks the cash.override_closed_drawer permission.
// A sale refused for short stock is a lost sale: record it (after the
// refused transaction has rolled back), then refuse as before.
async function confirmInvoice(args) {
  try {
    return await confirmInvoiceChecked(args);
  } catch (err) {
    if (err && err.code === ERROR_CODES.BIZ_INSUFFICIENT_STOCK && err.details?.shortfalls) {
      await require('./lostSalesService').recordRefusedSale({
        invoiceId: args.invoiceId, shortfalls: err.details.shortfalls, userId: args.employeeId,
      });
    }
    throw err;
  }
}

async function confirmInvoiceChecked({ invoiceId, employeeId, io = null, closedDrawerReason = null }) {
  const result = await withTransaction(async (client) => {
    const { rows: invRows } = await client.query(
      `SELECT * FROM invoices WHERE id = $1 FOR UPDATE`,
      [invoiceId],
    );
    if (!invRows.length) {
      throw new AppError(ERROR_CODES.RESOURCE_NOT_FOUND, 'Invoice not found.', {
        status: 404,
      });
    }
    const invoice = invRows[0];
    if (invoice.status !== 'draft') {
      throw new AppError(
        ERROR_CODES.BIZ_INVALID_STATE,
        `Only draft invoices can be confirmed (current: ${invoice.status}).`,
      );
    }
    await assertDraftOwner(client, invoice, employeeId);

    const items = await loadItemsForInvoice(client, invoiceId);
    if (!items.length) {
      throw new AppError(ERROR_CODES.BIZ_INVOICE_EMPTY);
    }
    await assertDraftStillSellable(client, invoiceId);
    const totals = await recalculateAndPersistTotals(client, invoiceId);
    if (totals.balanceDue > 0) {
      throw new AppError(ERROR_CODES.BIZ_INVALID_STATE,
        'Allocate the full invoice total to cash, bank, or customer credit before confirming.');
    }

    // Custom (third-party) lines have no variant_id and never touch stock —
    // running them through the catalog stock check/movement below would
    // either false-positive as "out of stock" (no variant row to match) or
    // throw a RESOURCE_NOT_FOUND trying to lock a null variant id.
    const catalogItems = items.filter((it) => !it.is_custom);

    const missingSerials = await findMissingSerialNumbers(client, invoiceId);
    if (missingSerials.length) {
      throw new AppError(
        ERROR_CODES.VALIDATION_FAILED,
        `Serial number required for ${missingSerials.length} item(s).`,
        { details: { items: missingSerials.map((r) => r.product_name) } },
      );
    }

    const allowNegative = await posAllowsNegativeStock(client);
    const shortfalls = await findStockShortfalls(client, catalogItems, { allowNegative });
    if (shortfalls.length) {
      throw new AppError(
        ERROR_CODES.BIZ_INSUFFICIENT_STOCK,
        `Not enough stock for ${shortfalls.length} item(s).`,
        { details: { shortfalls } },
      );
    }

    // Apply stock movements. We deliberately pass io: null so the emit fires
    // after we commit the outer transaction.
    const stockEmits = [];
    for (const it of catalogItems) {
      const { variant, valueChange, reorderResult } = await applyStockMovement({
        client,
        variantId: it.variant_id,
        productId: it.product_id,
        type: 'sale',
        quantity: it.quantity,
        referenceType: 'invoice',
        referenceId: invoiceId,
        employeeId,
        unitLabel: it.unit_label,
        invoiceItemId: it.id,
        batchAllocations: it.batch_selection || null,
        skipReorderCheck: false,
        io: null,
      });
      // The line's COGS is what the sale took off the books at the weighted
      // average, as it stands now under the variant lock (not at draft save).
      const set = await lineCogs.setLineCogs(client, it.id, -valueChange, it.quantity);
      it.cogs_value = set.cogsValue;
      it.cost_price_at_time = set.unitCost;
      stockEmits.push({
        event: 'stock_updated',
        payload: {
          productId: variant.productId,
          variantId: variant.id,
          newQty: variant.stockQty,
          quarantineQty: variant.quarantineQty,
          movementType: 'sale',
          delta: variant.delta,
          changedBy: employeeId,
          timestamp: new Date().toISOString(),
          referenceType: 'invoice',
          referenceId: invoiceId,
        },
      });
      // A sale is the most common reason stock crosses its reorder point.
      // The alert row is written in this transaction; the live event and
      // the low-stock notification go out after commit (engineering audit
      // F-TX-03: they were dropped for sales).
      if (reorderResult?.created) {
        stockEmits.push({ event: 'reorder_alert_created', payload: reorderResult.payload });
      }
    }

    // Resolve payments. Credit requires a customer and respect of credit_limit.
    const payments = await loadPaymentsForInvoice(client, invoiceId);
    let creditUsed = 0;
    for (const pm of payments) {
      if (pm.method === 'credit') {
        if (!invoice.customer_id) {
          throw new AppError(ERROR_CODES.BIZ_GUEST_NO_CREDIT);
        }
        creditUsed += money(pm.amount);
      }
    }
    if (creditUsed > 0) {
      await assertWithinCreditLimit(client, invoice.customer_id, creditUsed);
      await client.query(
        `UPDATE customers
            SET credit_balance = credit_balance + $1,
                updated_at = NOW()
          WHERE id = $2`,
        [creditUsed, invoice.customer_id],
      );
    }

    // Treasury bookkeeping: every cash/bank payment recorded against this
    // draft now flows into the matching ledger. Credit payments are handled
    // separately above (they don't touch cash/bank).
    const treasuryPostings = [];
    for (const pm of payments) {
      const amt = money(pm.amount);
      if (amt <= 0) continue;
      if (pm.method === 'cash') {
        const posted = await cashService.recordCashIn({
          client,
          transactionType: 'sale',
          amount: amt,
          referenceType: 'invoice',
          referenceId: invoiceId,
          employeeId,
          notes: `Sale ${invoice.invoice_number}`,
          // A closed drawer is no longer opened silently for a sale.
          allowAutoOpen: Boolean(closedDrawerReason),
          autoOpenNote: closedDrawerReason
            ? `Opened for cash sale ${invoice.invoice_number} with the drawer closed: ${closedDrawerReason}`
            : undefined,
        });
        if (closedDrawerReason && posted.autoOpened) {
          await logActivity({
            client,
            entityType: 'cash_drawer',
            entityId: posted.drawerId || null,
            action: 'cash.closed_drawer_override',
            performedBy: employeeId,
            notes: `Sale ${invoice.invoice_number}: ${closedDrawerReason}`,
          });
        }
        treasuryPostings.push({ method: 'cash', ...posted });
      } else if (pm.method === 'bank') {
        const posted = await bankService.recordBankIn({
          client,
          bankAccountId: pm.bank_account_id || null,
          transactionType: 'sale',
          amount: amt,
          referenceType: 'invoice',
          referenceId: invoiceId,
          employeeId,
          description: `Sale ${invoice.invoice_number}`,
        });
        treasuryPostings.push({ method: 'bank', ...posted });
      }
    }

    // Compute COGS (cost × qty), split by where the cost is actually owed:
    // catalog items reduce Inventory (goods physically came from stock);
    // custom/third-party items were never held in stock, so their cost is
    // owed to whoever supplied them instead — see postSaleEntry's
    // thirdPartyCostAmount handling.
    let cogsAmount = 0;
    let thirdPartyCostAmount = 0;
    for (const it of items) {
      const cost = Number(it.cost_price_at_time) || 0;
      if (it.is_custom) thirdPartyCostAmount += cost * Number(it.quantity);
      else cogsAmount += lineCogs.lineTotal(it);
    }
    cogsAmount = money(cogsAmount);
    thirdPartyCostAmount = money(thirdPartyCostAmount);

    // Auto-post the sale journal entry inside the same transaction so a
    // closed period or unbalanced ledger fails the entire confirm.
    // Use taxableAmount (subtotal minus discounts) as the revenue line so the
    // sum of (revenue + tax) equals what the customer actually paid.
    await journalService.postSaleEntry(client, {
      invoiceId,
      invoiceNumber: invoice.invoice_number,
      date: todayStoreDate(),
      subtotal: totals.taxableAmount,
      taxAmount: totals.taxAmount,
      payments: payments.map((p) => ({
        method: p.method,
        amount: p.amount,
        bankAccountId: p.bank_account_id || null,
      })),
      cogsAmount,
      thirdPartyCostAmount,
      userId: employeeId,
    });

    // Card processing fees on the card-paid part, posted on their own so a
    // later reversal of the sale entries leaves them in place.
    await paymentFeeService.recordSaleFees(client, {
      invoice, payments, userId: employeeId, date: todayStoreDate(),
    });

    await client.query(
      `UPDATE invoices
          SET status = 'confirmed',
              confirmed_by = $1,
              confirmed_at = NOW(),
              updated_at = NOW()
        WHERE id = $2`,
      [employeeId, invoiceId],
    );
    await snapshotInvoiceCustomer(client, invoiceId);

    await client.query(
      `INSERT INTO invoice_history (invoice_id, action, performed_by, new_snapshot, notes)
       VALUES ($1, 'confirmed', $2, $3::jsonb, $4)`,
      [
        invoiceId,
        employeeId,
        JSON.stringify({ totals, itemCount: items.length }),
        `Confirmed by employee.`,
      ],
    );

    const { rows: finalRows } = await client.query(
      `SELECT * FROM invoices WHERE id = $1`,
      [invoiceId],
    );

    // Warranties for products with a default warranty are part of the sale:
    // they commit with it, so a confirmed sale never lacks its warranties.
    const warranties = await createWarrantiesFromInvoice(invoiceId, {
      actorId: employeeId,
      client,
    });

    await logActivity({
      client,
      entityType: 'invoice',
      entityId: invoiceId,
      action: 'invoice.confirmed',
      performedBy: employeeId,
      newValue: { total: totals.total },
      notes: `Invoice ${finalRows[0].invoice_number} confirmed`,
    });

    return {
      invoice: finalRows[0],
      items,
      payments,
      totals,
      creditUsed,
      stockEmits,
      treasuryPostings,
      warranties,
    };
  }, { retryOnDeadlock: true });

  // Deferred socket emits. Stock first, then invoice_confirmed, then credit
  // delta if any.
  if (io) {
    emitDeferred(io, result.stockEmits);
    const payload = {
      invoiceId,
      invoiceNumber: result.invoice.invoice_number,
      total: result.totals.total,
      customerId: result.invoice.customer_id,
      createdBy: result.invoice.created_by,
      confirmedBy: employeeId,
      pcIdentifier: result.invoice.pc_identifier,
      at: new Date().toISOString(),
    };
    emitEvent(io, 'invoice_confirmed', payload);
    emitCustomerChanged(io, result.invoice.customer_id, 'invoice_confirmed');
    // Broadcast to all clients so the cashier's own success screen knows the
    // PDF will be ready shortly.
    emitEvent(io, 'invoice_pdf_pending', { invoiceId });

    if (result.creditUsed > 0 && result.invoice.customer_id) {
      const { rows: cRows } = await query(
        `SELECT credit_balance, name FROM customers WHERE id = $1`,
        [result.invoice.customer_id],
      );
      if (cRows.length) {
        const creditPayload = {
          customerId: result.invoice.customer_id,
          customerName: cRows[0].name,
          newBalance: Number(cRows[0].credit_balance),
          deltaAmount: result.creditUsed,
          method: 'invoice_credit',
          changedBy: employeeId,
          at: new Date().toISOString(),
        };
        emitEvent(io, 'customer_balance_updated', creditPayload);
      }
    }

    // Treasury balance deltas — emitted to Manager + Admin so the dashboards
    // can refresh without polling.
    for (const tp of result.treasuryPostings || []) {
      const at = new Date().toISOString();
      if (tp.method === 'cash') {
        const p = {
          newBalance: tp.balanceAfter,
          delta: tp.delta,
          transactionType: 'sale',
          changedBy: employeeId,
          at,
        };
        emitEvent(io, 'cash_balance_updated', p);
      } else if (tp.method === 'bank') {
        const p = {
          bankAccountId: tp.accountId,
          bankName: tp.bankName,
          newBalance: tp.balanceAfter,
          delta: tp.delta,
          transactionType: 'sale',
          changedBy: employeeId,
          at,
        };
        emitEvent(io, 'bank_balance_updated', p);
      }
    }
  }

  if (io && result.warranties.length) {
    emitEvent(io, 'warranty_created_batch', {
      invoiceId,
      invoiceNumber: result.invoice.invoice_number,
      count: result.warranties.length,
      at: new Date().toISOString(),
    });
  }

  // Kick off a background PDF generation. Non-blocking — caller doesn't wait.
  const pdf = safeLoadPdfService();
  if (pdf) {
    setImmediate(() => {
      pdf
        .generateInvoicePDFSafe(invoiceId)
        .then((res) => {
          if (res && io) {
            emitEvent(io, 'invoice_pdf_ready', {
              invoiceId,
              pdfPath: res.path,
              at: new Date().toISOString(),
            });
            // If the store has auto-print receipts enabled, notify clients so
            // the cashier's terminal can fire the receipt print silently.
            const settings = getStoreSettings();
            if (settings.print?.autoPrintReceiptOnConfirm) {
              emitEvent(io, 'print_receipt_requested', {
                invoiceId,
                invoiceNumber: result.invoice.invoice_number,
                pcIdentifier: result.invoice.pc_identifier,
                at: new Date().toISOString(),
              });
            }
          }
        })
        .catch((err) =>
          console.warn(
            '[invoiceService] background invoice PDF failed:',
            err.message,
          ),
        );
    });
  }

  return result;
}

// Cancel a confirmed (or draft) invoice. Reverses stock movements via
// applyStockMovement('return_in') and reverses any credit charged to the
// customer. Draft invoices have no side-effects to reverse.
// Undo a sale inside the caller's transaction: stock back, money back out of
// the drawer/bank, credit and ledger reversed, warranties voided, invoice
// marked cancelled. Used by Cancel and by Delete (which then removes it).
async function cancelInvoiceInTx(client, { invoiceId, employeeId, reason = null }) {
  {
    const { rows: invRows } = await client.query(
      `SELECT * FROM invoices WHERE id = $1 FOR UPDATE`,
      [invoiceId],
    );
    if (!invRows.length) {
      throw new AppError(ERROR_CODES.RESOURCE_NOT_FOUND, undefined, {
        status: 404,
      });
    }
    const invoice = invRows[0];
    if (invoice.status === 'cancelled') {
      throw new AppError(
        ERROR_CODES.BIZ_INVALID_STATE,
        'Invoice already cancelled.',
        { status: 409 },
      );
    }
    if (invoice.has_return) {
      throw new AppError(
        ERROR_CODES.BIZ_INVOICE_LOCKED,
        'Cannot cancel an invoice with a recorded return.',
        { status: 409 },
      );
    }
    if (!['draft', 'confirmed'].includes(invoice.status)) {
      throw new AppError(ERROR_CODES.BIZ_INVOICE_LOCKED, 'This invoice cannot be cancelled.', { status: 409 });
    }
    // Sales audit SI-07: undoing a confirmed sale reverses stock, cash and the
    // ledger, so it needs a written reason. Abandoning a draft doesn't.
    const trimmedReason = (reason || '').trim();
    if (invoice.status === 'confirmed' && (trimmedReason.length < 5 || trimmedReason.length > 500)) {
      throw new AppError(ERROR_CODES.VALIDATION_FAILED,
        'Give a reason for cancelling this invoice (5 to 500 characters).', { status: 400 });
    }
    await assertNoCommittedReturns(client, invoiceId);
    await assertNotTiedToReplacement(client, invoiceId);

    const stockEmits = [];
    const treasuryPostings = [];
    if (invoice.status === 'confirmed') {
      const items = await loadItemsForInvoice(client, invoiceId);
      // Custom/third-party lines never left stock at confirm (see
      // confirmInvoice's catalogItems), so there is nothing to put back.
      const catalogItems = items.filter((it) => !it.is_custom);
      await lockVariants(client, catalogItems.map((it) => it.variant_id));
      for (const it of catalogItems) {
        const { variant } = await applyStockMovement({
          client,
          variantId: it.variant_id,
          productId: it.product_id,
          type: 'return_in',
          quantity: it.quantity,
          referenceType: 'invoice_cancel',
          restoreFromItemId: it.id,
          // Back at the value the sale removed, which the COGS reversal undoes.
          valueOverride: await lineCogs.takeReturnedCogs(client, it.id, it.quantity, { final: true }),
          referenceId: invoiceId,
          employeeId,
          io: null,
          skipReorderCheck: true,
        });
        stockEmits.push({
          event: 'stock_updated',
          payload: {
            productId: variant.productId,
            variantId: variant.id,
            newQty: variant.stockQty,
            quarantineQty: variant.quarantineQty,
            movementType: 'return_in',
            delta: variant.delta,
            changedBy: employeeId,
            timestamp: new Date().toISOString(),
            referenceType: 'invoice_cancel',
            referenceId: invoiceId,
          },
        });
      }

      // Reverse credit charged to customer.
      if (invoice.customer_id) {
        const { rows: paymentRows } = await client.query(
          `SELECT COALESCE(SUM(amount), 0)::numeric AS credit_used
             FROM invoice_payments
            WHERE invoice_id = $1 AND method = 'credit'`,
          [invoiceId],
        );
        const credit = money(paymentRows[0].credit_used);
        if (credit > 0) {
          const { rows: customers } = await client.query(
            `SELECT credit_balance FROM customers WHERE id = $1 FOR UPDATE`, [invoice.customer_id],
          );
          if (!customers.length || money(customers[0].credit_balance) < credit) {
            throw new AppError(ERROR_CODES.BIZ_INVALID_STATE,
              'Credit has already been collected. Use the return/refund workflow to settle this invoice.');
          }
          await client.query(
            `UPDATE customers
                SET credit_balance = credit_balance - $1,
                    updated_at = NOW()
              WHERE id = $2`,
            [credit, invoice.customer_id],
          );
        }
      }

      // Reverse the actual postings, including the bank account selected at
      // confirmation time. The store's default account may have changed since.
      const { rows: cashPostings } = await client.query(
        `SELECT amount FROM cash_drawer_transactions
          WHERE reference_type = 'invoice' AND reference_id = $1 AND direction = 'in'
          ORDER BY timestamp, id`, [invoiceId],
      );
      const { rows: bankPostings } = await client.query(
        `SELECT amount, bank_account_id FROM bank_transactions
          WHERE reference_type = 'invoice' AND reference_id = $1 AND direction = 'in'
          ORDER BY bank_account_id, timestamp, id`, [invoiceId],
      );
      for (const posting of cashPostings) {
        const posted = await cashService.recordCashOut({
          client, transactionType: 'refund', amount: posting.amount,
          referenceType: 'invoice_cancel', referenceId: invoiceId, employeeId,
          notes: `Cancellation of ${invoice.invoice_number}`,
        });
        treasuryPostings.push({ method: 'cash', ...posted });
      }
      for (const posting of bankPostings) {
        const posted = await bankService.recordBankOut({
          client, bankAccountId: posting.bank_account_id,
          transactionType: 'refund', amount: posting.amount,
          referenceType: 'invoice_cancel', referenceId: invoiceId, employeeId,
          description: `Cancellation of ${invoice.invoice_number}`, allowOverdraft: true,
          allowInactiveAccount: true,
        });
        treasuryPostings.push({ method: 'bank', ...posted });
      }
    }

    // Reverse the sale's journal entries if it was confirmed. Drafts have no
    // ledger footprint so they don't need any journal action.
    if (invoice.status === 'confirmed') {
      await journalService.reverseSaleEntries(client, invoiceId, {
        invoiceNumber: invoice.invoice_number,
        date: todayStoreDate(),
        userId: employeeId,
      });
    }

    // All card money goes back to the customer. The store's fee on it follows
    // each provider's refund policy (kept by default).
    if (invoice.status === 'confirmed') {
      await paymentFeeService.recordRefundFees(client, {
        invoiceId, sourceType: 'invoice_cancel', sourceId: invoiceId,
        userId: employeeId, date: todayStoreDate(), label: `cancelled ${invoice.invoice_number}`,
      });
    }

    await client.query(
      `UPDATE invoices
          SET status = 'cancelled',
              cancelled_by = $1,
              cancelled_at = NOW(),
              cancel_reason = $2,
              updated_at = NOW()
        WHERE id = $3`,
      [employeeId, reason, invoiceId],
    );

    await client.query(
      `INSERT INTO invoice_history (invoice_id, action, performed_by, notes)
       VALUES ($1, 'cancelled', $2, $3)`,
      [invoiceId, employeeId, reason || 'Cancelled.'],
    );

    // The sale's warranties are voided with the cancellation, not after it.
    const voidedWarranties = await voidWarrantiesForInvoice(invoiceId, {
      actorId: employeeId,
      reason: reason || 'Invoice cancelled',
      client,
    });

    await logActivity({
      client,
      entityType: 'invoice',
      entityId: invoiceId,
      action: 'invoice.cancelled',
      performedBy: employeeId,
      notes: reason || null,
    });

    return { invoice, stockEmits, treasuryPostings, voidedWarranties };
  }
}

// Live updates for a reversed sale: stock, drawer and bank balances.
function emitReversalEvents(io, result, employeeId) {
  if (!io) return;
  for (const e of result.stockEmits) emitEvent(io, e.event, e.payload);
  for (const posting of result.treasuryPostings) {
    const event = posting.method === 'cash' ? 'cash_balance_updated' : 'bank_balance_updated';
    emitEvent(io, event, {
      bankAccountId: posting.accountId, bankName: posting.bankName,
      newBalance: posting.balanceAfter, delta: posting.delta,
      transactionType: 'refund', changedBy: employeeId, at: new Date().toISOString(),
    });
  }
  emitCustomerChanged(io, result.invoice.customer_id, 'invoice_cancelled');
}

async function cancelInvoice({ invoiceId, employeeId, reason = null, io = null }) {
  const result = await withTransaction(
    (client) => cancelInvoiceInTx(client, { invoiceId, employeeId, reason }),
    { retryOnDeadlock: true },
  );

  if (io) {
    for (const e of result.stockEmits) emitEvent(io, e.event, e.payload);
    for (const posting of result.treasuryPostings) {
      const event = posting.method === 'cash' ? 'cash_balance_updated' : 'bank_balance_updated';
      const payload = {
        bankAccountId: posting.accountId, bankName: posting.bankName,
        newBalance: posting.balanceAfter, delta: posting.delta,
        transactionType: 'refund', changedBy: employeeId, at: new Date().toISOString(),
      };
      emitEvent(io, event, payload);
    }
    const payload = {
      invoiceId,
      invoiceNumber: result.invoice.invoice_number,
      cancelledBy: employeeId,
      at: new Date().toISOString(),
    };
    emitEvent(io, 'invoice_cancelled', payload);
    emitCustomerChanged(io, result.invoice.customer_id, 'invoice_cancelled');
  }

  try {
    await notificationService.notifyManagersAndAdmins({
      type: 'invoice.cancelled',
      category: 'invoice',
      severity: 'warning',
      title: `Invoice cancelled: ${result.invoice.invoice_number}`,
      message: `${reason ? `Reason: ${reason}` : 'No reason provided.'}`,
      referenceType: 'invoice',
      referenceId: invoiceId,
      actionUrl: `/invoices/${invoiceId}`,
      createdBy: employeeId,
      skipForUserId: employeeId,
    });
  } catch (_e) { /* best-effort */ }

  if (io && result.voidedWarranties.length) {
    emitEvent(io, 'warranty_voided_batch', {
      invoiceId,
      count: result.voidedWarranties.length,
      at: new Date().toISOString(),
    });
  }

  // Regenerate PDF so the CANCELLED watermark appears. Best-effort, async.
  const pdf = safeLoadPdfService();
  if (pdf) {
    setImmediate(async () => {
      await pdf.invalidateInvoicePDF(invoiceId);
      await pdf.generateInvoicePDFSafe(invoiceId, { force: true });
    });
  }

  return result;
}

// -- delete ----------------------------------------------------------------

const MAX_DELETE = 100;

// Remove invoices for good (Admin/Manager, invoice.delete). A confirmed sale is
// first reversed exactly as Cancel does, so stock, drawer, bank, credit and
// the ledger still add up after the invoice row is gone; the reversal records
// stay. A draft or an already-cancelled invoice is just removed. Several
// invoices go in one transaction: all are deleted or none.
//
// What the invoice was (header, lines, payments) and why it was deleted is
// written to activity_log, since invoice_history is deleted with it.
async function deleteInvoices({ invoiceIds, employeeId, reason, io = null }) {
  const ids = [...new Set(invoiceIds || [])];
  if (!ids.length) {
    throw new AppError(ERROR_CODES.VALIDATION_FAILED, 'Choose at least one invoice to delete.', { status: 400 });
  }
  if (ids.length > MAX_DELETE) {
    throw new AppError(ERROR_CODES.VALIDATION_FAILED,
      `Delete up to ${MAX_DELETE} invoices at a time (${ids.length} selected).`, { status: 400 });
  }
  const trimmedReason = (reason || '').trim();
  if (trimmedReason.length < 5 || trimmedReason.length > 500) {
    throw new AppError(ERROR_CODES.VALIDATION_FAILED,
      'Give a reason for deleting (5 to 500 characters).', { status: 400 });
  }

  const result = await withTransaction(async (client) => {
    // Lock in a fixed order so two bulk deletes can't deadlock each other.
    const { rows: invoices } = await client.query(
      `SELECT * FROM invoices WHERE id = ANY($1::uuid[]) ORDER BY id FOR UPDATE`,
      [ids],
    );
    if (invoices.length !== ids.length) {
      throw new AppError(ERROR_CODES.RESOURCE_NOT_FOUND,
        'Some of these invoices no longer exist. Refresh and try again.', { status: 404 });
    }

    const reversals = [];
    const deleted = [];
    for (const invoice of invoices) {
      const label = invoice.invoice_number;
      try {
        if (invoice.has_return) {
          throw new AppError(ERROR_CODES.BIZ_INVOICE_LOCKED,
            'It has a recorded return.', { status: 409 });
        }
        await assertNoCommittedReturns(client, invoice.id);
        await assertNotTiedToReplacement(client, invoice.id);
      } catch (err) {
        if (err instanceof AppError) {
          err.message = `Cannot delete ${label}: ${err.message}`;
        }
        throw err;
      }

      if (invoice.status === 'confirmed') {
        try {
          reversals.push(await cancelInvoiceInTx(client, {
            invoiceId: invoice.id,
            employeeId,
            reason: `Deleted: ${trimmedReason}`,
          }));
        } catch (err) {
          if (err instanceof AppError) err.message = `Cannot delete ${label}: ${err.message}`;
          throw err;
        }
      }

      const { rows: items } = await client.query(
        `SELECT * FROM invoice_items WHERE invoice_id = $1 ORDER BY position, id`, [invoice.id],
      );
      const { rows: payments } = await client.query(
        `SELECT * FROM invoice_payments WHERE invoice_id = $1 ORDER BY timestamp, id`, [invoice.id],
      );
      await logActivity({
        client,
        entityType: 'invoice',
        entityId: invoice.id,
        action: 'invoice.deleted',
        performedBy: employeeId,
        oldValue: { invoice, items, payments, statusWhenDeleted: invoice.status },
        notes: `${label}: ${trimmedReason}`,
      });

      await client.query(`DELETE FROM invoices WHERE id = $1`, [invoice.id]);
      deleted.push({
        id: invoice.id,
        invoiceNumber: label,
        status: invoice.status,
        customerId: invoice.customer_id,
        total: Number(invoice.total || 0),
      });
    }
    return { deleted, reversals };
  }, { retryOnDeadlock: true });

  for (const r of result.reversals) emitReversalEvents(io, r, employeeId);
  if (io) {
    emitEvent(io, 'invoice_deleted', {
      invoiceIds: result.deleted.map((d) => d.id),
      invoiceNumbers: result.deleted.map((d) => d.invoiceNumber),
      deletedBy: employeeId,
      at: new Date().toISOString(),
    });
    for (const d of result.deleted) {
      if (d.customerId) emitCustomerChanged(io, d.customerId, 'invoice_deleted');
    }
  }

  // Cached PDFs of deleted invoices are no longer reachable; drop them.
  setImmediate(() => {
    try {
      const dir = require('../utils/paths').ensurePdfDir('invoices');
      for (const d of result.deleted) {
        require('fs').rm(require('path').join(dir, `${d.id}.pdf`), { force: true }, () => {});
      }
    } catch (_e) { /* best-effort */ }
  });

  try {
    const numbers = result.deleted.map((d) => d.invoiceNumber);
    await notificationService.notifyManagersAndAdmins({
      type: 'invoice.deleted',
      category: 'invoice',
      severity: 'warning',
      title: numbers.length === 1
        ? `Invoice deleted: ${numbers[0]}`
        : `${numbers.length} invoices deleted`,
      message: `${numbers.length > 1 ? `${numbers.slice(0, 10).join(', ')}${numbers.length > 10 ? '…' : ''}. ` : ''}Reason: ${trimmedReason}`,
      referenceType: 'invoice',
      referenceId: result.deleted[0].id,
      actionUrl: '/invoices',
      createdBy: employeeId,
      skipForUserId: employeeId,
    });
  } catch (_e) { /* best-effort */ }

  return result.deleted;
}

// Apply an approved edit request. The simplest supported shapes:
//   { items: [{ variant_id, quantity, unit_price, discount_amount? }] }
//   { invoiceDiscount: <number> }
//   { notes: <string> }
//
// For confirmed invoices, item changes trigger stock deltas: increase qty →
// extra sale movement (with stock check), decrease qty → return_in movement.
// Settled totals cannot change without an explicit collection/refund workflow.
// Equal-total corrections repost the sale and COGS; treasury stays unchanged.
// Cancelling refunds the sale and puts its stock back. If a warranty on it was
// claimed, the customer already has a replacement unit, so a refund would pay
// them twice. A replacement invoice itself can only be undone through the
// claim or return that created it, which cancelling here would leave completed.
async function assertNotTiedToReplacement(client, invoiceId) {
  const { rows } = await client.query(
    `SELECT
       EXISTS (SELECT 1 FROM warranty_claims WHERE replacement_invoice_id = $1)
         OR EXISTS (SELECT 1 FROM return_orders WHERE replacement_invoice_id = $1) AS is_replacement,
       EXISTS (SELECT 1 FROM warranties WHERE invoice_id = $1 AND status = 'claimed') AS has_claim`,
    [invoiceId],
  );
  if (rows[0].is_replacement) {
    throw new AppError(ERROR_CODES.BIZ_INVOICE_LOCKED,
      'This invoice is a replacement from a return or warranty claim and cannot be cancelled.', { status: 409 });
  }
  if (rows[0].has_claim) {
    throw new AppError(ERROR_CODES.BIZ_INVOICE_LOCKED,
      'A warranty on this invoice has been claimed, so it cannot be cancelled.', { status: 409 });
  }
}

async function applyEditRequest({ requestId, managerId, invoiceId = null, approver = null, approverPermissions = [], io = null }) {
  const canOverridePrice =
    approverPermissions.includes('invoice.override_price') || approverPermissions.includes('*');
  const result = await withTransaction(async (client) => {
    // Each line change is recorded (invoice_line_changes) with who and which request.
    await setActor(client, managerId, { 'app.edit_request_id': requestId });
    const { rows: reqRows } = await client.query(
      `SELECT * FROM invoice_edit_requests WHERE id = $1 FOR UPDATE`,
      [requestId],
    );
    if (!reqRows.length) {
      throw new AppError(ERROR_CODES.RESOURCE_NOT_FOUND, undefined, {
        status: 404,
      });
    }
    const req = reqRows[0];
    if (invoiceId && req.invoice_id !== invoiceId) {
      throw new AppError(ERROR_CODES.RESOURCE_NOT_FOUND, undefined, { status: 404 });
    }
    if (req.status !== 'pending') {
      throw new AppError(
        ERROR_CODES.BIZ_EDIT_REQUEST_ALREADY_REVIEWED,
        undefined,
        { status: 409 },
      );
    }
    assertNotOwnRequest({ actor: approver || { id: managerId }, requestedBy: req.requested_by });

    const { rows: invRows } = await client.query(
      `SELECT * FROM invoices WHERE id = $1 FOR UPDATE`,
      [req.invoice_id],
    );
    if (!invRows.length) {
      throw new AppError(ERROR_CODES.RESOURCE_NOT_FOUND, undefined, {
        status: 404,
      });
    }
    const invoice = invRows[0];
    if (invoice.has_return || !['draft', 'confirmed'].includes(invoice.status)) {
      throw new AppError(
        ERROR_CODES.BIZ_INVOICE_LOCKED,
        'Invoice can no longer be edited.',
        { status: 409 },
      );
    }
    // A draft has no settled total protecting it yet — a price change here
    // takes effect at confirm with nothing else checking it, so (like the
    // direct-edit path) it needs invoice.override_price. A confirmed
    // invoice is already protected by the "total unchanged" guard below:
    // price and quantity can be reshuffled for a correction, but the
    // customer-facing total can't move, so no extra permission is needed
    // there — that's the documented equal-total correction workflow.
    const priceChangeAllowed = invoice.status !== 'draft' || canOverridePrice;

    const changes = req.changes || {};
    const addedVariants = new Set();
    const stockEmits = [];
    const financialChange = Array.isArray(changes.items) || changes.invoiceDiscount != null;
    if (financialChange) await assertNoCommittedReturns(client, req.invoice_id);

    // ---- Item changes; confirmed invoices also move stock ----------------
    if (Array.isArray(changes.items)) {
      const { rows: currentItems } = await client.query(
        `SELECT * FROM invoice_items WHERE invoice_id = $1`,
        [req.invoice_id],
      );
      const byVariant = new Map(currentItems.map((r) => [r.variant_id, r]));
      const requestedVariants = new Set();

      // Batch-fetch current catalog price + restriction for every variant
      // this edit request touches — the existing-item branch below updates
      // invoice_items directly (not through replaceItems), so it needs its
      // own fresh price/restriction lookup rather than trusting anything
      // already stored on the invoice row.
      const editVariantIds = [...new Set(changes.items.map((i) => i.variant_id).filter(Boolean))];
      const { rows: editVariantRows } = editVariantIds.length
        ? await client.query(
            `SELECT v.id, v.product_id, v.selling_price, p.sold_by, p.name AS product_name
               FROM product_variants v JOIN products p ON p.id = v.product_id
              WHERE v.id = ANY($1)`,
            [editVariantIds],
          )
        : { rows: [] };
      const editVariantPricing = new Map(editVariantRows.map((v) => [v.id, v]));
      const editRestrictionMap = await pricingRestrictionService.getRestrictionsMap(
        client,
        editVariantRows.map((v) => v.product_id),
      );
      if (invoice.status === 'confirmed') await lockVariants(client, editVariantIds);
      for (const requested of changes.items) {
        if (requestedVariants.has(requested.variant_id) ||
            currentItems.filter((it) => it.variant_id === requested.variant_id).length > 1) {
          throw new AppError(ERROR_CODES.VALIDATION_FAILED,
            'Edit requests must identify an unambiguous, unique variant.');
        }
        requestedVariants.add(requested.variant_id);
        const cur = byVariant.get(requested.variant_id);
        const newQty = money(requested.quantity);
        if (!Number.isFinite(Number(requested.quantity)) || newQty < 0) {
          throw new AppError(ERROR_CODES.VALIDATION_FAILED, 'Invalid item quantity.');
        }
        if (Number(requested.quantity) > 0) {
          const ev = editVariantPricing.get(requested.variant_id);
          assertSaleQuantity(requested.quantity, { soldBy: ev?.sold_by, name: ev?.product_name || 'item' });
        }
        const oldQty = cur ? Number(cur.quantity) : 0;
        const delta = money(newQty - oldQty);
        let addedMovementId = null;
        if (invoice.status === 'confirmed' && Math.abs(delta) > 0.0001) {
          if (delta > 0) {
            const { variant, movement: saleMovement } = await applyStockMovement({
              client,
              variantId: requested.variant_id,
              type: 'sale',
              quantity: delta,
              referenceType: 'invoice_edit',
              referenceId: req.invoice_id,
              invoiceItemId: cur ? cur.id : null,
              employeeId: managerId,
              io: null,
              skipReorderCheck: true,
            });
            if (cur) await lineCogs.addLineCogs(client, cur.id, -saleMovement.value_change);
            stockEmits.push({ event: 'stock_updated', payload: emitPayload(variant, 'sale', managerId, req.invoice_id) });
            if (!cur) addedMovementId = saleMovement.id;
          } else {
            const { variant } = await applyStockMovement({
              client,
              variantId: requested.variant_id,
              type: 'return_in',
              quantity: Math.abs(delta),
              referenceType: 'invoice_edit',
              referenceId: req.invoice_id,
              restoreFromItemId: cur ? cur.id : null,
              valueOverride: cur
                ? await lineCogs.takeShrunkCogs(client, cur.id, Math.abs(delta), { final: newQty <= 0 })
                : null,
              employeeId: managerId,
              io: null,
              skipReorderCheck: true,
            });
            stockEmits.push({ event: 'stock_updated', payload: emitPayload(variant, 'return_in', managerId, req.invoice_id) });
          }
        }
        if (!cur) {
          if (newQty > 0) {
            addedVariants.add(requested.variant_id);
            await replaceItems(client, req.invoice_id, [priceChangeAllowed ? requested : { ...requested, discount_amount: 0 }], {
              append: true, startPosition: currentItems.length + requestedVariants.size,
              // See priceChangeAllowed above: only trusted outright on a
              // confirmed invoice (total-preservation guard covers it);
              // on a draft it needs invoice.override_price like the
              // direct-edit path, and replaceItems falls back to the
              // product's current selling_price otherwise.
              allowPriceOverride: priceChangeAllowed,
            });
            if (addedMovementId) {
              const { rows: [added] } = await client.query(
                `SELECT ii.id, ii.quantity, m.value_change FROM invoice_items ii, stock_movements m
                  WHERE ii.invoice_id = $1 AND ii.variant_id = $2 AND m.id = $3
                  ORDER BY ii.created_at DESC LIMIT 1`,
                [req.invoice_id, requested.variant_id, addedMovementId],
              );
              if (added) await lineCogs.setLineCogs(client, added.id, -Number(added.value_change), added.quantity);
              await client.query(
                `UPDATE inventory_batch_allocations a
                    SET invoice_item_id = (SELECT id FROM invoice_items
                                            WHERE invoice_id = $2 AND variant_id = $3
                                            ORDER BY created_at DESC LIMIT 1)
                  WHERE a.stock_movement_id = $1`,
                [addedMovementId, req.invoice_id, requested.variant_id],
              );
            }
          }
          continue;
        }
        // Same rule for an existing line — see priceChangeAllowed above.
        const newPrice =
          requested.unit_price != null && priceChangeAllowed
            ? money(requested.unit_price)
            : Number(cur?.unit_price);
        const newDisc =
          requested.discount_amount != null && priceChangeAllowed
            ? money(requested.discount_amount)
            : Number(cur?.discount_amount || 0);

        if (!Number.isFinite(newPrice) || newPrice < 0 || !Number.isFinite(newDisc) || newDisc < 0) {
          throw new AppError(ERROR_CODES.VALIDATION_FAILED, 'Invalid item price or discount.');
        }
        const { lineSubtotal, lineTotal, discountAmount } = computeLineFigures({
          quantity: newQty, unit_price: newPrice, discount_amount: newDisc,
        });

        // discount_percent is stored purely as a display/audit label for
        // discount_amount — it must be kept consistent with whatever amount
        // actually ends up charged, or a receipt/report reading it back
        // shows a percent that no longer matches (e.g. only quantity was
        // edited: the OLD absolute discount_amount is correctly carried
        // forward above, but the OLD discount_percent no longer describes
        // it as a share of the NEW subtotal). Respect an explicit percent
        // from the edit request; otherwise re-derive it from the amount.
        const newDiscPercent =
          requested.discount_percent != null
            ? Number(requested.discount_percent) || 0
            : lineSubtotal > 0
              ? Math.round((discountAmount / lineSubtotal) * 10000) / 100
              : 0;

        if (newQty > 0) {
          const vp = editVariantPricing.get(requested.variant_id);
          if (vp) {
            pricingRestrictionService.assertPriceAllowed({
              restriction: editRestrictionMap.get(vp.product_id),
              catalogPrice: vp.selling_price,
              netUnitPrice: lineTotal / newQty,
              productName: cur?.product_name,
            });
          }
        }

        if (cur) {
          if (newQty <= 0) {
            // The line leaves the sale, and so does its cover (review 5 Nov):
            // its warranty used to stay active and unlinked.
            await client.query(
              `UPDATE warranties
                  SET status = 'void', voided_at = NOW(), voided_by = $2,
                      void_reason = COALESCE(void_reason, 'Line removed by an approved edit'),
                      updated_at = NOW()
                WHERE invoice_item_id = $1 AND status = 'active'`,
              [cur.id, managerId],
            );
            await client.query(`DELETE FROM invoice_items WHERE id = $1`, [
              cur.id,
            ]);
          } else {
            await client.query(
              `UPDATE invoice_items
                  SET quantity = $1, unit_price = $2, discount_amount = $3,
                      discount_percent = $4, line_subtotal = $5, line_total = $6
                WHERE id = $7`,
              [newQty, newPrice, discountAmount, newDiscPercent, lineSubtotal, lineTotal, cur.id],
            );
          }
        }
      }
    }

    // ---- Invoice-level adjustments ---------------------------------------
    if (changes.invoiceDiscount != null && priceChangeAllowed) {
      await client.query(
        `UPDATE invoices SET invoice_discount = $1 WHERE id = $2`,
        [money(changes.invoiceDiscount), req.invoice_id],
      );
    }
    if (changes.notes != null) {
      await client.query(`UPDATE invoices SET notes = $1 WHERE id = $2`, [
        changes.notes,
        req.invoice_id,
      ]);
    }

    if (financialChange) await assertInvoiceDiscountAllowed(client, req.invoice_id);
    // A line added to a confirmed invoice goes through no confirm step, which is
    // where serial numbers are normally enforced.
    if (invoice.status === 'confirmed' && addedVariants.size) {
      const missing = (await findMissingSerialNumbers(client, req.invoice_id))
        .filter((line) => addedVariants.has(line.variant_id));
      if (missing.length) {
        throw new AppError(ERROR_CODES.VALIDATION_FAILED,
          `${missing[0].product_name} needs a serial number before it can be added.`, { status: 400 });
      }
    }
    const totals = await recalculateAndPersistTotals(client, req.invoice_id);
    if (invoice.status === 'confirmed' && financialChange) {
      if (totals.total !== money(invoice.total) || totals.amountPaid !== totals.total) {
        throw new AppError(ERROR_CODES.BIZ_INVOICE_LOCKED,
          'Changing a confirmed invoice total requires a return or cancellation and reissue.', { status: 409 });
      }
      const items = await loadItemsForInvoice(client, req.invoice_id);
      if (!items.length) throw new AppError(ERROR_CODES.BIZ_INVOICE_EMPTY);
      // A line added by the edit gets the cover a sale would give it; lines
      // that already have one are left alone.
      await createWarrantiesFromInvoice(req.invoice_id, { client, actorId: managerId });
      const payments = await loadPaymentsForInvoice(client, req.invoice_id);
      const date = todayStoreDate();
      await journalService.reverseSaleEntries(client, req.invoice_id, {
        invoiceNumber: invoice.invoice_number, date, userId: managerId,
      });
      // Same split as the original confirm path (see there for why): a
      // custom/third-party line's cost was never held in Inventory, so it
      // must post to thirdPartyCostAmount (credits Accounts Payable), not be
      // lumped into cogsAmount (credits Inventory) alongside real catalog
      // items — otherwise re-posting after an edit permanently loses the
      // payable owed to the third party and wrongly drains Inventory by a
      // cost that was never actually in stock.
      let cogsAmount = 0;
      let thirdPartyCostAmount = 0;
      for (const it of items) {
        if (it.is_custom) thirdPartyCostAmount += (Number(it.cost_price_at_time) || 0) * Number(it.quantity);
        else cogsAmount += lineCogs.lineTotal(it);
      }
      await journalService.postSaleEntry(client, {
        invoiceId: req.invoice_id, invoiceNumber: invoice.invoice_number, date,
        subtotal: totals.taxableAmount, taxAmount: totals.taxAmount, payments,
        cogsAmount: money(cogsAmount),
        thirdPartyCostAmount: money(thirdPartyCostAmount),
        userId: managerId,
      });
    }

    await client.query(
      `UPDATE invoice_edit_requests
          SET status = 'approved',
              reviewed_by = $1,
              reviewed_at = NOW()
        WHERE id = $2`,
      [managerId, requestId],
    );

    await client.query(
      `INSERT INTO invoice_history (invoice_id, action, performed_by, new_snapshot, notes)
       VALUES ($1, 'edit_applied', $2, $3::jsonb, $4)`,
      [
        req.invoice_id,
        managerId,
        JSON.stringify({ changes, totals }),
        `Edit request ${requestId} approved.`,
      ],
    );

    await logActivity({
      client,
      entityType: 'invoice',
      entityId: req.invoice_id,
      action: 'invoice.edit_applied',
      performedBy: managerId,
    });

    return { request: req, invoice, totals, stockEmits };
  }, { retryOnDeadlock: true });

  if (io) {
    for (const e of result.stockEmits) emitEvent(io, e.event, e.payload);
    emitEvent(io, 'edit_request_reviewed', {
      requestId,
      invoiceId: result.request.invoice_id,
      status: 'approved',
      reviewedBy: managerId,
      requestedBy: result.request.requested_by,
      at: new Date().toISOString(),
    }, { alsoTo: result.request.requested_by ? [`user:${result.request.requested_by}`] : [] });
  }

  if (result.request.requested_by) {
    try {
      await notificationService.notifyUser(result.request.requested_by, {
        type: 'invoice.edit_approved',
        category: 'invoice',
        severity: 'info',
        title: `Invoice edit approved`,
        message: `Your invoice edit request was approved.`,
        referenceType: 'invoice',
        referenceId: result.request.invoice_id,
        actionUrl: `/invoices/${result.request.invoice_id}`,
        createdBy: managerId,
      });
    } catch (_e) { /* best-effort */ }
  }

  if (io) {
    try {
      const { rows: cust } = await query(
        `SELECT customer_id FROM invoices WHERE id = $1`,
        [result.request.invoice_id],
      );
      emitCustomerChanged(io, cust[0]?.customer_id, 'invoice_edited');
    } catch (_e) { /* best-effort */ }
  }

  // The invoice has changed — invalidate and regenerate its cached PDF.
  const pdf = safeLoadPdfService();
  if (pdf) {
    setImmediate(async () => {
      await pdf.invalidateInvoicePDF(result.request.invoice_id);
      await pdf.generateInvoicePDFSafe(result.request.invoice_id, { force: true });
    });
  }

  return result;
}

function emitPayload(variant, type, employeeId, refId) {
  return {
    productId: variant.productId,
    variantId: variant.id,
    newQty: variant.stockQty,
    quarantineQty: variant.quarantineQty,
    movementType: type,
    delta: variant.delta,
    changedBy: employeeId,
    timestamp: new Date().toISOString(),
    referenceType: 'invoice_edit',
    referenceId: refId,
  };
}

// Caller holds the invoice lock, also used by return creation/approval.
async function assertNoCommittedReturns(client, invoiceId) {
  const { rows } = await client.query(
    `SELECT id FROM return_requests WHERE reference_type = 'invoice'
      AND reference_id = $1 AND status IN ('pending', 'approved') LIMIT 1`, [invoiceId],
  );
  if (rows.length) {
    throw new AppError(ERROR_CODES.BIZ_INVOICE_LOCKED,
      'Resolve existing return requests before cancelling or editing this invoice.', { status: 409 });
  }
}

// Reject an edit request. Locks the request like applyEditRequest, so an
// approval and a rejection of the same request can't both win.
async function rejectEditRequest({ requestId, managerId, reason, io = null }) {
  const rows = await withTransaction(async (client) => {
    const { rows: found } = await client.query(
      `SELECT status, invoice_id, requested_by FROM invoice_edit_requests WHERE id = $1 FOR UPDATE`,
      [requestId],
    );
    if (!found.length) {
      throw new AppError(ERROR_CODES.RESOURCE_NOT_FOUND, undefined, {
        status: 404,
      });
    }
    const { rowCount } = await client.query(
      `UPDATE invoice_edit_requests
          SET status = 'rejected',
              reviewed_by = $1,
              reviewed_at = NOW(),
              rejection_reason = $2
        WHERE id = $3 AND status = 'pending'`,
      [managerId, reason || null, requestId],
    );
    if (rowCount !== 1) {
      throw new AppError(
        ERROR_CODES.BIZ_EDIT_REQUEST_ALREADY_REVIEWED,
        undefined,
        { status: 409 },
      );
    }

    await client.query(
      `INSERT INTO invoice_history (invoice_id, action, performed_by, notes)
       VALUES ($1, 'edit_rejected', $2, $3)`,
      [found[0].invoice_id, managerId, reason || 'Edit request rejected.'],
    );

    await logActivity({
      entityType: 'invoice',
      entityId: found[0].invoice_id,
      action: 'invoice.edit_rejected',
      performedBy: managerId,
      notes: reason || null,
      client,
    });
    return found;
  });

  if (io) {
    emitEvent(io, 'edit_request_reviewed', {
      requestId,
      invoiceId: rows[0].invoice_id,
      status: 'rejected',
      reviewedBy: managerId,
      requestedBy: rows[0].requested_by,
      reason: reason || null,
      at: new Date().toISOString(),
    }, { alsoTo: rows[0].requested_by ? [`user:${rows[0].requested_by}`] : [] });
  }

  if (rows[0].requested_by) {
    try {
      await notificationService.notifyUser(rows[0].requested_by, {
        type: 'invoice.edit_rejected',
        category: 'invoice',
        severity: 'warning',
        title: 'Invoice edit rejected',
        message: reason ? `Reason: ${reason}` : 'Your invoice edit request was rejected.',
        referenceType: 'invoice',
        referenceId: rows[0].invoice_id,
        actionUrl: `/invoices/${rows[0].invoice_id}`,
        createdBy: managerId,
      });
    } catch (_e) { /* best-effort */ }
  }
}

module.exports = {
  generateInvoiceNumber,
  assertSaleQuantity,
  computeTotals,
  computeLineFigures,
  replaceItems,
  assertInvoiceDiscountAllowed,
  assertDraftOwner,
  recalculateAndPersistTotals,
  resolveInvoiceTaxRate,
  findStockShortfalls,
  confirmInvoice,
  cancelInvoice,
  deleteInvoices,
  MAX_DELETE,
  applyEditRequest,
  rejectEditRequest,
  shortenPcCode,
};
