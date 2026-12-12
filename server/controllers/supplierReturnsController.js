const { z } = require('zod');
const { todayStoreDate } = require('../utils/dates');
const { query, withTransaction } = require('../db/postgres');
const { ok, created, parsePagination } = require('../utils/response');
const { AppError, ERROR_CODES } = require('../../shared/errorCodes');
const { logActivity } = require('../utils/activityLog');
const { nextDocumentNumber } = require('../utils/docNumbers');
const { applyStockMovement } = require('../services/stockService');
const { runOnce, requestKeyFrom } = require('../utils/operations');
const journalService = require('../services/journalService');
const { emitEvent } = require('../socket/events');
const { recalculatePOTotals, assertReturnFitsPurchaseOrder, returnedValueOf } = require('../services/purchaseOrderService');
const cashService = require('../services/cashService');
const bankService = require('../services/bankService');

const money = (n) => Math.round((Number(n) || 0) * 100) / 100;

// Input VAT claimed on returned goods, at the originating PO's own rate —
// the same rule as returnService's supplier returns. Without a PO we don't
// know what VAT was claimed, so none is reversed.
async function supplierReturnVat(client, purchaseOrderId, value) {
  if (!purchaseOrderId) return 0;
  const { rows: [po] } = await client.query(
    `SELECT subtotal, tax_amount FROM purchase_orders WHERE id = $1`,
    [purchaseOrderId],
  );
  if (!po || Number(po.subtotal) <= 0) return 0;
  return money(value * (Number(po.tax_amount) || 0) / Number(po.subtotal));
}

const REASONS = new Set(['defective', 'wrong_item', 'excess_stock', 'expired']);
const RESOLUTIONS = new Set(['replaced', 'refunded', 'credit_note', 'rejected']);

const itemSchema = z.object({
  productId: z.string().uuid(),
  variantId: z.string().uuid(),
  quantity: z.number().positive(),
  unitCost: z.number().nonnegative().optional(),
  condition: z.enum(['defective', 'damaged', 'good']).optional().nullable(),
  serialNumber: z.string().max(100).optional().nullable(),
  // The units are in quarantine (a customer returned them faulty), not on sale.
  fromQuarantine: z.boolean().optional().default(false),
});

async function resolveSupplierReturnUnitCost(client, { variantId, purchaseOrderId }) {
  if (purchaseOrderId) {
    const { rows } = await client.query(
      `SELECT cost_price_per_unit
         FROM purchase_order_items
        WHERE purchase_order_id = $1 AND variant_id = $2
        ORDER BY created_at DESC
        LIMIT 1`,
      [purchaseOrderId, variantId],
    );
    if (rows.length) return Math.round(Number(rows[0].cost_price_per_unit) * 100) / 100;
  }
  const { rows } = await client.query(
    `SELECT cost_price FROM product_variants WHERE id = $1`,
    [variantId],
  );
  if (!rows.length) {
    throw new AppError(ERROR_CODES.RESOURCE_NOT_FOUND, 'Product variant not found.', {
      status: 404,
    });
  }
  return Math.round(Number(rows[0].cost_price || 0) * 100) / 100;
}

const createSchema = z.object({
  supplierId: z.string().uuid(),
  purchaseOrderId: z.string().uuid().optional().nullable(),
  returnDate: z.string().optional().nullable(),
  reason: z.string().refine((r) => REASONS.has(r), 'Invalid reason.'),
  items: z.array(itemSchema).min(1),
  resolutionNotes: z.string().max(2000).optional().nullable(),
});

const resolveSchema = z.object({
  resolution: z.string().refine((r) => RESOLUTIONS.has(r), 'Invalid resolution.'),
  resolutionNotes: z.string().max(2000).optional().nullable(),
  // A refund says where the supplier's money arrived.
  refundMethod: z.enum(['cash', 'bank']).optional().nullable(),
  bankAccountId: z.string().uuid().optional().nullable(),
}).refine((b) => b.resolution !== 'refunded' || b.refundMethod, {
  message: 'Say how the supplier refunded you.', path: ['refundMethod'],
}).refine((b) => b.refundMethod !== 'bank' || b.bankAccountId, {
  message: 'Choose the bank account the refund went into.', path: ['bankAccountId'],
});

// The supplier paid back money for returned goods. It used to be recorded as a
// label only: no cash or bank movement, no ledger entry. It comes in, Accounts
// Payable (debited when the goods left) is cleared, and what the PO shows as
// paid drops by the same amount. Only for money actually overpaid: goods on an
// unpaid PO are settled by the lower balance, which is a credit note.
async function bookSupplierRefund(client, { returnRow, body, userId }) {
  const value = money(returnRow.total_value);
  const poId = returnRow.purchase_order_id || null;
  const gross = money(value + await supplierReturnVat(client, poId, value));
  if (gross <= 0) return;
  if (poId) {
    const { rows: [po] } = await client.query(
      `SELECT total_cost, amount_paid FROM purchase_orders WHERE id = $1 FOR UPDATE`, [poId],
    );
    const owed = money(Number(po.total_cost) - await returnedValueOf(client, poId));
    const overpaid = money(Number(po.amount_paid) - owed);
    if (gross - overpaid > 0.01) {
      throw new AppError(ERROR_CODES.BIZ_INVALID_STATE,
        `Only ${Math.max(overpaid, 0).toFixed(2)} AED was overpaid on this order, so there is nothing more to refund. Use a credit note.`,
        { status: 409 });
    }
    await client.query(
      `UPDATE purchase_orders SET amount_paid = GREATEST(0, amount_paid - $1), updated_at = NOW() WHERE id = $2`,
      [gross, poId],
    );
  }
  const common = {
    client,
    transactionType: 'refund',
    amount: gross,
    referenceType: 'supplier_return',
    referenceId: returnRow.id,
    employeeId: userId,
  };
  if (body.refundMethod === 'cash') {
    await cashService.recordCashIn({
      ...common, allowAutoOpen: false, notes: `Supplier refund for ${returnRow.return_number}`,
    });
  } else {
    await bankService.recordBankIn({
      ...common, bankAccountId: body.bankAccountId, description: `Supplier refund for ${returnRow.return_number}`,
    });
  }
  await journalService.postTreasuryEntry(client, {
    referenceType: 'supplier_return_refund',
    referenceId: returnRow.id,
    date: todayStoreDate(),
    description: `Supplier refund for ${returnRow.return_number}`,
    debitCode: body.refundMethod === 'cash' ? journalService.TREASURY_CODES.cash : journalService.TREASURY_CODES.bank,
    creditCode: '2001',
    amount: gross,
    userId,
  });
}

function shapeReturn(row) {
  return {
    id: row.id,
    returnNumber: row.return_number,
    supplierId: row.supplier_id,
    supplierName: row.supplier_name,
    purchaseOrderId: row.purchase_order_id,
    poNumber: row.po_number,
    employeeId: row.employee_id,
    employeeUsername: row.employee_username,
    returnDate: row.return_date,
    reason: row.reason,
    status: row.status,
    resolution: row.resolution,
    resolutionNotes: row.resolution_notes,
    totalValue: Number(row.total_value),
    itemsCount: row.items_count != null ? Number(row.items_count) : undefined,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function shapeReturnItem(row) {
  return {
    id: row.id,
    supplierReturnId: row.supplier_return_id,
    productId: row.product_id,
    variantId: row.variant_id,
    quantity: Number(row.quantity),
    unitCost: Number(row.unit_cost),
    totalValue: Number(row.total_value),
    condition: row.condition,
    serialNumber: row.serial_number,
    productName: row.product_name,
    productImage: row.product_image,
    sku: row.sku,
    barcode: row.barcode,
  };
}

const LIST_SELECT = `
  SELECT sr.*, s.name AS supplier_name,
         po.po_number, u.username AS employee_username,
         COALESCE(ic.c, 0) AS items_count
    FROM supplier_returns sr
    LEFT JOIN suppliers s ON s.id = sr.supplier_id
    LEFT JOIN purchase_orders po ON po.id = sr.purchase_order_id
    LEFT JOIN users u ON u.id = sr.employee_id
    LEFT JOIN LATERAL (
      SELECT COUNT(*) AS c FROM supplier_return_items WHERE supplier_return_id = sr.id
    ) ic ON TRUE
`;

async function list(req, res, next) {
  try {
    const { page, limit, offset } = parsePagination(req, { defaultLimit: 25 });

    const where = [];
    const params = [];
    if (req.query.supplierId) {
      params.push(req.query.supplierId);
      where.push(`sr.supplier_id = $${params.length}`);
    }
    if (req.query.status) {
      params.push(req.query.status);
      where.push(`sr.status = $${params.length}`);
    }
    const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';

    const { rows: countRows } = await query(
      `SELECT COUNT(*)::int AS total FROM supplier_returns sr ${whereSql}`,
      params,
    );

    params.push(limit, offset);
    const { rows } = await query(
      `${LIST_SELECT}
       ${whereSql}
       ORDER BY sr.return_date DESC, sr.created_at DESC
       LIMIT $${params.length - 1} OFFSET $${params.length}`,
      params,
    );
    return ok(res, rows.map(shapeReturn), {
      page,
      limit,
      total: countRows[0].total,
    });
  } catch (err) {
    next(err);
  }
}

async function getOne(req, res, next) {
  try {
    const { rows } = await query(`${LIST_SELECT} WHERE sr.id = $1`, [req.params.id]);
    if (!rows.length) {
      throw new AppError(ERROR_CODES.RESOURCE_NOT_FOUND, undefined, { status: 404 });
    }

    const { rows: items } = await query(
      `SELECT i.*, p.name AS product_name, p.image_path AS product_image,
              v.sku, v.internal_barcode AS barcode
         FROM supplier_return_items i
         JOIN products p ON p.id = i.product_id
         LEFT JOIN product_variants v ON v.id = i.variant_id
        WHERE i.supplier_return_id = $1
        ORDER BY i.id ASC`,
      [req.params.id],
    );

    return ok(res, {
      ...shapeReturn(rows[0]),
      items: items.map(shapeReturnItem),
    });
  } catch (err) {
    next(err);
  }
}

async function create(req, res, next) {
  try {
    const body = createSchema.parse(req.body || {});

    // A retried create with the same request key returns the first return
    // instead of moving the stock out twice.
    const { result, replayed } = await withTransaction((client) => runOnce(client, {
      scope: 'supplier_return_create',
      // Required (engineering audit F-TX-05): this moves stock out and posts
      // journals, so a retried request must never run twice.
      key: requestKeyFrom(req, { required: true }),
      userId: req.user.id,
      payload: body,
    }, async () => {
      await assertReturnFitsPurchaseOrder(client, body);

      const numberRes = await nextDocumentNumber(client, 'SR');
      const returnNumber = numberRes.formatted;

      const resolvedItems = [];
      for (const it of body.items) {
        const unitCost = await resolveSupplierReturnUnitCost(client, {
          variantId: it.variantId,
          purchaseOrderId: body.purchaseOrderId || null,
        });
        resolvedItems.push({ ...it, unitCost });
      }

      // Insert the return record first (we need the id for movements).
      const totalValue = resolvedItems.reduce(
        (sum, i) => sum + Number(i.quantity) * Number(i.unitCost),
        0,
      );

      const { rows: insertRows } = await client.query(
        `INSERT INTO supplier_returns
           (return_number, supplier_id, purchase_order_id, employee_id,
            return_date, reason, status, total_value)
         VALUES ($1,$2,$3,$4,$5,$6,'pending',$7)
         RETURNING id`,
        [
          returnNumber,
          body.supplierId,
          body.purchaseOrderId || null,
          req.user.id,
          body.returnDate || todayStoreDate(),
          body.reason,
          Math.round(totalValue * 100) / 100,
        ],
      );
      const returnId = insertRows[0].id;

      let bookValueOut = 0;
      for (const it of resolvedItems) {
        const lineTotal = Number(it.quantity) * Number(it.unitCost);
        await client.query(
          `INSERT INTO supplier_return_items
             (supplier_return_id, product_id, variant_id, quantity, unit_cost,
              total_value, condition, serial_number)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
          [
            returnId,
            it.productId,
            it.variantId,
            it.quantity,
            it.unitCost,
            Math.round(lineTotal * 100) / 100,
            it.condition || null,
            it.serialNumber || null,
          ],
        );

        let released = null;
        if (it.fromQuarantine) {
          ({ batches: released } = await applyStockMovement({
            client,
            variantId: it.variantId,
            productId: it.productId,
            type: 'quarantine_release',
            quantity: it.quantity,
            referenceType: 'supplier_return',
            referenceId: returnId,
            employeeId: req.user.id,
            notes: `Going back to the supplier on ${returnNumber}`,
            skipReorderCheck: true,
          }));
        }

        // Returning to supplier = stock out of our warehouse.
        const { valueChange: outValue } = await applyStockMovement({
          client,
          variantId: it.variantId,
          productId: it.productId,
          type: 'return_out',
          quantity: it.quantity,
          referenceType: 'supplier_return',
          referenceId: returnId,
          employeeId: req.user.id,
          notes: `Supplier return ${returnNumber}`,
          skipReorderCheck: true,
          // Released units leave from the batches they were held in; otherwise
          // goods received on the named PO go first.
          batchAllocations: released ? released.map((b) => ({ batchId: b.batchId, quantity: b.quantity })) : null,
          preferSource: body.purchaseOrderId ? { sourceType: 'purchase_order', sourceId: body.purchaseOrderId } : null,
        });
        bookValueOut = money(bookValueOut - outValue);
      }

      // What the PO still owes drops by what went back.
      if (body.purchaseOrderId) await recalculatePOTotals(client, body.purchaseOrderId);

      // The goods leave at cost, so the ledger does what the approved-return
      // flow (returnService) does: DR Accounts Payable, CR Inventory and the
      // input VAT claimed on them (audit Phase 4, PO F15). Before, this
      // button moved stock with no journal at all.
      const value = money(totalValue);
      await journalService.postSupplierReturnEntry(client, {
        returnOrderId: returnId,
        returnOrderNumber: returnNumber,
        amount: value,
        inventoryValue: bookValueOut,
        vatAmount: await supplierReturnVat(client, body.purchaseOrderId || null, value),
        date: body.returnDate || todayStoreDate(),
        userId: req.user.id,
      });

      await logActivity({
        client,
        entityType: 'supplier_return',
        entityId: returnId,
        action: 'supplier_return.created',
        performedBy: req.user.id,
        notes: returnNumber,
      });

      return { returnId, returnNumber, affectedVariants: body.items.map((i) => i.variantId) };
    }));

    if (replayed) {
      const { rows: again } = await query(`${LIST_SELECT} WHERE sr.id = $1`, [result.returnId]);
      return ok(res, shapeReturn(again[0]));
    }

    const io = req.app.get('io');
    if (io) {
      emitEvent(io, 'stock_updated', {
        movementType: 'return_out',
        affectedVariants: result.affectedVariants,
        referenceType: 'supplier_return',
        referenceId: result.returnId,
        changedBy: req.user.id,
        timestamp: new Date().toISOString(),
      });
      const payload = {
        returnId: result.returnId,
        returnNumber: result.returnNumber,
        supplierId: body.supplierId,
        createdBy: req.user.id,
        createdByUsername: req.user.username,
      };
      emitEvent(io, 'supplier_return_created', payload);
    }

    const { rows } = await query(`${LIST_SELECT} WHERE sr.id = $1`, [result.returnId]);
    return created(res, shapeReturn(rows[0]));
  } catch (err) {
    next(err);
  }
}

async function resolve(req, res, next) {
  try {
    const { id } = req.params;
    const body = resolveSchema.parse(req.body || {});

    await withTransaction(async (client) => {
      const { rows } = await client.query(
        `SELECT id, status, return_number, total_value, purchase_order_id FROM supplier_returns WHERE id = $1 FOR UPDATE`,
        [id],
      );
      if (!rows.length) {
        throw new AppError(ERROR_CODES.RESOURCE_NOT_FOUND, undefined, { status: 404 });
      }
      if (rows[0].status === 'resolved') {
        throw new AppError(
          ERROR_CODES.BIZ_INVALID_STATE,
          'Return is already resolved.',
          { status: 409 },
        );
      }

      // Rejected by the supplier, or replaced with the same goods: the units
      // come back in at the cost they left at, and the return's journal is
      // reversed. A refund or credit note leaves the payable reduction in
      // place.
      if (body.resolution === 'rejected' || body.resolution === 'replaced') {
        const { rows: items } = await client.query(
          `SELECT product_id, variant_id, quantity FROM supplier_return_items WHERE supplier_return_id = $1`,
          [id],
        );
        for (const it of items) {
          // Back at the value they left at, which the journal reversal restores.
          const { rows: [out] } = await client.query(
            `SELECT COALESCE(SUM(-value_change), 0)::numeric AS value, COUNT(value_change)::int AS valued
               FROM stock_movements
              WHERE reference_type = 'supplier_return' AND reference_id = $1
                AND variant_id = $2 AND movement_type = 'return_out'`,
            [id, it.variant_id],
          );
          await applyStockMovement({
            client,
            variantId: it.variant_id,
            productId: it.product_id,
            type: 'return_in',
            quantity: Number(it.quantity),
            referenceType: 'supplier_return',
            referenceId: id,
            valueOverride: out.valued ? Number(out.value) : null,
            employeeId: req.user.id,
            notes: `Supplier return ${rows[0].return_number} ${body.resolution}`,
            skipReorderCheck: true,
          });
        }
        const { rows: entries } = await client.query(
          `SELECT id FROM journal_entries WHERE reference_type = 'return_order' AND reference_id = $1`,
          [id],
        );
        for (const e of entries) {
          await journalService.reverseJournalEntryWith(client, e.id, {
            description: `Supplier return ${rows[0].return_number} ${body.resolution}`,
            date: todayStoreDate(),
            userId: req.user.id,
          });
        }
      }

      if (body.resolution === 'refunded') {
        await bookSupplierRefund(client, { returnRow: rows[0], body, userId: req.user.id });
      }

      await client.query(
        `UPDATE supplier_returns
            SET status = 'resolved',
                resolution = $1,
                resolution_notes = $2,
                updated_at = NOW()
          WHERE id = $3`,
        [body.resolution, body.resolutionNotes || null, id],
      );
      // Rejected or replaced: the goods came back, so the PO is owed in full again.
      const { rows: [sr] } = await client.query(`SELECT purchase_order_id FROM supplier_returns WHERE id = $1`, [id]);
      if (sr?.purchase_order_id) await recalculatePOTotals(client, sr.purchase_order_id);
      await logActivity({
        client,
        entityType: 'supplier_return',
        entityId: id,
        action: 'supplier_return.resolved',
        performedBy: req.user.id,
        notes: body.resolution,
      });
    });

    const { rows: full } = await query(`${LIST_SELECT} WHERE sr.id = $1`, [id]);
    return ok(res, shapeReturn(full[0]));
  } catch (err) {
    next(err);
  }
}

module.exports = { list, getOne, create, resolve };
