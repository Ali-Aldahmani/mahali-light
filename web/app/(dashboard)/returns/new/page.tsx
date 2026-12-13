'use client';

import { useEffect, useMemo, useState } from 'react';
import { useRouter } from 'next/navigation';
import {
  ArrowLeft,
  ArrowRight,
  CheckCircle2,
  AlertTriangle,
  Trash2,
} from 'lucide-react';
import PageHeader from '@/components/ui/PageHeader';
import Button from '@/components/ui/Button';
import Input from '@/components/ui/Input';
import Select from '@/components/ui/Select';
import Textarea from '@/components/ui/Textarea';
import ReturnLookupSearch from '@/components/returns/ReturnLookupSearch';
import RefundPreview from '@/components/returns/RefundPreview';
import PriceDiffCalculator from '@/components/returns/PriceDiffCalculator';
import ConditionBadge from '@/components/ui/ConditionBadge';
import ReturnTypeBadge from '@/components/ui/ReturnTypeBadge';
import RequirePermission from '@/components/guards/RequirePermission';
import { useAuthStore } from '@/store/authStore';
import { toast } from '@/store/toastStore';
import { createReturnRequest } from '@/services/returnService';
import { searchProducts } from '@/services/productService';
import { formatCurrency, formatDate, timeAgo } from '@/lib/utils/format';
import type { DifferencePayment, Invoice, InvoiceItem, RefundPlanEntry, ReplacementPlanItem, SelectOption } from '../types';
import { defaultBankAccountId, usePaymentBankAccounts } from '@/components/payments/BankTenderFields';
import { useRequestKey } from '@/hooks/useRequestKey';
import SupplierSelect from '@/components/ui/SupplierSelect';
import { getSupplierPurchaseOrders } from '@/services/supplierService';

const REASON_OPTIONS: SelectOption[] = [
  { value: 'defective', label: 'Defective' },
  { value: 'wrong_item', label: 'Wrong item' },
  { value: 'excess_stock', label: 'Excess stock' },
  { value: 'customer_request', label: 'Customer request' },
  { value: 'expired', label: 'Expired' },
  { value: 'other', label: 'Other' },
];

const STEPS = ['Lookup', 'Items', 'Plan', 'Review'];

function refundValueFor(item: InvoiceItem, quantity: number) {
  if (item.refundableLineValue == null) return round2(item.unitPrice * quantity);
  const budget = item.refundableLineValue;
  const committedQty = Number(item.committedReturnQty || 0);
  const committedValue = Number(item.committedReturnValue || 0);
  const remaining = round2(budget - committedValue);
  if (quantity === Number(item.quantity) - committedQty) return remaining;
  return Math.max(0, Math.min(remaining,
    Math.ceil(budget * 100 * quantity / item.quantity - 1e-8) / 100,
    round2(round2(budget * (committedQty + quantity) / item.quantity) - committedValue)));
}

interface SelectedItemEntry {
  qty: number | string;
  condition: string;
  serial?: string;
  productId?: string | null;
  variantId?: string | null;
  productName?: string;
  unitPrice?: number | string;
}

interface BackendItem {
  totalValue?: number;
  invoiceItemId: string | null;
  productId?: string | null;
  variantId?: string | null;
  productName: string;
  unitLabel?: string | null;
  unitPrice: number;
  quantity: number;
  condition: string;
  serialNumber: string | null;
}

function NewReturnRequestPageContent() {
  const router = useRouter();
  const user = useAuthStore((s: any) => s.user);
  const canApprove =
    (user?.permissions || []).includes('return.approve') ||
    (user?.permissions || []).includes('*');

  const [step, setStep] = useState(0);
  const [returnType, setReturnType] = useState('customer_refund');
  const [invoice, setInvoice] = useState<Invoice | null>(null);
  const [noInvoice, setNoInvoice] = useState(false);
  const [reason, setReason] = useState('defective');
  const [requestNote, setRequestNote] = useState('');
  const [selectedItems, setSelectedItems] = useState<Record<string, SelectedItemEntry>>({});
  // map of invoiceItemId -> { qty, condition, serial }

  const [refundPlan, setRefundPlan] = useState<RefundPlanEntry[]>([]);
  // A supplier return records who the goods go back to; without one it never
  // appeared on any supplier's page.
  const [returnSupplier, setReturnSupplier] = useState<any>(null);
  const [returnPoId, setReturnPoId] = useState<string | null>(null);
  const [replacementItems, setReplacementItems] = useState<ReplacementPlanItem[]>([]);
  const [differencePayment, setDifferencePayment] = useState<DifferencePayment>({
    method: 'cash',
    bankAccountId: null,
  });
  // Each entry: { id, sourceItemId, variantId, productName, sku, quantity, unitPrice }

  // One key per visit: a retried submit returns the request already filed.
  const createKey = useRequestKey();
  const [submitting, setSubmitting] = useState(false);

  // ---------------------------------------------------------------- Step 1
  function handleSelectInvoice(inv: Invoice) {
    setInvoice(inv);
    setNoInvoice(false);
    // Pre-select items? Leave for the user to decide on step 2.
    setSelectedItems({});
    setStep(1);
  }

  function handleNoInvoice() {
    setInvoice(null);
    setNoInvoice(true);
    setSelectedItems({});
    setStep(1);
  }

  // ---------------------------------------------------------------- Step 2
  function toggleItem(itemId: string) {
    setSelectedItems((prev) => {
      const next = { ...prev };
      if (next[itemId]) delete next[itemId];
      else {
        const src = invoice?.items?.find((it) => it.id === itemId);
        next[itemId] = {
          qty: src?.availableQty || src?.quantity || 1,
          condition: 'good',
          serial: src?.serialNumber || '',
        };
      }
      return next;
    });
  }

  function updateSelectedItem(itemId: string, patch: Partial<SelectedItemEntry>) {
    setSelectedItems((prev) => ({ ...prev, [itemId]: { ...prev[itemId], ...patch } }));
  }

  const itemsForBackend: BackendItem[] = useMemo(() => {
    if (noInvoice) {
      // Manual entries — flatten to backend shape.
      return Object.entries(selectedItems).map(([key, v]) => {
        const quantity = Number(v.qty || 1);
        const unitPrice = Number(v.unitPrice || 0);
        return {
          invoiceItemId: null,
          productId: v.productId || null,
          variantId: v.variantId || null,
          productName: v.productName || `Manual item ${key}`,
          quantity,
          condition: v.condition || 'good',
          serialNumber: v.serial || null,
          unitPrice,
          totalValue: round2(unitPrice * quantity),
        };
      });
    }
    if (!invoice) return [];
    return (invoice.items || [])
      .filter((it) => selectedItems[it.id])
      .map((it) => {
        const quantity = Number(selectedItems[it.id].qty);
        const totalValue = refundValueFor(it, quantity);
        return {
          invoiceItemId: it.id,
          productId: it.productId,
          variantId: it.variantId,
          productName: it.productName,
          unitLabel: it.unitLabel,
          quantity,
          condition: selectedItems[it.id].condition,
          serialNumber: selectedItems[it.id].serial || null,
          unitPrice: quantity > 0 ? round2(totalValue / quantity) : 0,
          totalValue,
        };
      });
  }, [invoice, noInvoice, selectedItems]);

  const totalValue = useMemo(
    () =>
      itemsForBackend.reduce(
        (acc, it) => {
          if (it.totalValue != null) return acc + it.totalValue;
          if (noInvoice) {
            const row = selectedItems[`manual-${it.variantId}`] || Object.values(selectedItems).find(
              (v) => v.variantId === it.variantId,
            );
            return acc + Number(row?.unitPrice || 0) * Number(it.quantity || 0);
          }
          const src = invoice?.items?.find((line) => line.id === it.invoiceItemId);
          if (!src) return acc;
          return acc + refundValueFor(src, Number(it.quantity || 0));
        },
        0,
      ),
    [itemsForBackend, invoice, noInvoice, selectedItems],
  );

  // ---------------------------------------------------------------- Step 3
  // Auto-suggest refund split when entering plan step.
  useEffect(() => {
    if (step !== 2 || returnType !== 'customer_refund') return;
    if (refundPlan.length > 0) return;
    // Default: money goes back the way it came in. What the sale took on
    // credit is refunded as credit (it lowers the debt); the rest in cash.
    // The server refuses a cash or bank refund beyond what was paid that way.
    const onCredit = ((invoice as any)?.payments || [])
      .filter((p: any) => p.method === 'credit')
      .reduce((sum: number, p: any) => sum + Number(p.amount || 0), 0);
    const credit = round2(Math.min(totalValue, onCredit));
    const cash = round2(totalValue - credit);
    setRefundPlan([
      ...(credit > 0 ? [{ method: 'credit', amount: credit }] : []),
      ...(cash > 0 ? [{ method: 'cash', amount: cash }] : []),
    ] as any);
  }, [step, returnType, totalValue, refundPlan.length, invoice]);

  // VAT included, like the returned value it is compared with (the server
  // prices replacements the same way).
  const replacementTotal = useMemo(
    () => {
      const vat = 1 + Number((invoice as any)?.taxRate || 0) / 100;
      // Each line rounded, as the server does, so the totals match to the fil.
      return round2(
        replacementItems.reduce(
          (acc, it) => acc + round2(Number(it.unitPrice || 0) * Number(it.quantity || 0) * vat),
          0,
        ),
      );
    },
    [replacementItems, invoice],
  );

  const priceDifference = round2(replacementTotal - totalValue);

  // ---------------------------------------------------------------- Validation
  function step1Valid() {
    return invoice != null || noInvoice;
  }
  function step2Valid() {
    if (itemsForBackend.length === 0) return false;
    if (requestNote.trim().length < 10) return false;
    if (noInvoice) {
      return itemsForBackend.every(
        (it) => it.variantId && it.productName && it.quantity > 0,
      );
    }
    return true;
  }
  function step3Valid() {
    if (returnType === 'customer_refund') {
      const sum = refundPlan.reduce((a, p) => a + Number(p.amount || 0), 0);
      return Math.abs(round2(sum) - round2(totalValue)) < 0.01 && refundPlan.length > 0;
    }
    if (returnType === 'customer_replace') {
      return replacementItems.length > 0;
    }
    return !!returnSupplier?.id; // supplier_return: no refund plan, but a supplier.
  }

  function next() {
    if (step === 0 && !step1Valid()) {
      toast.error('Select an invoice or choose "No invoice" to continue.');
      return;
    }
    if (step === 1) {
      if (itemsForBackend.length === 0) {
        toast.error('Select at least one item to return.');
        return;
      }
      if (requestNote.trim().length < 10) {
        toast.error('Please describe the reason in detail (at least 10 characters).');
        return;
      }
      if (noInvoice && !canApprove) {
        toast.error('No-invoice returns require a manager to file the request.');
        return;
      }
    }
    if (step === 2 && !step3Valid()) {
      if (returnType === 'customer_refund') {
        toast.error('Allocate the full refund amount across payment methods.');
      } else if (returnType === 'customer_replace') {
        toast.error('Pick at least one replacement product.');
      }
      return;
    }
    if (step === 2 && returnType === 'customer_replace' && priceDifference > 0
        && differencePayment.method === 'bank' && !differencePayment.bankAccountId) {
      toast.error('Choose the bank account the price difference is paid into.');
      return;
    }
    setStep((s) => Math.min(STEPS.length - 1, s + 1));
  }

  function back() {
    setStep((s) => Math.max(0, s - 1));
  }

  async function handleSubmit() {
    if (!step3Valid()) return;
    setSubmitting(true);
    try {
      let replacementPayload = null;
      if (returnType === 'customer_replace' && replacementItems.length > 0) {
        replacementPayload = {
          items: replacementItems.map((r) => ({
            variantId: r.variantId,
            productId: r.productId,
            productName: r.productName,
            quantity: Number(r.quantity),
          })),
          priceDifference: Math.abs(priceDifference),
          differenceDirection:
            priceDifference > 0
              ? 'customer_pays'
              : priceDifference < 0
                ? 'refund_to_customer'
                : 'none',
          // How the customer pays a positive difference (cash or a bank account).
          ...(priceDifference > 0 ? { differencePayment } : {}),
        };
      }

      let refundPayload = null;
      if (returnType === 'customer_refund') {
        refundPayload = refundPlan
          .filter((p) => Number(p.amount) > 0)
          .map((p: any) => ({
            method: p.method,
            amount: round2(p.amount),
            bankAccountId: p.method === 'bank' ? p.bankAccountId || null : null,
            notes: p.notes || null,
          }));
      } else if (
        returnType === 'customer_replace' &&
        priceDifference < 0
      ) {
        // Refund the excess to the customer — default to cash, manager can edit.
        refundPayload = [
          { method: 'cash', amount: Math.abs(priceDifference) },
        ];
      }

      const body = {
        returnType,
        // Naming the PO reverses its input VAT and caps the return at what it received.
        referenceType: noInvoice
          ? (returnType === 'supplier_return' && returnPoId ? 'purchase_order' : 'manual')
          : 'invoice',
        referenceId: noInvoice
          ? (returnType === 'supplier_return' ? returnPoId : null)
          : invoice?.id || null,
        customerId: invoice?.customerId || null,
        supplierId: returnType === 'supplier_return' ? returnSupplier?.id || null : null,
        noInvoiceReturn: !!noInvoice,
        approvedBy: noInvoice ? user?.id : null,
        reason,
        requestNote: requestNote.trim(),
        items: itemsForBackend,
        refundPlan: refundPayload,
        replacementPlan: replacementPayload,
      };

      const res = await createReturnRequest(body, createKey.current());
      toast.success(`Return request ${res.requestNumber} submitted.`);
      router.push(`/returns/requests/${res.id}`);
    } catch (err: any) {
      toast.error(err?.message || 'Failed to submit return request.');
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="p-8 max-w-5xl mx-auto">
      <PageHeader
        title="New return request"
        subtitle="Lookup the original transaction, capture the items, and review the refund or replacement plan."
      />

      <StepIndicator step={step} />

      <div className="mt-6 space-y-6">
        {step === 0 && (
          <LookupStep onSelect={handleSelectInvoice} onNoInvoice={handleNoInvoice} />
        )}
        {step === 1 && (
          <ItemsStep
            invoice={invoice}
            noInvoice={noInvoice}
            selectedItems={selectedItems}
            setSelectedItems={setSelectedItems}
            toggleItem={toggleItem}
            updateSelectedItem={updateSelectedItem}
            returnType={returnType}
            setReturnType={setReturnType}
            reason={reason}
            setReason={setReason}
            requestNote={requestNote}
            setRequestNote={setRequestNote}
            canApprove={canApprove}
          />
        )}
        {step === 2 && returnType === 'customer_refund' && (
          <RefundPlanStep
            total={totalValue}
            plan={refundPlan}
            setPlan={setRefundPlan}
          />
        )}
        {step === 2 && returnType === 'customer_replace' && (
          <ReplaceStep
            returnedItems={itemsForBackend}
            totalReturned={totalValue}
            replacementItems={replacementItems}
            setReplacementItems={setReplacementItems}
            priceDifference={priceDifference}
            replacementTotal={replacementTotal}
            differencePayment={differencePayment}
            setDifferencePayment={setDifferencePayment}
          />
        )}
        {step === 2 && returnType === 'supplier_return' && (
          <SupplierReturnPlanStep
            total={totalValue}
            supplier={returnSupplier}
            onSupplier={(s: any) => { setReturnSupplier(s); setReturnPoId(null); }}
            poId={returnPoId}
            onPo={setReturnPoId}
            canPickPo={!!noInvoice}
          />
        )}
        {step === 3 && (
          <ReviewStep
            invoice={invoice}
            noInvoice={noInvoice}
            items={itemsForBackend}
            returnType={returnType}
            reason={reason}
            requestNote={requestNote}
            refundPlan={refundPlan}
            replacementItems={replacementItems}
            totalValue={totalValue}
            priceDifference={priceDifference}
          />
        )}
      </div>

      <div className="mt-8 flex items-center justify-between">
        <Button
          variant="ghost"
          onClick={step === 0 ? () => router.push('/returns') : back}
          leftIcon={<ArrowLeft className="h-4 w-4" />}
        >
          {step === 0 ? 'Cancel' : 'Back'}
        </Button>
        {step < STEPS.length - 1 ? (
          <Button
            onClick={next}
            rightIcon={<ArrowRight className="h-4 w-4" />}
          >
            Next
          </Button>
        ) : (
          <Button
            onClick={handleSubmit}
            loading={submitting}
            disabled={submitting}
            rightIcon={<CheckCircle2 className="h-4 w-4" />}
          >
            Submit request
          </Button>
        )}
      </div>
    </div>
  );
}

function StepIndicator({ step }: { step: number }) {
  return (
    <div className="flex items-center gap-2">
      {STEPS.map((label, i) => {
        const active = i === step;
        const done = i < step;
        return (
          <div key={label} className="flex items-center gap-2 text-xs">
            <div
              className={`flex h-7 w-7 items-center justify-center rounded-full text-[0.6875rem] font-semibold ${
                active
                  ? 'bg-accent text-white'
                  : done
                    ? 'bg-success-light text-success'
                    : 'bg-surface-2 text-ink-muted'
              }`}
            >
              {done ? '✓' : i + 1}
            </div>
            <span
              className={`font-medium ${
                active ? 'text-ink' : done ? 'text-success' : 'text-ink-muted'
              }`}
            >
              {label}
            </span>
            {i < STEPS.length - 1 && (
              <ArrowRight className="h-3.5 w-3.5 text-ink-muted" />
            )}
          </div>
        );
      })}
    </div>
  );
}

function LookupStep({
  onSelect,
  onNoInvoice,
}: {
  onSelect: (inv: Invoice) => void;
  onNoInvoice: () => void;
}) {
  return (
    <div className="card p-6 space-y-6">
      <div>
        <h2 className="text-lg font-semibold text-ink">
          Find the original transaction
        </h2>
        <p className="text-sm text-ink-muted">
          Search by invoice number, customer, phone, serial number or product
          name. If the customer has no receipt, file a no-invoice return.
        </p>
      </div>
      <ReturnLookupSearch onSelect={onSelect} />
      <div className="flex items-center justify-between border-t border-border pt-4">
        <div className="text-sm text-ink-muted">
          No invoice on hand? Manager-only.
        </div>
        <Button variant="secondary" onClick={onNoInvoice}>
          File no-invoice return
        </Button>
      </div>
    </div>
  );
}

function ItemsStep({
  invoice,
  noInvoice,
  selectedItems,
  setSelectedItems,
  toggleItem,
  updateSelectedItem,
  returnType,
  setReturnType,
  reason,
  setReason,
  requestNote,
  setRequestNote,
  canApprove,
}: {
  invoice: Invoice | null;
  noInvoice: boolean;
  selectedItems: Record<string, SelectedItemEntry>;
  setSelectedItems: React.Dispatch<React.SetStateAction<Record<string, SelectedItemEntry>>>;
  toggleItem: (id: string) => void;
  updateSelectedItem: (id: string, patch: Partial<SelectedItemEntry>) => void;
  returnType: string;
  setReturnType: (v: string) => void;
  reason: string;
  setReason: (v: string) => void;
  requestNote: string;
  setRequestNote: (v: string) => void;
  canApprove: boolean;
}) {
  return (
    <div className="space-y-6">
      {invoice && (
        <div className="card p-5">
          <div className="flex flex-wrap items-baseline justify-between gap-3">
            <div>
              <div className="text-xs uppercase tracking-wide text-ink-muted">
                Original invoice
              </div>
              <div className="font-mono text-lg font-semibold text-ink">
                {invoice.invoiceNumber}
              </div>
              <div className="text-xs text-ink-muted">
                {formatDate(invoice.createdAt)} · {timeAgo(invoice.createdAt)}
              </div>
            </div>
            <div className="text-right">
              <div className="text-xs uppercase tracking-wide text-ink-muted">
                Customer
              </div>
              <div className="font-medium text-ink">
                {invoice.customerName || 'Walk-in customer'}
              </div>
              {invoice.customerPhone && (
                <div className="text-xs text-ink-muted">
                  {invoice.customerPhone}
                </div>
              )}
            </div>
            <div className="text-right">
              <div className="text-xs uppercase tracking-wide text-ink-muted">
                Invoice total
              </div>
              <div className="text-lg font-semibold text-ink">
                {formatCurrency(invoice.total)}
              </div>
            </div>
          </div>
        </div>
      )}

      {noInvoice && !canApprove && (
        <div className="rounded-xl border border-warning/30 bg-warning-light p-4 text-sm text-warning">
          <AlertTriangle className="mr-2 inline h-4 w-4" />
          Only managers can file no-invoice returns. Pass this to a manager.
        </div>
      )}

      <div className="card p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h3 className="text-sm font-semibold text-ink">Return type</h3>
          <div className="flex flex-wrap items-center gap-2">
            {[
              { value: 'customer_refund', label: 'Refund' },
              { value: 'customer_replace', label: 'Replacement' },
              // Needs supplier.view on the server too.
              ...(useAuthStore.getState().permissions.includes('supplier.view')
                ? [{ value: 'supplier_return', label: 'Supplier return' }]
                : []),
            ].map((opt) => (
              <button
                key={opt.value}
                type="button"
                onClick={() => setReturnType(opt.value)}
                className={`h-9 rounded-input px-3 text-sm font-medium border transition ${
                  returnType === opt.value
                    ? 'border-accent bg-accent-light text-accent'
                    : 'border-border bg-surface text-ink-muted hover:text-ink'
                }`}
              >
                {opt.label}
              </button>
            ))}
          </div>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <Select
            label="Reason"
            value={reason}
            onChange={(v: string) => setReason(v)}
            options={REASON_OPTIONS}
          />
        </div>

        <Textarea
          label="Request note"
          required
          hint="Required, minimum 10 characters. Be specific so the manager can review quickly."
          value={requestNote}
          onChange={(e: React.ChangeEvent<HTMLTextAreaElement>) => setRequestNote(e.target.value)}
          rows={3}
          placeholder="Describe what happened and why this should be returned…"
        />
      </div>

      <div className="card p-5">
        <h3 className="text-sm font-semibold text-ink mb-3">Items to return</h3>
        {noInvoice ? (
          <ManualItemsEditor
            items={selectedItems}
            setItems={setSelectedItems}
          />
        ) : invoice ? (
          <InvoiceItemsTable
            items={invoice.items || []}
            selectedItems={selectedItems}
            toggleItem={toggleItem}
            updateSelectedItem={updateSelectedItem}
          />
        ) : (
          <div className="text-sm text-ink-muted">No invoice selected.</div>
        )}
      </div>
    </div>
  );
}

function InvoiceItemsTable({
  items,
  selectedItems,
  toggleItem,
  updateSelectedItem,
}: {
  items: InvoiceItem[];
  selectedItems: Record<string, SelectedItemEntry>;
  toggleItem: (id: string) => void;
  updateSelectedItem: (id: string, patch: Partial<SelectedItemEntry>) => void;
}) {
  if (!items.length) {
    return <div className="text-sm text-ink-muted">This invoice has no items.</div>;
  }
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-sm">
        <thead className="text-left text-xs uppercase tracking-wide text-ink-muted">
          <tr>
            <th className="py-2 pr-3"></th>
            <th className="py-2 pr-3">Product</th>
            <th className="py-2 pr-3">Original qty</th>
            <th className="py-2 pr-3">Return qty</th>
            <th className="py-2 pr-3">Condition</th>
            <th className="py-2 pr-3">Unit price</th>
            <th className="py-2 pr-3">Total</th>
          </tr>
        </thead>
        <tbody>
          {items.map((it) => {
            const sel = selectedItems[it.id];
            const checked = !!sel;
            const maxQty = it.availableQty != null ? it.availableQty : it.quantity;
            const total =
              checked && sel.qty ? refundValueFor(it, Number(sel.qty)) : 0;
            return (
              <tr key={it.id} className="border-t border-border align-top">
                <td className="py-2 pr-3">
                  <input
                    type="checkbox"
                    checked={checked}
                    onChange={() => toggleItem(it.id)}
                    disabled={maxQty <= 0}
                  />
                </td>
                <td className="py-2 pr-3">
                  <div className="font-medium text-ink">{it.productName}</div>
                  {it.sku && (
                    <div className="text-xs text-ink-muted font-mono">{it.sku}</div>
                  )}
                  {it.serialNumber && (
                    <div className="text-xs text-ink-muted">
                      SN: <span className="font-mono">{it.serialNumber}</span>
                    </div>
                  )}
                  {maxQty <= 0 && (
                    <div className="mt-1 text-xs text-error">
                      Already covered by a return.
                    </div>
                  )}
                </td>
                <td className="py-2 pr-3 text-ink-muted">
                  {it.quantity} {it.unitLabel || ''}
                  {it.committedReturnQty != null && it.committedReturnQty > 0 && (
                    <div className="text-xs text-warning">
                      {it.committedReturnQty} on existing returns
                    </div>
                  )}
                </td>
                <td className="py-2 pr-3" style={{ minWidth: 120 }}>
                  <Input
                    type="number"
                    min="0"
                    step="0.01"
                    max={maxQty}
                    value={checked ? sel.qty : ''}
                    onChange={(e: React.ChangeEvent<HTMLInputElement>) =>
                      updateSelectedItem(it.id, { qty: e.target.value })
                    }
                    disabled={!checked}
                  />
                </td>
                <td className="py-2 pr-3" style={{ minWidth: 150 }}>
                  <Select
                    value={checked ? sel.condition : 'good'}
                    onChange={(v: string) =>
                      updateSelectedItem(it.id, { condition: v })
                    }
                    disabled={!checked}
                    options={[
                      { value: 'good', label: 'Good' },
                      { value: 'defective', label: 'Defective' },
                      { value: 'damaged', label: 'Damaged' },
                    ]}
                  />
                </td>
                <td className="py-2 pr-3 text-ink-muted">
                  {formatCurrency(it.refundableLineValue != null ? it.refundableLineValue / it.quantity : it.unitPrice)}
                </td>
                <td className="py-2 pr-3 font-medium">
                  {checked ? formatCurrency(total) : '—'}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function ManualItemsEditor({
  items,
  setItems,
}: {
  items: Record<string, SelectedItemEntry>;
  setItems: React.Dispatch<React.SetStateAction<Record<string, SelectedItemEntry>>>;
}) {
  const [searchQ, setSearchQ] = useState('');
  const [searchResults, setSearchResults] = useState<any[]>([]);
  const [searching, setSearching] = useState(false);

  useEffect(() => {
    let cancelled = false;
    if (!searchQ || searchQ.trim().length < 2) {
      setSearchResults([]);
      return undefined;
    }
    const t = setTimeout(async () => {
      setSearching(true);
      try {
        const data = await searchProducts(searchQ, 20);
        if (!cancelled) setSearchResults(data || []);
      } finally {
        if (!cancelled) setSearching(false);
      }
    }, 300);
    return () => {
      cancelled = true;
      clearTimeout(t);
    };
  }, [searchQ]);

  function addVariant(variant: any) {
    const variantId = variant.variantId || variant.id;
    const key = `manual-${variantId}`;
    setItems((prev) => ({
      ...prev,
      [key]: {
        qty: prev[key]?.qty || 1,
        condition: prev[key]?.condition || 'good',
        productId: variant.productId,
        variantId,
        productName: variant.productName || variant.name,
        unitPrice: Number(variant.sellingPrice || 0),
      },
    }));
    setSearchQ('');
    setSearchResults([]);
  }

  function removeRow(key: string) {
    setItems((prev) => {
      const next = { ...prev };
      delete next[key];
      return next;
    });
  }

  function update(key: string, patch: Partial<SelectedItemEntry>) {
    setItems((prev) => ({ ...prev, [key]: { ...prev[key], ...patch } }));
  }

  const rows = Object.entries(items);
  return (
    <div className="space-y-3">
      <Input
        placeholder="Search catalog products by name or SKU…"
        value={searchQ}
        onChange={(e: React.ChangeEvent<HTMLInputElement>) => setSearchQ(e.target.value)}
      />
      {searching && <div className="text-xs text-ink-muted">Searching…</div>}
      {searchResults.length > 0 && (
        <div className="space-y-1 rounded-lg border border-border bg-surface-2 p-2 max-h-60 overflow-y-auto">
          {searchResults.map((v) => (
            <button
              key={v.variantId || v.id}
              type="button"
              onClick={() => addVariant(v)}
              className="block w-full rounded-lg p-2 text-left text-sm hover:bg-surface"
            >
              <div className="font-medium text-ink">{v.productName || v.name}</div>
              <div className="text-xs text-ink-muted">
                {v.sku && `${v.sku} · `}
                {formatCurrency(v.sellingPrice || 0)}
              </div>
            </button>
          ))}
        </div>
      )}
      {rows.map(([key, row]) => (
        <div
          key={key}
          className="grid grid-cols-1 md:grid-cols-6 gap-2 rounded-lg bg-surface-2 p-3"
        >
          <div className="md:col-span-2 text-sm">
            <div className="font-medium text-ink">{row.productName}</div>
            <div className="text-xs text-ink-muted">
              Catalog price {formatCurrency(Number(row.unitPrice || 0))}
            </div>
          </div>
          <Input
            type="number"
            placeholder="Qty"
            value={row.qty || ''}
            onChange={(e: React.ChangeEvent<HTMLInputElement>) => update(key, { qty: e.target.value })}
          />
          <Select
            value={row.condition || 'good'}
            onChange={(v: string) => update(key, { condition: v })}
            options={[
              { value: 'good', label: 'Good' },
              { value: 'defective', label: 'Defective' },
              { value: 'damaged', label: 'Damaged' },
            ]}
          />
          <button
            type="button"
            onClick={() => removeRow(key)}
            className="inline-flex h-9 items-center justify-center rounded-input border border-border bg-surface text-ink-muted hover:text-error"
          >
            <Trash2 className="h-4 w-4" />
          </button>
        </div>
      ))}
      {!rows.length && (
        <p className="text-sm text-ink-muted">
          Search and add catalog products being returned without a receipt.
        </p>
      )}
    </div>
  );
}

function RefundPlanStep({
  total,
  plan,
  setPlan,
}: {
  total: number;
  plan: RefundPlanEntry[];
  setPlan: React.Dispatch<React.SetStateAction<RefundPlanEntry[]>>;
}) {
  function updateRow(idx: number, patch: Partial<RefundPlanEntry>) {
    setPlan((prev) => prev.map((p, i) => (i === idx ? { ...p, ...patch } : p)));
  }
  function removeRow(idx: number) {
    setPlan((prev) => prev.filter((_, i) => i !== idx));
  }
  function addRow(method: string) {
    const allocated = plan.reduce((acc, p) => acc + Number(p.amount || 0), 0);
    const remaining = Math.max(0, round2(total - allocated));
    setPlan((prev) => [...prev, { method, amount: remaining }]);
  }

  return (
    <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
      <div className="lg:col-span-2 card p-5 space-y-3">
        <h3 className="text-sm font-semibold text-ink">
          Refund split — {formatCurrency(total)} total
        </h3>
        <p className="text-sm text-ink-muted">
          Allocate the full refund across one or more methods. We suggest
          matching the original payment.
        </p>
        {plan.map((p, idx) => (
          <div
            key={idx}
            className="grid grid-cols-12 items-center gap-2 rounded-lg bg-surface-2 p-3"
          >
            <Select
              containerClassName="col-span-3"
              value={p.method}
              onChange={(v: string) => updateRow(idx, { method: v })}
              options={[
                { value: 'cash', label: 'Cash' },
                { value: 'bank', label: 'Bank transfer' },
                { value: 'credit', label: 'Reduce outstanding credit' },
              ]}
            />
            <Input
              containerClassName="col-span-3"
              type="number"
              step="0.01"
              value={p.amount}
              onChange={(e: React.ChangeEvent<HTMLInputElement>) => updateRow(idx, { amount: Number(e.target.value) })}
            />
            <Input
              containerClassName="col-span-5"
              placeholder="Notes (optional)"
              value={p.notes || ''}
              onChange={(e: React.ChangeEvent<HTMLInputElement>) => updateRow(idx, { notes: e.target.value })}
            />
            <button
              type="button"
              onClick={() => removeRow(idx)}
              className="col-span-1 inline-flex h-9 items-center justify-center rounded-input border border-border bg-surface text-ink-muted hover:text-error"
            >
              <Trash2 className="h-4 w-4" />
            </button>
          </div>
        ))}
        <div className="flex flex-wrap gap-2 pt-2">
          <Button variant="secondary" onClick={() => addRow('cash')}>
            + Cash
          </Button>
          <Button variant="secondary" onClick={() => addRow('bank')}>
            + Bank
          </Button>
          <Button variant="secondary" onClick={() => addRow('credit')}>
            + Reduce outstanding credit
          </Button>
        </div>
      </div>
      <RefundPreview plan={plan} total={total} />
    </div>
  );
}

function ReplaceStep({
  returnedItems,
  totalReturned,
  replacementItems,
  setReplacementItems,
  priceDifference,
  replacementTotal,
  differencePayment,
  setDifferencePayment,
}: {
  returnedItems: BackendItem[];
  totalReturned: number;
  replacementItems: ReplacementPlanItem[];
  setReplacementItems: React.Dispatch<React.SetStateAction<ReplacementPlanItem[]>>;
  priceDifference: number;
  replacementTotal: number;
  differencePayment: DifferencePayment;
  setDifferencePayment: React.Dispatch<React.SetStateAction<DifferencePayment>>;
}) {
  const bankAccounts = usePaymentBankAccounts();
  const [searchQ, setSearchQ] = useState('');
  const [searchResults, setSearchResults] = useState<any[]>([]);
  const [searching, setSearching] = useState(false);

  useEffect(() => {
    let cancelled = false;
    if (!searchQ || searchQ.trim().length < 2) {
      setSearchResults([]);
      return undefined;
    }
    const t = setTimeout(async () => {
      setSearching(true);
      try {
        const data = await searchProducts(searchQ, 20);
        if (!cancelled) setSearchResults(data || []);
      } finally {
        if (!cancelled) setSearching(false);
      }
    }, 300);
    return () => {
      cancelled = true;
      clearTimeout(t);
    };
  }, [searchQ]);

  function addVariant(variant: any) {
    setReplacementItems((prev) => [
      ...prev,
      {
        id: `${variant.variantId || variant.id}-${Date.now()}`,
        variantId: variant.variantId || variant.id,
        productId: variant.productId,
        productName: variant.productName || variant.name,
        sku: variant.sku,
        quantity: 1,
        unitPrice: Number(variant.sellingPrice || variant.unitPrice || 0),
      },
    ]);
    setSearchQ('');
    setSearchResults([]);
  }

  function update(id: string | undefined, patch: Partial<ReplacementPlanItem>) {
    setReplacementItems((prev) =>
      prev.map((p) => (p.id === id ? { ...p, ...patch } : p)),
    );
  }
  function remove(id: string | undefined) {
    setReplacementItems((prev) => prev.filter((p) => p.id !== id));
  }

  return (
    <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
      <div className="lg:col-span-2 space-y-4">
        <div className="card p-5">
          <h3 className="text-sm font-semibold text-ink mb-3">Returned items</h3>
          <ul className="space-y-1.5 text-sm">
            {returnedItems.map((it, idx) => (
              <li key={idx} className="flex justify-between">
                <span>
                  {it.productName}{' '}
                  <span className="text-ink-muted">× {it.quantity}</span>
                </span>
                <span className="font-medium">
                  {formatCurrency(
                    it.totalValue != null
                      ? it.totalValue
                      : Number(it.unitPrice) * Number(it.quantity),
                  )}
                </span>
              </li>
            ))}
          </ul>
          <div className="mt-3 border-t border-border pt-2 text-sm font-semibold flex justify-between">
            <span>Returned value</span>
            <span>{formatCurrency(totalReturned)}</span>
          </div>
        </div>

        <div className="card p-5 space-y-3">
          <h3 className="text-sm font-semibold text-ink">
            Pick replacement products
          </h3>
          <Input
            placeholder="Search products by name or SKU…"
            value={searchQ}
            onChange={(e: React.ChangeEvent<HTMLInputElement>) => setSearchQ(e.target.value)}
          />
          {searching && (
            <div className="text-xs text-ink-muted">Searching…</div>
          )}
          {searchResults.length > 0 && (
            <div className="space-y-1 rounded-lg border border-border bg-surface-2 p-2 max-h-60 overflow-y-auto">
              {searchResults.map((v) => (
                <button
                  key={v.variantId || v.id}
                  type="button"
                  onClick={() => addVariant(v)}
                  className="block w-full rounded-lg p-2 text-left text-sm hover:bg-surface"
                >
                  <div className="font-medium text-ink">
                    {v.productName || v.name}
                  </div>
                  <div className="text-xs text-ink-muted">
                    {v.sku && `${v.sku} · `}
                    {formatCurrency(v.sellingPrice || 0)}
                  </div>
                </button>
              ))}
            </div>
          )}

          {replacementItems.length > 0 && (
            <div className="space-y-2 mt-3">
              {replacementItems.map((row) => (
                <div
                  key={row.id}
                  className="grid grid-cols-12 items-center gap-2 rounded-lg bg-surface-2 p-3"
                >
                  <div className="col-span-5">
                    <div className="text-sm font-medium text-ink">
                      {row.productName}
                    </div>
                    {row.sku && (
                      <div className="text-xs text-ink-muted font-mono">
                        {row.sku}
                      </div>
                    )}
                  </div>
                  <Input
                    containerClassName="col-span-2"
                    type="number"
                    min="1"
                    value={row.quantity}
                    onChange={(e: React.ChangeEvent<HTMLInputElement>) => update(row.id, { quantity: Number(e.target.value) })}
                  />
                  <div className="col-span-3 text-sm text-ink-muted self-center">
                    {formatCurrency(Number(row.unitPrice || 0))}
                  </div>
                  <div className="col-span-1 text-sm text-right font-medium">
                    {formatCurrency(Number(row.quantity) * Number(row.unitPrice))}
                  </div>
                  <button
                    type="button"
                    onClick={() => remove(row.id)}
                    className="col-span-1 inline-flex h-9 items-center justify-center rounded-input border border-border bg-surface text-ink-muted hover:text-error"
                  >
                    <Trash2 className="h-4 w-4" />
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>

      <div className="space-y-4">
        <PriceDiffCalculator
          originalValue={totalReturned}
          replacementValue={replacementTotal}
        />
        {priceDifference < 0 && (
          <div className="rounded-xl border border-warning/30 bg-warning-light p-4 text-sm text-warning">
            The replacement is cheaper. {formatCurrency(Math.abs(priceDifference))}{' '}
            will be refunded to the customer in cash by default — the manager
            can override on review.
          </div>
        )}
        {priceDifference > 0 && (
          <div className="rounded-xl border border-accent/30 bg-accent-light p-4 text-sm text-accent">
            The customer pays an extra {formatCurrency(priceDifference)} — this
            will be charged when the manager approves the request.
          </div>
        )}
        {priceDifference > 0 && (
          <div className="space-y-2">
            <p className="text-sm font-medium text-ink">How the customer pays the difference</p>
            <div className="grid grid-cols-2 gap-2">
              {(['cash', 'bank'] as const).map((m) => (
                <button
                  key={m}
                  type="button"
                  onClick={() =>
                    setDifferencePayment(
                      m === 'cash'
                        ? { method: 'cash', bankAccountId: null }
                        : { method: 'bank', bankAccountId: defaultBankAccountId(bankAccounts) },
                    )
                  }
                  className={[
                    'rounded-input border px-3 py-2 text-sm transition',
                    differencePayment.method === m
                      ? 'border-accent bg-accent-light text-accent'
                      : 'border-border bg-surface text-ink hover:bg-surface-2',
                  ].join(' ')}
                >
                  {m === 'cash' ? 'Cash' : 'Card or bank transfer'}
                </button>
              ))}
            </div>
            {differencePayment.method === 'bank' && (
              <Select
                placeholder={bankAccounts.length ? 'Bank account' : 'No bank account set up'}
                value={differencePayment.bankAccountId || ''}
                onChange={(v) => setDifferencePayment({ method: 'bank', bankAccountId: v || null })}
                options={bankAccounts.map((a) => ({ value: a.id, label: `${a.bankName} · ${a.accountName}` }))}
              />
            )}
          </div>
        )}
      </div>
    </div>
  );
}

function SupplierReturnPlanStep({
  total, supplier, onSupplier, poId, onPo, canPickPo,
}: {
  total: number;
  supplier: any;
  onSupplier: (s: any) => void;
  poId: string | null;
  onPo: (id: string | null) => void;
  canPickPo: boolean;
}) {
  const [orders, setOrders] = useState<any[]>([]);
  useEffect(() => {
    if (!supplier?.id || !canPickPo) {
      setOrders([]);
      return undefined;
    }
    let live = true;
    getSupplierPurchaseOrders(supplier.id)
      .then((rows: any) => {
        if (live) setOrders((rows || []).filter((o: any) => ['received', 'partially_received'].includes(o.status)));
      })
      .catch(() => {});
    return () => { live = false; };
  }, [supplier?.id, canPickPo]);
  return (
    <div className="card p-5">
      <h3 className="text-sm font-semibold text-ink mb-2">Supplier return</h3>
      <div className="mb-3 space-y-3">
        <SupplierSelect label="Supplier" required value={supplier} onChange={onSupplier} />
        {orders.length > 0 && (
          <Select
            label="Purchase order (recommended)"
            value={poId || ''}
            onChange={(v: string) => onPo(v || null)}
            options={[
              { value: '', label: 'Not linked to an order' },
              ...orders.map((o: any) => ({ value: o.id, label: o.poNumber })),
            ]}
          />
        )}
      </div>
      <p className="text-sm text-ink-muted mb-3">
        Stock will be removed from inventory when the manager approves this
        request. The supplier's purchase order balance can be reconciled in the
        supplier profile once the credit note is issued.
      </p>
      <div className="rounded-lg bg-surface-2 p-3 text-sm flex justify-between">
        <span>Total value being returned</span>
        <span className="font-semibold">{formatCurrency(total)}</span>
      </div>
    </div>
  );
}

function ReviewStep({
  invoice,
  noInvoice,
  items,
  returnType,
  reason,
  requestNote,
  refundPlan,
  replacementItems,
  totalValue,
  priceDifference,
}: {
  invoice: Invoice | null;
  noInvoice: boolean;
  items: BackendItem[];
  returnType: string;
  reason: string;
  requestNote: string;
  refundPlan: RefundPlanEntry[];
  replacementItems: ReplacementPlanItem[];
  totalValue: number;
  priceDifference: number;
}) {
  return (
    <div className="space-y-4">
      <div className="card p-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <div className="text-xs uppercase tracking-wide text-ink-muted">
              Return type
            </div>
            <ReturnTypeBadge type={returnType} />
          </div>
          <div>
            <div className="text-xs uppercase tracking-wide text-ink-muted">
              Total value
            </div>
            <div className="text-xl font-semibold text-ink">
              {formatCurrency(totalValue)}
            </div>
          </div>
          <div>
            <div className="text-xs uppercase tracking-wide text-ink-muted">
              Reason
            </div>
            <div className="capitalize">{reason.replace(/_/g, ' ')}</div>
          </div>
          {invoice && (
            <div>
              <div className="text-xs uppercase tracking-wide text-ink-muted">
                Original invoice
              </div>
              <div className="font-mono">{invoice.invoiceNumber}</div>
            </div>
          )}
          {noInvoice && (
            <div className="rounded-lg bg-warning-light px-3 py-1.5 text-sm font-medium text-warning">
              No-invoice return
            </div>
          )}
        </div>
      </div>

      <div className="card p-5">
        <h3 className="text-sm font-semibold text-ink mb-3">Items</h3>
        <ul className="space-y-2 text-sm">
          {items.map((it, idx) => (
            <li key={idx} className="flex items-center justify-between border-b border-border pb-2 last:border-b-0">
              <div>
                <div className="font-medium text-ink">{it.productName}</div>
                <div className="flex items-center gap-2 text-xs text-ink-muted">
                  <span>
                    {it.quantity} {it.unitLabel || ''} @ {formatCurrency(it.unitPrice)}
                  </span>
                  <ConditionBadge condition={it.condition} size="sm" />
                  {it.serialNumber && (
                    <span className="font-mono">SN: {it.serialNumber}</span>
                  )}
                </div>
              </div>
              <div className="font-medium">
                {formatCurrency(
                  it.totalValue != null
                    ? it.totalValue
                    : Number(it.quantity) * Number(it.unitPrice),
                )}
              </div>
            </li>
          ))}
        </ul>
      </div>

      <div className="card p-5">
        <h3 className="text-sm font-semibold text-ink mb-2">Note for manager</h3>
        <p className="text-sm text-ink whitespace-pre-wrap">{requestNote}</p>
      </div>

      {returnType === 'customer_refund' && (
        <RefundPreview plan={refundPlan} total={totalValue} />
      )}
      {returnType === 'customer_replace' && (
        <div className="card p-5 space-y-3">
          <h3 className="text-sm font-semibold text-ink">Replacement plan</h3>
          <ul className="space-y-1.5 text-sm">
            {replacementItems.map((r) => (
              <li key={r.id} className="flex justify-between">
                <span>
                  {r.productName}{' '}
                  <span className="text-ink-muted">× {r.quantity}</span>
                </span>
                <span className="font-medium">
                  {formatCurrency(Number(r.quantity) * Number(r.unitPrice))}
                </span>
              </li>
            ))}
          </ul>
          <PriceDiffCalculator
            originalValue={totalValue}
            replacementValue={replacementItems.reduce(
              (acc, r) => acc + Number(r.quantity) * Number(r.unitPrice),
              0,
            )}
          />
          {priceDifference < 0 && (
            <div className="text-sm text-warning">
              {formatCurrency(Math.abs(priceDifference))} will be refunded in
              cash by default.
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function round2(n: number) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

export default function NewReturnRequestPage() {
  return (
    <RequirePermission permission="return.request">
      <NewReturnRequestPageContent />
    </RequirePermission>
  );
}
