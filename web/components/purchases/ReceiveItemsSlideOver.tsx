'use client';

import { useEffect, useMemo, useState } from 'react';
import SlideOver from '@/components/ui/SlideOver';
import Button from '@/components/ui/Button';
import { toast } from '@/store/toastStore';
import { receivePurchaseOrderItems } from '@/services/purchaseOrderService';
import { formatQty } from '@/lib/utils/format';
import { fileUrl } from '@/lib/config';
import type { PurchaseOrder } from './types';
import { useRequestKey } from '@/hooks/useRequestKey';

interface ReceiveRow {
  id?: number;
  productName: string;
  productImage?: string | null;
  sku?: string;
  unitLabel?: string | null;
  ordered: number;
  alreadyReceived: number;
  remaining: number;
  receive: number;
  // Expiry date of these goods, if they have one (YYYY-MM-DD).
  expiry: string;
}

interface ReceiveItemsSlideOverProps {
  open: boolean;
  onClose: () => void;
  po: PurchaseOrder | null;
  onReceived?: (updated: any) => void;
}

// Slide-over that lets a user receive (full or partial) the remaining quantity
// for each PO line. Defaults to the full remaining qty for convenience.
export default function ReceiveItemsSlideOver({
  open,
  onClose,
  po,
  onReceived,
}: ReceiveItemsSlideOverProps) {
  // One key per opening of the form: a retried submit can't record this twice.
  const requestKey = useRequestKey(open);
  const remaining = useMemo<ReceiveRow[]>(() => {
    if (!po || !po.items) return [];
    return po.items
      .filter((it) => Number(it.quantityRemaining) > 0.0001)
      .map((it) => ({
        id: it.id,
        productName: it.productName,
        productImage: it.productImage,
        sku: it.sku,
        unitLabel: it.unitLabel,
        ordered: Number(it.quantity),
        alreadyReceived: Number(it.quantityReceived || 0),
        remaining: Number(it.quantityRemaining),
        receive: Number(it.quantityRemaining),
        expiry: '',
      }));
  }, [po]);

  const [items, setItems] = useState<ReceiveRow[]>([]);
  const [saving, setSaving] = useState(false);
  // When the goods arrived: now unless changed (a delivery entered late).
  const [arrivedAt, setArrivedAt] = useState('');
  const [arrivalChanged, setArrivalChanged] = useState(false);
  const [deliveryNote, setDeliveryNote] = useState('');

  useEffect(() => {
    if (open) {
      setItems(remaining);
      setArrivedAt(localNow());
      setArrivalChanged(false);
      setDeliveryNote('');
    }
  }, [open, remaining]);

  function patch(idx: number, val: number) {
    setItems((prev) =>
      prev.map((it, i) =>
        i === idx ? { ...it, receive: clamp(val, 0, it.remaining) } : it,
      ),
    );
  }

  async function submit() {
    const payload = items
      .filter((it) => Number(it.receive) > 0)
      .map((it) => ({ id: it.id, quantityReceived: Number(it.receive), expiryDate: it.expiry || null }));
    if (!payload.length) {
      toast.error('Enter at least one quantity to receive.');
      return;
    }
    setSaving(true);
    try {
      const updated = await receivePurchaseOrderItems(po!.id, payload, requestKey.current(), {
        deliveredAt: arrivalChanged && arrivedAt ? new Date(arrivedAt).toISOString() : null,
        deliveryNote: deliveryNote.trim() || null,
      });
      toast.success('Stock updated. Movements logged.');
      onReceived?.(updated);
      onClose?.();
    } catch (err: any) {
      toast.error(err?.message || 'Failed to receive items.');
    } finally {
      setSaving(false);
    }
  }

  return (
    <SlideOver
      open={open}
      onClose={onClose}
      title={`Receive items · ${po?.poNumber || ''}`}
      subtitle="Confirm received quantities. Stock movements are written automatically."
      width="lg"
      footer={
        <>
          <Button variant="secondary" onClick={onClose} disabled={saving}>
            Cancel
          </Button>
          <Button onClick={submit} loading={saving}>
            Receive
          </Button>
        </>
      }
    >
      {items.length === 0 ? (
        <div className="rounded-card border border-border bg-surface-2 p-8 text-center text-sm text-ink-muted">
          Everything on this PO has already been received.
        </div>
      ) : (
        <div className="space-y-3">
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <label className="block text-sm">
              <span className="mb-1 block text-xs font-medium text-ink-muted">Arrived at</span>
              <input
                type="datetime-local"
                value={arrivedAt}
                max={localNow()}
                onChange={(e) => { setArrivedAt(e.target.value); setArrivalChanged(true); }}
                className="h-9 w-full rounded-input border border-border bg-surface px-2 text-sm focus:border-accent focus:outline-none"
              />
              <span className="mt-1 block text-[0.6875rem] text-ink-muted">Change it if the goods came earlier than now.</span>
            </label>
            <label className="block text-sm">
              <span className="mb-1 block text-xs font-medium text-ink-muted">Delivery note number</span>
              <input
                value={deliveryNote}
                maxLength={200}
                onChange={(e) => setDeliveryNote(e.target.value)}
                placeholder="Optional"
                className="h-9 w-full rounded-input border border-border bg-surface px-2 text-sm focus:border-accent focus:outline-none"
              />
            </label>
          </div>
          {items.map((it, idx) => (
            <div
              key={it.id}
              className="flex items-center gap-3 rounded-card border border-border bg-surface p-3"
            >
              <div className="h-10 w-10 rounded bg-surface-2 overflow-hidden flex items-center justify-center text-xs text-ink-muted shrink-0">
                {it.productImage ? (
                  <img
                    src={fileUrl(it.productImage)}
                    alt=""
                    className="h-full w-full object-cover"
                  />
                ) : (
                  '—'
                )}
              </div>
              <div className="min-w-0 flex-1">
                <div className="text-sm font-medium text-ink truncate">
                  {it.productName}
                </div>
                <div className="text-xs text-ink-muted truncate">
                  SKU: {it.sku} · Ordered {formatQty(it.ordered)} · Already received{' '}
                  {formatQty(it.alreadyReceived)} ·{' '}
                  <span className="text-accent">
                    Remaining {formatQty(it.remaining)}
                  </span>
                </div>
              </div>
              <div className="flex items-center gap-2 shrink-0">
                <input
                  type="date"
                  value={it.expiry}
                  aria-label={`Expiry date for ${it.productName}`}
                  title="Expiry date (optional)"
                  onChange={(e) => setItems((prev) => prev.map((x, i) => (i === idx ? { ...x, expiry: e.target.value } : x)))}
                  className="w-36 h-9 rounded-input border border-border bg-surface px-2 text-xs text-ink-muted focus:border-accent focus:outline-none"
                />
                <input
                  type="number"
                  step="0.01"
                  min={0}
                  max={it.remaining}
                  value={it.receive}
                  onChange={(e) => patch(idx, Number(e.target.value))}
                  className="w-24 h-9 rounded-input border border-border bg-surface px-2 text-right text-sm focus:border-accent focus:outline-none"
                />
                <span className="text-xs text-ink-muted">{it.unitLabel}</span>
              </div>
            </div>
          ))}
        </div>
      )}
    </SlideOver>
  );
}

// Now, as a datetime-local value in this PC's time.
function localNow() {
  const d = new Date();
  d.setSeconds(0, 0);
  return new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
}

function clamp(n: number, min: number, max: number) {
  if (!Number.isFinite(n)) return 0;
  return Math.max(min, Math.min(max, n));
}
