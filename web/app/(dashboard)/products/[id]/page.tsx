'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import CostBatchesTable from '@/components/inventory/CostBatchesTable';
import ProductLifecycleTab from '@/components/products/ProductLifecycleTab';
import Link from 'next/link';
import { useParams, usePathname, useRouter, useSearchParams } from 'next/navigation';
import {
  ArrowLeft,
  History as HistoryIcon,
  Image as ImageIcon,
  Layers,
  Package,
  Pencil,
  Plus,
  ShieldAlert,
  Trash2,
  Warehouse,
  Activity,
} from 'lucide-react';
import PageHeader from '@/components/ui/PageHeader';
import AuditLogButton from '@/components/audit/AuditLogButton';
import Button from '@/components/ui/Button';
import Input from '@/components/ui/Input';
import Tabs from '@/components/ui/Tabs';
import Badge, { StatusBadge } from '@/components/ui/Badge';
import BarcodeDisplay from '@/components/ui/BarcodeDisplay';
import StockBadge from '@/components/ui/StockBadge';
import Skeleton from '@/components/ui/skeleton';
import ConfirmDialog from '@/components/ui/ConfirmDialog';
import PermissionGate from '@/components/ui/PermissionGate';
import VariantMatrix from '@/components/ui/VariantMatrix';
import ImageUpload from '@/components/ui/ImageUpload';
import type { UploadOptions } from '@/services/http';
import RequirePermission from '@/components/guards/RequirePermission';
import ProductEditSlideOver from '@/components/products/ProductEditSlideOver';
import VariantFormSlideOver from '@/components/products/VariantFormSlideOver';
import {
  deleteProductImage,
  getProduct,
  getProductHistory,
  uploadProductImage,
} from '@/services/productService';
import { deleteVariant } from '@/services/variantService';
import { getCategoryAttributes } from '@/services/categoryService';
import { getProductWarrantyStats } from '@/services/warrantyService';
import {
  getPricingRestriction,
  upsertPricingRestriction,
  type PricingRestrictionPayload,
} from '@/services/pricingRestrictionService';
import { useProductStore } from '@/store/productStore';
import { useAuthStore } from '@/store/authStore';
import { onProductUpdate } from '@/store/socketStore';
import { toast } from '@/store/toastStore';
import { fileUrl } from '@/lib/config';
import { formatDateTime } from '@/lib/utils/format';

function ProductDetailPageContent() {
  const { id } = useParams<{ id: string }>();
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const hasPermission = useAuthStore((s) => s.hasPermission);
  const canEdit = hasPermission('product.edit');
  const canDelete = hasPermission('product.delete');
  const canViewCost = hasPermission('product.view_cost');
  const canManagePricingRestrictions = hasPermission('product.manage_pricing_restrictions');

  const tree = useProductStore((s) => s.categoriesTree);
  const fetchCategories = useProductStore((s) => s.fetchCategories);
  const refreshStore = useProductStore((s) => s.refreshAll);

  const [product, setProduct] = useState<any>(null);
  const [categoryAttributes, setCategoryAttributes] = useState<any[]>([]);
  const [tab, setTab] = useState('overview');
  const [loading, setLoading] = useState(true);

  const [editOpen, setEditOpen] = useState(false);
  const [variantFormOpen, setVariantFormOpen] = useState(false);
  const [editingVariant, setEditingVariant] = useState<any>(null);
  const [confirmDelVariant, setConfirmDelVariant] = useState<any>(null);
  const [history, setHistory] = useState<any[]>([]);
  const [historyLoading, setHistoryLoading] = useState(false);

  const fetch = useCallback(async () => {
    setLoading(true);
    try {
      const data = await getProduct(id);
      setProduct(data);
      if (data?.categoryId) {
        try {
          const attrs = await getCategoryAttributes(data.categoryId);
          setCategoryAttributes(attrs || []);
        } catch (_err) {
          setCategoryAttributes([]);
        }
      } else {
        setCategoryAttributes([]);
      }
    } catch (err: any) {
      if (err?.code === 'RESOURCE_NOT_FOUND') {
        toast.error('Product not found.');
        router.push('/products');
      } else {
        toast.error(err?.message || 'Failed to load product');
      }
    } finally {
      setLoading(false);
    }
  }, [id, router]);

  useEffect(() => {
    fetchCategories();
  }, [fetchCategories]);

  useEffect(() => {
    fetch();
  }, [fetch]);

  // ?edit=1 in URL opens the edit slide-over (used by the Edit button in the list).
  useEffect(() => {
    if (searchParams.get('edit') === '1' && canEdit) {
      setEditOpen(true);
      const next = new URLSearchParams(searchParams.toString());
      next.delete('edit');
      const qs = next.toString();
      router.replace(qs ? `${pathname}?${qs}` : pathname);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [searchParams, canEdit]);

  // Realtime refresh when the same product is updated elsewhere.
  useEffect(() => {
    const off = onProductUpdate((payload: any) => {
      if (payload?.id === id) {
        fetch();
        if (tab === 'history') loadHistory();
      }
    });
    return off;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id, tab]);

  const loadHistory = useCallback(async () => {
    setHistoryLoading(true);
    try {
      const data = await getProductHistory(id);
      setHistory(data || []);
    } catch (err: any) {
      toast.error(err?.message || 'Could not load history.');
    } finally {
      setHistoryLoading(false);
    }
  }, [id]);

  useEffect(() => {
    if (tab === 'history') loadHistory();
  }, [tab, loadHistory]);

  const tabItems = useMemo(() => {
    const items = [{ value: 'overview', label: 'Overview', icon: <Package size={14} /> }];
    if (product?.hasVariants) {
      items.push({
        value: 'variants',
        label: 'Variants',
        icon: <Layers size={14} />,
        count: product.variants?.length || 0,
      } as any);
    }
    items.push({ value: 'stock', label: 'Stock', icon: <Warehouse size={14} /> });
    items.push({ value: 'lifecycle', label: 'Lifecycle', icon: <Activity size={14} /> });
    items.push({ value: 'pricing', label: 'Pricing', icon: <ShieldAlert size={14} /> });
    items.push({ value: 'history', label: 'History', icon: <HistoryIcon size={14} /> });
    return items;
  }, [product]);

  // The dropzone row shows progress, success and failure, so no toast here.
  async function uploadImage(file: File, opts?: UploadOptions) {
    const updated = await uploadProductImage(id, file, opts);
    setProduct(updated);
    refreshStore();
  }

  async function removeImage() {
    try {
      await deleteProductImage(id);
      setProduct((p: any) => (p ? { ...p, imagePath: null } : p));
      toast.success('Image removed.');
    } catch (err: any) {
      toast.error(err?.message || 'Could not remove image.');
    }
  }

  async function confirmDeleteVariant() {
    if (!confirmDelVariant) return;
    try {
      await deleteVariant(id, confirmDelVariant.id);
      toast.success('Variant removed.');
      setConfirmDelVariant(null);
      fetch();
    } catch (err: any) {
      toast.error(err?.message || 'Could not delete variant.');
    }
  }

  if (loading || !product) {
    return (
      <div className="card p-5">
        <Skeleton lines={6} />
      </div>
    );
  }

  const variants = product.variants || [];
  const totalStock = variants.reduce((a: number, v: any) => a + Number(v.stockQty || 0), 0);
  const totalQuarantine = variants.reduce(
    (a: number, v: any) => a + Number(v.quarantineQty || 0),
    0,
  );
  const stockValue = canViewCost
    ? variants.reduce(
        (a: number, v: any) => a + Number(v.stockQty || 0) * Number(v.costPrice || 0),
        0,
      )
    : null;

  return (
    <div>
      <div className="mb-4">
        <Link href="/products">
          <Button variant="ghost" size="sm" leftIcon={<ArrowLeft size={14} />}>
            Back to products
          </Button>
        </Link>
      </div>

      <PageHeader
        title={
          <span className="inline-flex items-center gap-3">
            {product.name}
            <StatusBadge active={product.isActive} />
            {product.hasVariants && <Badge tone="accent">Variants</Badge>}
          </span>
        }
        subtitle={product.categoryPath || '—'}
        action={
          <>
            <AuditLogButton entityType="product" entityId={product.id} recordLabel={product.name} />
            <PermissionGate permission="product.edit">
              <Button leftIcon={<Pencil size={14} />} onClick={() => setEditOpen(true)}>
                Edit product
              </Button>
            </PermissionGate>
          </>
        }
      />

      {/* Hero card */}
      <div className="card p-5 mb-4">
        <div className="grid grid-cols-1 md:grid-cols-[180px_1fr] gap-5">
          <div className="flex flex-col items-center">
            {product.imagePath ? (
              <img
                src={fileUrl(product.imagePath)}
                alt={product.name}
                className="h-44 w-44 rounded-card object-cover border border-border bg-surface-2"
              />
            ) : (
              <div className="h-44 w-44 rounded-card bg-surface-2 border border-border flex flex-col items-center justify-center text-ink-muted">
                <ImageIcon size={24} />
                <span className="text-xs mt-1">No image</span>
              </div>
            )}
          </div>
          <div className="grid grid-cols-2 lg:grid-cols-3 gap-x-6 gap-y-3 text-sm">
            <Field label="Brand">{product.brand || '—'}</Field>
            <Field label="Sold by">
              {product.soldBy}
              <span className="text-ink-muted"> · {product.unitLabel}</span>
            </Field>
            <Field label="Warranty">
              {product.defaultWarrantyMonths
                ? `${product.defaultWarrantyMonths} months`
                : '—'}
            </Field>
            <Field label="Reorder threshold">
              {product.reorderThreshold !== null
                ? Number(product.reorderThreshold).toFixed(2)
                : '—'}
            </Field>
            <Field label="Total stock">
              <StockBadge
                qty={totalStock}
                threshold={product.reorderThreshold}
                unitLabel={product.unitLabel}
              />
            </Field>
            <Field label="Variants">{variants.length}</Field>
          </div>
        </div>
      </div>

      <Tabs items={tabItems} value={tab} onChange={setTab} className="mb-4" />

      {tab === 'overview' && (
        <OverviewTab
          product={product}
          variant={variants[0]}
          canEdit={canEdit}
          canViewCost={canViewCost}
          onUploadImage={uploadImage}
          onRemoveImage={removeImage}
        />
      )}

      {tab === 'variants' && product.hasVariants && (
        <VariantsTab
          product={product}
          variants={variants}
          attributes={categoryAttributes}
          canViewCost={canViewCost}
          canEdit={canEdit}
          canDelete={canDelete}
          onAdd={() => {
            setEditingVariant(null);
            setVariantFormOpen(true);
          }}
          onEdit={(v: any) => {
            setEditingVariant(v);
            setVariantFormOpen(true);
          }}
          onDelete={(v: any) => setConfirmDelVariant(v)}
        />
      )}

      {tab === 'stock' && (
        <StockTab
          product={product}
          variants={variants}
          totalStock={totalStock}
          totalQuarantine={totalQuarantine}
          stockValue={stockValue}
          canViewCost={canViewCost}
        />
      )}

      {tab === 'lifecycle' && product?.id && (
        <ProductLifecycleTab productId={product.id} unitLabel={product.unitLabel} />
      )}
      {tab === 'pricing' && (
        <PricingTab productId={product.id} canManage={canManagePricingRestrictions} />
      )}

      {tab === 'history' && <HistoryTab loading={historyLoading} entries={history} />}

      <ProductEditSlideOver
        open={editOpen}
        onClose={() => setEditOpen(false)}
        product={product}
        tree={tree}
        onSaved={() => {
          fetch();
          refreshStore();
        }}
      />

      <VariantFormSlideOver
        open={variantFormOpen}
        onClose={() => setVariantFormOpen(false)}
        product={product}
        attributes={categoryAttributes}
        initialValue={editingVariant}
        showCost={canViewCost}
        onSaved={fetch}
      />

      <ConfirmDialog
        open={!!confirmDelVariant}
        onClose={() => setConfirmDelVariant(null)}
        title={`Remove variant ${confirmDelVariant?.sku}?`}
        description="The variant will be deactivated and hidden from the POS. Existing sales history is preserved."
        confirmLabel="Remove variant"
        variant="danger"
        onConfirm={confirmDeleteVariant}
      />
    </div>
  );
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div>
      <p className="text-xs uppercase tracking-wide text-ink-muted">{label}</p>
      <div className="text-sm text-ink mt-0.5">{children}</div>
    </div>
  );
}

function OverviewTab({
  product,
  variant,
  canEdit,
  canViewCost,
  onUploadImage,
  onRemoveImage,
}: {
  product: any;
  variant: any;
  canEdit: boolean;
  canViewCost: boolean;
  onUploadImage: (file: File, opts?: UploadOptions) => Promise<void>;
  onRemoveImage: () => Promise<void>;
}) {
  return (
    <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
      <div className="card p-5 lg:col-span-2 space-y-4">
        <h3 className="text-sm font-semibold text-ink">Description</h3>
        {product.description ? (
          <p className="text-sm text-ink-muted whitespace-pre-line">
            {product.description}
          </p>
        ) : (
          <p className="text-sm text-ink-muted/70 italic">No description provided.</p>
        )}

        {!product.hasVariants && variant && (
          <>
            <hr className="border-border" />
            <h3 className="text-sm font-semibold text-ink">Pricing & identifiers</h3>
            <dl className="grid grid-cols-2 md:grid-cols-3 gap-3 text-sm">
              <Field label="SKU">
                <code className="font-mono text-xs">{variant.sku}</code>
              </Field>
              <Field label="Barcode">
                <BarcodeDisplay
                  value={variant.internalBarcode || variant.barcode}
                  label={product.name}
                  size="sm"
                />
              </Field>
              {variant.supplierBarcode && (
                <Field label="Supplier barcode">
                  <code className="font-mono text-xs">{variant.supplierBarcode}</code>
                </Field>
              )}
              <Field label="Selling price">
                <span className="font-semibold text-ink">
                  {Number(variant.sellingPrice || 0).toFixed(2)} AED
                </span>
              </Field>
              {canViewCost && (
                <Field label="Cost price">
                  {Number(variant.costPrice || 0).toFixed(2)} AED
                </Field>
              )}
              <Field label="Stock">
                <StockBadge
                  qty={variant.stockQty}
                  threshold={variant.reorderThreshold || product.reorderThreshold}
                  unitLabel={product.unitLabel}
                />
              </Field>
            </dl>
          </>
        )}
      </div>

      <div className="card p-5 space-y-4">
        <div>
          <h3 className="text-sm font-semibold text-ink mb-3">Image</h3>
          <ImageUpload
            label={null}
            value={product.imagePath}
            onUpload={canEdit ? onUploadImage : undefined}
            onRemove={canEdit ? onRemoveImage : undefined}
            disabled={!canEdit}
          />
        </div>
        <ProductWarrantyStats productId={product.id} />
      </div>
    </div>
  );
}

function ProductWarrantyStats({ productId }: { productId: number }) {
  const [stats, setStats] = useState<any>(null);
  useEffect(() => {
    let cancelled = false;
    getProductWarrantyStats(productId)
      .then((s: any) => {
        if (!cancelled) setStats(s);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [productId]);
  if (!stats) return null;
  const claimRateTone =
    stats.claimRatePct >= 10
      ? 'text-error'
      : stats.claimRatePct >= 5
        ? 'text-warning'
        : 'text-success';
  return (
    <div>
      <h3 className="text-sm font-semibold text-ink mb-3">Warranty insights</h3>
      <div className="grid grid-cols-2 gap-2 text-sm">
        <WarrantyStat label="Active warranties" value={stats.activeCount} />
        <WarrantyStat label="Total claims" value={stats.totalClaims} />
        <WarrantyStat label="Open claims" value={stats.openClaims} tone="warning" />
        <WarrantyStat
          label="Claim rate"
          value={`${stats.claimRatePct}%`}
          tone={
            stats.claimRatePct >= 10
              ? 'error'
              : stats.claimRatePct >= 5
                ? 'warning'
                : 'success'
          }
        />
      </div>
      {stats.mostRecentReason && (
        <div className="mt-3 text-xs text-ink-muted">
          <div className="uppercase tracking-wider text-[0.625rem] mb-0.5">
            Last reported issue
          </div>
          <div className={`line-clamp-2 ${claimRateTone}`}>{stats.mostRecentReason}</div>
        </div>
      )}
    </div>
  );
}

function WarrantyStat({
  label,
  value,
  tone = 'neutral',
}: {
  label: string;
  value: any;
  tone?: 'neutral' | 'success' | 'warning' | 'error';
}) {
  const toneClass =
    tone === 'success'
      ? 'text-success'
      : tone === 'warning'
        ? 'text-warning'
        : tone === 'error'
          ? 'text-error'
          : 'text-ink';
  return (
    <div className="rounded-input border border-border bg-surface-2 p-3">
      <div className="text-[0.6875rem] uppercase tracking-wider text-ink-muted">{label}</div>
      <div className={`text-lg font-semibold ${toneClass}`}>{value || 0}</div>
    </div>
  );
}

function VariantsTab({
  product,
  variants,
  attributes,
  canViewCost,
  canEdit,
  canDelete,
  onAdd,
  onEdit,
  onDelete,
}: {
  product: any;
  variants: any[];
  attributes: any[];
  canViewCost: boolean;
  canEdit: boolean;
  canDelete: boolean;
  onAdd: () => void;
  onEdit: (v: any) => void;
  onDelete: (v: any) => void;
}) {
  return (
    <div>
      <div className="mb-3 flex items-center justify-between">
        <p className="text-sm text-ink-muted">
          {variants.length} active variant{variants.length === 1 ? '' : 's'}
        </p>
        <PermissionGate permission="product.create">
          <Button leftIcon={<Plus size={14} />} onClick={onAdd}>
            Add variant
          </Button>
        </PermissionGate>
      </div>
      <VariantMatrix
        variants={variants}
        attributes={attributes}
        unitLabel={product.unitLabel}
        showCost={canViewCost}
        onEdit={canEdit ? onEdit : undefined}
        onDelete={canDelete ? onDelete : undefined}
      />
    </div>
  );
}

function StockTab({
  product,
  variants,
  totalStock,
  totalQuarantine,
  stockValue,
  canViewCost,
}: {
  product: any;
  variants: any[];
  totalStock: number;
  totalQuarantine: number;
  stockValue: number | null;
  canViewCost: boolean;
}) {
  return (
    <div>
      <div className="grid grid-cols-1 md:grid-cols-3 gap-3 mb-4">
        <Stat label="Total in stock">
          <span className="text-2xl font-semibold text-ink">
            {formatQty(totalStock)}{' '}
            <span className="text-sm font-normal text-ink-muted">{product.unitLabel}</span>
          </span>
        </Stat>
        <Stat label="Quarantined">
          <span className="text-2xl font-semibold text-ink">
            {formatQty(totalQuarantine)}{' '}
            <span className="text-sm font-normal text-ink-muted">{product.unitLabel}</span>
          </span>
        </Stat>
        <Stat label="Reorder threshold">
          <span className="text-2xl font-semibold text-ink">
            {product.reorderThreshold ? formatQty(product.reorderThreshold) : '—'}
          </span>
        </Stat>
      </div>

      {canViewCost && stockValue !== null && (
        <div className="card p-5 mb-4 flex items-center justify-between">
          <div>
            <p className="text-xs uppercase tracking-wide text-ink-muted">
              Stock value at cost
            </p>
            <p className="text-xl font-semibold text-ink mt-0.5">
              {stockValue.toFixed(2)} AED
            </p>
          </div>
          <p className="text-xs text-ink-muted max-w-xs text-right">
            Stock-on-hand × cost price across all variants.
          </p>
        </div>
      )}

      <div className="card overflow-hidden">
        <table className="w-full text-sm">
          <thead className="bg-surface-2 text-ink-muted">
            <tr>
              <th className="px-4 py-3 text-left text-xs font-semibold uppercase tracking-wide">
                Variant
              </th>
              <th className="px-4 py-3 text-left text-xs font-semibold uppercase tracking-wide">
                Barcode
              </th>
              <th className="px-4 py-3 text-right text-xs font-semibold uppercase tracking-wide">
                Stock
              </th>
              <th className="px-4 py-3 text-right text-xs font-semibold uppercase tracking-wide">
                Quarantine
              </th>
              <th className="px-4 py-3 text-right text-xs font-semibold uppercase tracking-wide">
                Reorder
              </th>
              {canViewCost && (
                <th className="px-4 py-3 text-right text-xs font-semibold uppercase tracking-wide">
                  Value (cost)
                </th>
              )}
            </tr>
          </thead>
          <tbody>
            {variants.length === 0 && (
              <tr>
                <td
                  colSpan={canViewCost ? 6 : 5}
                  className="px-4 py-10 text-center text-ink-muted"
                >
                  No variants.
                </td>
              </tr>
            )}
            {variants.map((v: any) => {
              const value = canViewCost
                ? Number(v.stockQty || 0) * Number(v.costPrice || 0)
                : null;
              return (
                <tr key={v.id} className="border-t border-border">
                  <td className="px-4 py-3">
                    <code className="font-mono text-xs text-ink">{v.sku}</code>
                    <div className="text-xs text-ink-muted">
                      {(v.attributes || []).map((a: any) => a.value).join(' · ') || '—'}
                    </div>
                  </td>
                  <td className="px-4 py-3">
                    <BarcodeDisplay value={v.internalBarcode || v.barcode} size="sm" />
                  </td>
                  <td className="px-4 py-3 text-right">
                    <StockBadge
                      qty={v.stockQty}
                      threshold={v.reorderThreshold || product.reorderThreshold}
                      unitLabel={product.unitLabel}
                    />
                  </td>
                  <td className="px-4 py-3 text-right text-ink-muted">
                    {formatQty(v.quarantineQty)}
                  </td>
                  <td className="px-4 py-3 text-right text-ink-muted">
                    {v.reorderThreshold != null ? formatQty(v.reorderThreshold) : '—'}
                  </td>
                  {canViewCost && (
                    <td className="px-4 py-3 text-right text-ink">
                      {value !== null ? value.toFixed(2) : '—'}
                    </td>
                  )}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      <h3 className="mt-6 mb-2 text-sm font-semibold text-ink">Cost batches</h3>
      <p className="mb-2 text-xs text-ink-muted">
        Stock is grouped by the unit cost it was bought at. Receipts at a cost a variant already has join that group.
      </p>
      <div className="space-y-3">
        {variants.map((v: any) => (
          <div key={v.id} className="card overflow-hidden">
            <div className="border-b border-border bg-surface-2 px-4 py-2 text-xs">
              <code className="font-mono text-ink">{v.sku}</code>
              {(v.attributes || []).length > 0 && (
                <span className="ml-2 text-ink-muted">
                  {(v.attributes || []).map((a: any) => a.value).join(' · ')}
                </span>
              )}
            </div>
            <CostBatchesTable variantId={v.id} unitLabel={product.unitLabel || ''} />
          </div>
        ))}
      </div>

      <p className="mt-3 text-xs text-ink-muted">
        Stock adjustments and quarantine workflows are managed in the Stock module (Phase 3).
      </p>
    </div>
  );
}

type RestrictionKey = keyof PricingRestrictionPayload;

const RESTRICTION_OPTIONS: { key: RestrictionKey; label: string; unit: string; max?: number; hint: string }[] = [
  { key: 'minPrice', label: 'Minimum price', unit: 'AED', hint: 'The final price (after any discount) can never go below this.' },
  { key: 'maxDiscountPercent', label: 'Max discount %', unit: '%', max: 100, hint: 'No line for this product can be discounted more than this percent off catalog price.' },
  { key: 'maxDiscountAmount', label: 'Max discount amount', unit: 'AED', hint: 'No line for this product can be discounted more than this AED amount off catalog price, per unit.' },
];

type RestrictionForm = Record<RestrictionKey, { enabled: boolean; value: string }>;

function toForm(data: any): RestrictionForm {
  const entry = (v: any) => ({ enabled: v != null, value: v != null ? String(v) : '' });
  return {
    minPrice: entry(data?.minPrice),
    maxDiscountPercent: entry(data?.maxDiscountPercent),
    maxDiscountAmount: entry(data?.maxDiscountAmount),
  };
}

// Any combination of the three rules may be enabled; the server enforces all
// enabled rules together (invoiceService.replaceItems and applyEditRequest).
// This UI is convenience/reflection only.
function PricingTab({ productId, canManage }: { productId: string; canManage: boolean }) {
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [form, setForm] = useState<RestrictionForm>(() => toForm(null));

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    getPricingRestriction(productId)
      .then((data: any) => {
        if (!cancelled) setForm(toForm(data));
      })
      .catch((err: any) => toast.error(err?.message || 'Could not load pricing restriction.'))
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [productId]);

  function update(key: RestrictionKey, patch: Partial<RestrictionForm[RestrictionKey]>) {
    setForm((f) => ({ ...f, [key]: { ...f[key], ...patch } }));
  }

  async function handleSave() {
    const payload: PricingRestrictionPayload = { minPrice: null, maxDiscountPercent: null, maxDiscountAmount: null };
    for (const opt of RESTRICTION_OPTIONS) {
      const entry = form[opt.key];
      if (!entry.enabled) continue;
      const num = Number(entry.value);
      if (entry.value.trim() === '' || !Number.isFinite(num) || num < 0 || (opt.max != null && num > opt.max)) {
        toast.error(
          opt.max != null
            ? `${opt.label} must be between 0 and ${opt.max}.`
            : `${opt.label} must be 0 or more.`,
        );
        return;
      }
      payload[opt.key] = num;
    }
    setSaving(true);
    try {
      const saved = await upsertPricingRestriction(productId, payload);
      setForm(toForm(saved));
      toast.success(saved ? 'Pricing restrictions saved.' : 'Pricing restrictions removed.');
    } catch (err: any) {
      toast.error(err?.message || 'Could not save pricing restrictions.');
    } finally {
      setSaving(false);
    }
  }

  if (loading) {
    return (
      <div className="card p-5">
        <Skeleton lines={4} />
      </div>
    );
  }

  return (
    <div className="card p-5 max-w-xl space-y-4">
      <div>
        <h3 className="text-sm font-semibold text-ink">Pricing restrictions</h3>
        <p className="text-xs text-ink-muted mt-0.5">
          Enable any combination — every enabled rule must pass. Enforced server-side on every
          sale, draft edit and edit-request approval for this product; the POS only reflects it
          for cashiers, it can&apos;t be bypassed from there. Untick all to remove restrictions.
        </p>
      </div>

      <div className="space-y-2">
        {RESTRICTION_OPTIONS.map((opt) => {
          const entry = form[opt.key];
          return (
            <div key={opt.key} className="space-y-1">
              <label className="flex items-center gap-2 text-sm">
                <input
                  type="checkbox"
                  checked={entry.enabled}
                  onChange={(e) => update(opt.key, { enabled: e.target.checked })}
                  disabled={!canManage}
                />
                {opt.label}
              </label>
              {entry.enabled && (
                <div className="pl-6 flex items-center gap-2">
                  <Input
                    type="number"
                    min={0}
                    max={opt.max}
                    step="0.01"
                    value={entry.value}
                    onChange={(e: any) => update(opt.key, { value: e.target.value })}
                    disabled={!canManage}
                    className="w-32"
                    placeholder={opt.unit}
                  />
                  <span className="text-xs text-ink-muted">{opt.unit}</span>
                  <span className="text-xs text-ink-muted">{opt.hint}</span>
                </div>
              )}
            </div>
          );
        })}
      </div>

      {canManage ? (
        <Button onClick={handleSave} disabled={saving}>
          {saving ? 'Saving…' : 'Save'}
        </Button>
      ) : (
        <p className="text-xs text-ink-muted">
          You don&apos;t have permission to change pricing restrictions.
        </p>
      )}
    </div>
  );
}

function Stat({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="card p-4">
      <p className="text-xs uppercase tracking-wide text-ink-muted">{label}</p>
      <div className="mt-1">{children}</div>
    </div>
  );
}

function HistoryTab({ loading, entries }: { loading: boolean; entries: any[] }) {
  if (loading) {
    return (
      <div className="card p-5">
        <Skeleton lines={4} />
      </div>
    );
  }
  if (!entries.length) {
    return (
      <div className="card p-10 text-center text-ink-muted text-sm">No history yet.</div>
    );
  }
  return (
    <div className="card overflow-hidden">
      <ul className="divide-y divide-border">
        {entries.map((e) => (
          <li key={e.id} className="p-4">
            <div className="flex items-start gap-3">
              <Badge tone={toneForAction(e.action)} size="sm">
                {e.action}
              </Badge>
              <div className="min-w-0 flex-1">
                <p className="text-sm text-ink">
                  <span className="font-medium">{e.performedByUsername || 'system'}</span>{' '}
                  · {formatDateTime(e.timestamp)}
                </p>
                {e.notes && <p className="text-xs text-ink-muted mt-1">{e.notes}</p>}
                {(e.oldValue || e.newValue) && (
                  <details className="mt-2 text-xs text-ink-muted">
                    <summary className="cursor-pointer hover:text-ink">Show diff</summary>
                    <div className="mt-2 grid grid-cols-1 md:grid-cols-2 gap-3">
                      {e.oldValue && (
                        <div>
                          <p className="font-semibold text-ink-muted mb-1">Before</p>
                          <pre className="rounded-md bg-surface-2 p-2 overflow-x-auto text-[0.6875rem]">
                            {JSON.stringify(e.oldValue, null, 2)}
                          </pre>
                        </div>
                      )}
                      {e.newValue && (
                        <div>
                          <p className="font-semibold text-ink-muted mb-1">After</p>
                          <pre className="rounded-md bg-surface-2 p-2 overflow-x-auto text-[0.6875rem]">
                            {JSON.stringify(e.newValue, null, 2)}
                          </pre>
                        </div>
                      )}
                    </div>
                  </details>
                )}
              </div>
            </div>
          </li>
        ))}
      </ul>
    </div>
  );
}

function toneForAction(action: string): 'muted' | 'success' | 'error' | 'accent' | 'warning' {
  if (!action) return 'muted';
  if (action.endsWith('.created')) return 'success';
  if (action.endsWith('.deleted')) return 'error';
  if (action.includes('image')) return 'accent';
  return 'warning';
}

function formatQty(n: any) {
  const num = Number(n || 0);
  if (Number.isInteger(num)) return String(num);
  return num.toFixed(2).replace(/\.?0+$/, '');
}

export default function ProductDetailPage() {
  return (
    <RequirePermission permission="product.view">
      <ProductDetailPageContent />
    </RequirePermission>
  );
}
