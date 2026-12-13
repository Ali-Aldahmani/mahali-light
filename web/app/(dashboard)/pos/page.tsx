'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { recordLostSale } from '@/services/storeDataService';
import {
  Banknote,
  CheckCircle2,
  Package,
  PackagePlus,
  Search,
  ShoppingCart,
  Tag,
  UserPlus,
  X,
} from 'lucide-react';
import Button from '@/components/ui/Button';
import NumberField from '@/components/ui/number-field/NumberField';
import AnimatedNumber from '@/components/ui/animated-number/AnimatedNumber';
import Input from '@/components/ui/Input';
import CustomerSelect from '@/components/ui/CustomerSelect';
import InvoiceTotalsBlock from '@/components/ui/InvoiceTotalsBlock';
import SplitPaymentBuilder from '@/components/ui/SplitPaymentBuilder';
import PrintButton from '@/components/ui/PrintButton';
import DownloadPDFButton from '@/components/ui/DownloadPDFButton';
import CashierModeEntry from '@/components/pos/CashierModeEntry';
import POSProductCard from '@/components/pos/POSProductCard';
import POSVariantSelector from '@/components/pos/POSVariantSelector';
import POSItemContextMenu from '@/components/pos/POSItemContextMenu';
import POSQuickAddStockModal from '@/components/pos/POSQuickAddStockModal';
import POSQuickMakePOModal from '@/components/pos/POSQuickMakePOModal';
import POSQuickEditModal from '@/components/pos/POSQuickEditModal';
import CartItem from '@/components/pos/CartItem';
import AddCustomItemModal from '@/components/pos/AddCustomItemModal';
import CustomerFormSlideOver from '@/components/customers/CustomerFormSlideOver';
import QuickAddProductModal from '@/components/pos/QuickAddProductModal';
import SerialNumberInput from '@/components/ui/SerialNumberInput';
import PermissionGate from '@/components/ui/PermissionGate';
import RequirePermission from '@/components/guards/RequirePermission';
import { useDebouncedValue } from '@/hooks/useDebouncedValue';
import { useBarcodeListener } from '@/hooks/useBarcodeListener';
import { usePosStore } from '@/store/posStore';
import { useInvoiceStore } from '@/store/invoiceStore';
import { useSocketStore, onStockUpdate, onPrintRequest } from '@/store/socketStore';
import { printReceipt } from '@/services/printService';
import { toast } from '@/store/toastStore';
import { searchProducts } from '@/services/productService';
import { listCategoriesFlat } from '@/services/categoryService';
import {
  prepareCheckout,
  submitSale,
  checkoutErrorMessage,
  isConnectionError,
  resolveSaleOutcome,
  SALE_CHECKING_MESSAGE,
  SALE_NOT_COMPLETED_MESSAGE,
  SALE_UNKNOWN_MESSAGE,
} from '@/lib/pos/checkout';
import { formatCurrency } from '@/lib/utils/format';
import { useAppSettingsStore } from '@/store/appSettingsStore';
import { useAuthStore } from '@/store/authStore';
import Skeleton from '@/components/ui/skeleton';
import { stockShortfall } from '@/lib/pos/stockGuard';
import { findExactCodeMatch } from '@/lib/cashier/barcode';

export default function POSPage() {
  return (
    <RequirePermission permission="invoice.create">
      <POSPageContent />
    </RequirePermission>
  );
}

function POSPageContent() {
  const cart = usePosStore((s) => s.cart);
  const selectedCustomer = usePosStore((s) => s.selectedCustomer);
  const payments = usePosStore((s) => s.payments);
  const invoiceDiscount = usePosStore((s) => s.invoiceDiscount);
  const pcIdentifier = usePosStore((s) => s.pcIdentifier);
  const isOffline = usePosStore((s) => s.isOffline);

  const setCustomer = usePosStore((s) => s.setCustomer);
  const addToCart = usePosStore((s) => s.addToCart);
  const addCustomItem = usePosStore((s) => s.addCustomItem);
  const updateQty = usePosStore((s) => s.updateQty);
  const setLineDiscount = usePosStore((s) => s.setLineDiscount);
  const setSerial = usePosStore((s) => s.setSerial);
  const removeFromCart = usePosStore((s) => s.removeFromCart);
  const setInvoiceDiscount = usePosStore((s) => s.setInvoiceDiscount);
  const addPayment = usePosStore((s) => s.addPayment);
  const updatePayment = usePosStore((s) => s.updatePayment);
  const removePayment = usePosStore((s) => s.removePayment);
  const clearCart = usePosStore((s) => s.clearCart);
  const setTaxRate = usePosStore((s) => s.setTaxRate);
  const fetchPublicSettings = useAppSettingsStore((s) => s.fetchPublic);
  const publicSettings = useAppSettingsStore((s) => s.publicSettings);

  const totals = usePosStore((s) => s.calculateTotals());

  // ---- Stock guard -------------------------------------------------------
  // The cart never asks for more than is on the shelf (same rule as Cashier
  // Mode). The server refuses an over-stock sale at checkout anyway; this
  // stops it at the counter. Custom lines and stores that allow negative
  // stock are exempt.
  const allowNegativeStock = !!publicSettings?.pos_allow_negative_stock;

  const addWithinStock = useCallback(
    (variant: any, qty: any = 1) => {
      const amount = Number(qty) || 1;
      const existing = usePosStore.getState().cart.find((i) => i.variantId === variant?.variantId);
      const stock = Number(variant?.stockQty ?? existing?.stockQty ?? 0);
      const requested = (existing ? Number(existing.quantity) : 0) + amount;
      const short = stockShortfall({ name: variant.productName, unit: variant.unitLabel, stock, requested, allowNegative: allowNegativeStock });
      if (short) {
        toast.error(short);
        return false;
      }
      addToCart(variant, amount);
      return true;
    },
    [addToCart, allowNegativeStock],
  );

  const setQtyWithinStock = useCallback(
    (variantId: any, qty: any) => {
      const line = usePosStore.getState().cart.find((i) => i.variantId === variantId);
      if (!line) return;
      const stock = Number(line.stockQty);
      const short = stockShortfall({ name: line.productName, unit: line.unitLabel, stock, requested: Number(qty), allowNegative: allowNegativeStock, isCustom: line.isCustom });
      if (short) {
        toast.error(short);
        // Settle on what's available instead of keeping an impossible number.
        updateQty(variantId, Math.max(stock, 0));
        return;
      }
      updateQty(variantId, qty);
    },
    [updateQty, allowNegativeStock],
  );

  // A cart saved before this check (or before the settings loaded) can hold
  // more than is in stock; bring those lines down once the rule is known.
  useEffect(() => {
    if (!publicSettings || allowNegativeStock) return;
    for (const line of usePosStore.getState().cart) {
      const stock = Number(line.stockQty);
      const short = stockShortfall({ name: line.productName, unit: line.unitLabel, stock, requested: Number(line.quantity), isCustom: line.isCustom });
      if (short) {
        updateQty(line.variantId, Math.max(stock, 0));
        toast.warning(`${short} The cart was adjusted.`);
      }
    }
    // Runs when the setting becomes known, not on every cart change.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [publicSettings, allowNegativeStock]);

  useEffect(() => {
    fetchPublicSettings().catch(() => {});
  }, [fetchPublicSettings]);

  useEffect(() => {
    if (!publicSettings) return;
    const rate = publicSettings.vat_enabled
      ? Number(publicSettings.vat_rate ?? 5)
      : 0;
    setTaxRate(Number.isFinite(rate) ? rate : 0);
  }, [publicSettings, setTaxRate]);

  const refreshInvoiceSummary = useInvoiceStore((s) => s.refreshSummary);

  // Server connectivity → offline flag.
  const isConnected = useSocketStore((s) => s.isConnected);
  useEffect(() => {
    usePosStore.getState().setOffline(!isConnected);
  }, [isConnected]);

  // ---- Product browser state -------------------------------------------
  const [search, setSearch] = useState('');
  const debouncedSearch = useDebouncedValue(search, 250);
  const [products, setProducts] = useState<any[]>([]);
  const [loading, setLoading] = useState(false);
  const [categories, setCategories] = useState<any[]>([]);
  const [activeCategoryId, setActiveCategoryId] = useState<string | number | null>(null);
  const fetchSeq = useRef(0);

  // ---- Variant selector ------------------------------------------------
  const [variantSelector, setVariantSelector] = useState<any>(null);

  // ---- Confirm modal + success ----------------------------------------
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [success, setSuccess] = useState<any>(null);
  const [customerFormOpen, setCustomerFormOpen] = useState(false);
  const [productFormOpen, setProductFormOpen] = useState(false);

  // ---- Right-click context menu & quick actions -----------------------
  const [contextMenu, setContextMenu] = useState<{
    x: number;
    y: number;
    variant: any;
  } | null>(null);
  const [quickActionModal, setQuickActionModal] = useState<{
    type: 'stock' | 'po' | 'edit';
    variant: any;
  } | null>(null);

  // Fetch categories once.
  useEffect(() => {
    listCategoriesFlat()
      .then((rows: any) => setCategories(rows || []))
      .catch(() => {});
  }, []);

  // Fetch products (search + category).
  async function fetchProducts() {
    const seq = ++fetchSeq.current;
    setLoading(true);
    try {
      const data = await searchProducts(debouncedSearch.trim(), 60, {
        categoryId: activeCategoryId || undefined,
      });
      if (seq !== fetchSeq.current) return;
      setProducts(data || []);
    } catch (_e) {
      if (seq === fetchSeq.current) setProducts([]);
    } finally {
      if (seq === fetchSeq.current) setLoading(false);
    }
  }

  useEffect(() => {
    fetchProducts();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [debouncedSearch, activeCategoryId]);

  // Refresh stock when a stock_updated event fires elsewhere. Through a ref,
  // so the refresh uses the current search and category: the listener used to
  // keep the first render's fetchProducts, and a sale on another till
  // replaced a cashier's search results with the unfiltered list
  // (engineering audit F-FE-02). Same pattern as CashierTerminal.
  const fetchProductsRef = useRef(fetchProducts);
  fetchProductsRef.current = fetchProducts;
  useEffect(() => {
    let throttle: ReturnType<typeof setTimeout> | null = null;
    const off = onStockUpdate(() => {
      if (throttle) return;
      throttle = setTimeout(() => {
        throttle = null;
        fetchProductsRef.current();
      }, 800);
    });
    return () => {
      off();
      if (throttle) clearTimeout(throttle);
    };
  }, []);

  // Auto-print receipt if the operator has enabled the option AND this PC
  // matches the one that confirmed the sale. The server broadcasts
  // `print_receipt_requested` after invoice confirmation when the setting is
  // on, so we honour it here on the originating terminal only.
  useEffect(() => {
    return onPrintRequest((payload: any) => {
      if (payload.kind !== 'receipt') return;
      if (payload.pcIdentifier && pcIdentifier && payload.pcIdentifier !== pcIdentifier) {
        return;
      }
      printReceipt(payload.invoiceId, { silent: true }).catch(() => {});
    });
  }, [pcIdentifier]);

  // Barcode scanner integration. On scan, look up the code via the search
  // endpoint and add the product whose code matches exactly. An unknown code
  // adds nothing: it used to fall back to the first fuzzy search result and
  // could put the wrong product on the sale (engineering audit F-FE-03).
  // We also clear the manual search box so the cashier isn't surprised by an
  // unrelated typed query.
  const onScan = useCallback(async (code: string) => {
    if (!code) return;
    setSearch('');
    try {
      const matches = await searchProducts(code, 5);
      const exact = findExactCodeMatch(matches || [], code);
      if (!exact) {
        toast.warning(`No product found for barcode ${code}.`);
        return;
      }
      if (addWithinStock(exact, 1)) toast.success(`Added ${exact.productName} to cart.`);
    } catch (_e) {
      toast.error('Could not look up scanned code.');
    }
  }, [addWithinStock]);

  useBarcodeListener(onScan, {
    enabled:
      !confirmOpen &&
      !success &&
      !customerFormOpen &&
      !productFormOpen &&
      !quickActionModal,
  });

  function handleProductContextMenu(e: any, variant: any) {
    setContextMenu({
      x: e.clientX,
      y: e.clientY,
      variant,
    });
  }

  // A customer wanted an item that's out of stock: recorded as a lost sale,
  // so a later forecast doesn't read the empty shelf as no demand.
  function handleOutOfStock(variant: any) {
    if (!variant?.variantId) return;
    recordLostSale({ variantId: variant.variantId, source: 'till_out_of_stock' })
      .then(() => toast.info(`${variant.productName} is out of stock. Noted that a customer wanted it.`))
      .catch(() => toast.error(`${variant.productName} is out of stock.`));
  }

  function handleProductClick(variant: any) {
    const siblings = products.filter(
      (v) => v.productId === variant.productId,
    );
    if (siblings.length <= 1 && (!variant.attributes || variant.attributes.length === 0)) {
      addWithinStock(variant, 1);
      return;
    }
    setVariantSelector(variant);
  }

  // ---- Submission ------------------------------------------------------
  async function submitInvoice() {
    if (!totals.items.length) return;
    const prep = prepareCheckout({ totals, cart, payments, customer: selectedCustomer });
    if (prep.ok === false) {
      toast.error(prep.message);
      return;
    }
    setSubmitting(true);
    const checkoutId = usePosStore.getState().checkoutId;
    const finishSale = (invoiceId: string, confirmed: any) => {
      setSuccess({
        invoiceId,
        invoiceNumber: confirmed.invoice.invoiceNumber,
        total: confirmed.invoice.total,
        amountPaid: confirmed.invoice.amountPaid,
        balanceDue: confirmed.invoice.balanceDue,
        customerName: selectedCustomer?.name || null,
        warranties: confirmed.warranties || [],
      });
      setConfirmOpen(false);
      clearCart();
      refreshInvoiceSummary?.();
    };
    try {
      const { invoiceId, confirmed } = await submitSale({
        draft: {
          items: totals.items,
          customerId: selectedCustomer?.id || null,
          pcIdentifier,
          notes: usePosStore.getState().notes || null,
          invoiceDiscount,
          checkoutId,
        },
        allocations: prep.allocations,
        draftInvoiceId: usePosStore.getState().draftInvoiceId,
        draftUpdatedAt: usePosStore.getState().draftUpdatedAt,
        onDraftSaved: (id, number, updatedAt) => usePosStore.getState().setDraftInvoice(id, number, updatedAt),
      });
      finishSale(invoiceId, confirmed);
    } catch (err: any) {
      if (!isConnectionError(err)) {
        toast.error(checkoutErrorMessage(err));
        return;
      }
      // The answer was lost, not necessarily the sale: ask the server.
      toast.info(SALE_CHECKING_MESSAGE);
      const outcome = await resolveSaleOutcome(checkoutId);
      if (outcome.kind === 'completed') finishSale(outcome.invoiceId, outcome.confirmed);
      else if (outcome.kind === 'not_completed') toast.error(SALE_NOT_COMPLETED_MESSAGE);
      else toast.error(SALE_UNKNOWN_MESSAGE);
    } finally {
      setSubmitting(false);
    }
  }

  // ---- Layout ----------------------------------------------------------
  return (
    <div className="-mx-8 -my-6 h-[calc(100vh-3.5rem)] flex">
      <ProductBrowser
        search={search}
        onSearchChange={setSearch}
        loading={loading}
        products={products}
        categories={categories}
        activeCategoryId={activeCategoryId}
        onCategoryChange={setActiveCategoryId}
        onProductClick={handleProductClick}
        onOutOfStock={handleOutOfStock}
        onProductContextMenu={handleProductContextMenu}
        isOffline={isOffline}
      />

      <CartPanel
        cart={cart}
        totals={totals}
        invoiceDiscount={invoiceDiscount}
        selectedCustomer={selectedCustomer}
        onCustomerChange={setCustomer}
        onQtyChange={setQtyWithinStock}
        allowNegativeStock={allowNegativeStock}
        onDiscountChange={setLineDiscount}
        onSerialChange={(variantId: any, value: any, status: any) =>
          setSerial(variantId, value, status)
        }
        onRemove={removeFromCart}
        onInvoiceDiscountChange={setInvoiceDiscount}
        onClearCart={clearCart}
        onConfirmPay={() => setConfirmOpen(true)}
        onAddCustomItem={addCustomItem}
        onNewCustomer={() => setCustomerFormOpen(true)}
        onNewProduct={() => setProductFormOpen(true)}
      />

      <QuickAddProductModal
        open={productFormOpen}
        onClose={() => setProductFormOpen(false)}
        onRefreshProducts={fetchProducts}
        onAddToCart={(v) => addWithinStock(v, 1)}
      />

      <CustomerFormSlideOver
        open={customerFormOpen}
        onClose={() => setCustomerFormOpen(false)}
        customer={null}
        onSaved={(saved) => setCustomer(saved)}
      />

      <POSVariantSelector
        open={!!variantSelector}
        onClose={() => setVariantSelector(null)}
        variant={variantSelector}
        siblings={products}
        onAdd={(v: any, qty: any) => addWithinStock(v, qty)}
      />

      <POSItemContextMenu
        open={!!contextMenu}
        x={contextMenu?.x || 0}
        y={contextMenu?.y || 0}
        variant={contextMenu?.variant || null}
        onClose={() => setContextMenu(null)}
        onQuickAddStock={(v) => setQuickActionModal({ type: 'stock', variant: v })}
        onQuickMakePO={(v) => setQuickActionModal({ type: 'po', variant: v })}
        onQuickEdit={(v) => setQuickActionModal({ type: 'edit', variant: v })}
      />

      <POSQuickAddStockModal
        open={quickActionModal?.type === 'stock'}
        variant={quickActionModal?.variant || null}
        onClose={() => setQuickActionModal(null)}
        onSuccess={fetchProducts}
      />

      <POSQuickMakePOModal
        open={quickActionModal?.type === 'po'}
        variant={quickActionModal?.variant || null}
        onClose={() => setQuickActionModal(null)}
        onSuccess={fetchProducts}
      />

      <POSQuickEditModal
        open={quickActionModal?.type === 'edit'}
        variant={quickActionModal?.variant || null}
        onClose={() => setQuickActionModal(null)}
        onSuccess={fetchProducts}
      />

      {confirmOpen && (
        <ConfirmPayModal
          totals={totals}
          customer={selectedCustomer}
          payments={payments}
          onAddPayment={(method: any, amount: any) => addPayment(method, amount)}
          onUpdatePayment={updatePayment}
          onRemovePayment={removePayment}
          submitting={submitting}
          onCancel={() => setConfirmOpen(false)}
          onConfirm={submitInvoice}
        />
      )}

      {success && (
        <SuccessScreen
          success={success}
          onNewSale={() => setSuccess(null)}
        />
      )}
    </div>
  );
}

// ============== Product browser =========================================

function ProductBrowser({
  search,
  onSearchChange,
  loading,
  products,
  categories,
  activeCategoryId,
  onCategoryChange,
  onProductClick,
  onOutOfStock,
  onProductContextMenu,
  isOffline,
}: {
  search: string;
  onSearchChange: (v: string) => void;
  loading: boolean;
  products: any[];
  categories: any[];
  activeCategoryId: string | number | null;
  onCategoryChange: (id: string | number | null) => void;
  onProductClick: (variant: any) => void;
  onOutOfStock?: (variant: any) => void;
  onProductContextMenu?: (e: any, variant: any) => void;
  isOffline: boolean;
}) {
  const visibleCats = useMemo(
    () => categories.filter((c) => !c.parentId || c.parentId === null),
    [categories],
  );

  return (
    <div className="flex-1 min-w-0 flex flex-col border-r border-border bg-bg">
      <div className="px-6 pt-5 pb-3 space-y-3 border-b border-border bg-surface">
        <div className="flex items-center gap-3">
          <div className="flex-1 min-w-0">
            <Input
              autoFocus
              placeholder="Search by name, SKU, barcode, or attribute…"
              leftIcon={<Search className="h-4 w-4" />}
              value={search}
              onChange={(e: any) => onSearchChange(e.target.value)}
            />
          </div>
          {isOffline && (
            <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-warning-light text-warning text-xs font-medium">
              <span className="h-2 w-2 rounded-full bg-warning" />
              Offline mode
            </span>
          )}
          <CashierModeEntry />
        </div>

        <div className="flex items-center gap-1 overflow-x-auto -mx-1 px-1 pb-1">
          <CategoryPill
            label="All"
            active={!activeCategoryId}
            onClick={() => onCategoryChange(null)}
          />
          {visibleCats.map((c) => (
            <CategoryPill
              key={c.id}
              label={c.name}
              active={activeCategoryId === c.id}
              onClick={() => onCategoryChange(c.id)}
            />
          ))}
        </div>
      </div>

      <div className="flex-1 overflow-y-auto px-6 py-4">
        {loading ? (
          <div className="rounded-card border border-border bg-surface p-5">
            <Skeleton lines={6} label="Loading products" />
          </div>
        ) : products.length === 0 ? (
          <div className="rounded-card border border-dashed border-border bg-surface-2 p-10 text-center">
            <Package className="h-8 w-8 mx-auto text-ink-muted" />
            <div className="text-sm text-ink-muted mt-2">
              No products found. Try a different search or scan a barcode.
            </div>
          </div>
        ) : (
          <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 2xl:grid-cols-5 gap-3">
            {products.map((v) => (
              <POSProductCard
                key={v.variantId}
                variant={v}
                onClick={onProductClick}
                onOutOfStock={onOutOfStock}
                onContextMenu={onProductContextMenu}
              />
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

function CategoryPill({
  label,
  active,
  onClick,
}: {
  label: string;
  active: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={[
        'inline-flex items-center gap-1.5 rounded-full px-3 py-1.5 text-xs font-medium border whitespace-nowrap transition',
        active
          ? 'bg-accent-light text-accent border-accent'
          : 'bg-surface text-ink border-border hover:bg-surface-2',
      ].join(' ')}
    >
      <Tag className="h-3 w-3" />
      {label}
    </button>
  );
}

// ============== Cart panel ==============================================

function CartPanel({
  cart,
  totals,
  invoiceDiscount,
  selectedCustomer,
  onCustomerChange,
  onQtyChange,
  allowNegativeStock = false,
  onDiscountChange,
  onSerialChange,
  onRemove,
  onInvoiceDiscountChange,
  onClearCart,
  onConfirmPay,
  onAddCustomItem,
  onNewCustomer,
  onNewProduct,
}: {
  cart: any[];
  totals: any;
  invoiceDiscount: number;
  selectedCustomer: any;
  onCustomerChange: (c: any) => void;
  onQtyChange: (variantId: any, qty: any) => void;
  allowNegativeStock?: boolean;
  onDiscountChange: (variantId: any, patch: any) => void;
  onSerialChange: (variantId: any, value: any, status: any) => void;
  onRemove: (variantId: any) => void;
  onInvoiceDiscountChange: (amount: any) => void;
  onClearCart: () => void;
  onConfirmPay: () => void;
  onAddCustomItem: (item: any) => void;
  onNewCustomer: () => void;
  onNewProduct: () => void;
}) {
  const [customItemOpen, setCustomItemOpen] = useState(false);
  const showCustomerQuick = useAuthStore((s) => s.permissions.includes('customer.create'));
  const showProductQuick = useAuthStore((s) => s.permissions.includes('product.create'));
  const showQuickActions = showCustomerQuick || showProductQuick;

  return (
    <div className="w-[400px] shrink-0 bg-surface flex flex-col">
      <div className="px-4 pt-4 pb-3 border-b border-border space-y-3">
        {showQuickActions && (
          <div className="rounded-card border border-accent/30 bg-accent-light/40 p-2.5 space-y-2">
            <div className="text-[0.6875rem] font-semibold uppercase tracking-wide text-accent px-0.5">
              Quick add
            </div>
            <div
              className={`grid gap-2 ${
                showCustomerQuick && showProductQuick ? 'grid-cols-2' : 'grid-cols-1'
              }`}
            >
              {showCustomerQuick && (
                <Button
                  type="button"
                  variant="primary"
                  size="sm"
                  className="w-full shadow-sm"
                  leftIcon={<UserPlus className="h-4 w-4" />}
                  onClick={onNewCustomer}
                >
                  Customer
                </Button>
              )}
              {showProductQuick && (
                <Button
                  type="button"
                  variant="primary"
                  size="sm"
                  className="w-full shadow-sm"
                  leftIcon={<PackagePlus className="h-4 w-4" />}
                  onClick={onNewProduct}
                >
                  Product
                </Button>
              )}
            </div>
          </div>
        )}
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2 text-ink font-semibold">
            <ShoppingCart className="h-4 w-4" />
            Order
          </div>
          <div className="flex items-center gap-3">
            <PermissionGate permission="invoice.custom_item">
              <button
                type="button"
                onClick={() => setCustomItemOpen(true)}
                className="text-xs text-accent hover:text-accent-hover inline-flex items-center gap-1"
              >
                <Tag className="h-3 w-3" /> Custom item
              </button>
            </PermissionGate>
            {cart.length > 0 && (
              <button
                type="button"
                onClick={onClearCart}
                className="text-xs text-ink-muted hover:text-error inline-flex items-center gap-1"
              >
                <X className="h-3 w-3" /> Clear
              </button>
            )}
          </div>
        </div>
        <CustomerSelect
          label={null}
          value={selectedCustomer}
          onChange={onCustomerChange}
          placeholder="Search customer by name or phone"
          showBalance
        />
      </div>

      <AddCustomItemModal
        open={customItemOpen}
        onClose={() => setCustomItemOpen(false)}
        onAdd={onAddCustomItem}
      />

      <div className="flex-1 overflow-y-auto px-4 py-3 space-y-2">
        {cart.length === 0 ? (
          <div className="rounded-card border border-dashed border-border bg-surface-2 p-6 text-center">
            <ShoppingCart className="h-7 w-7 mx-auto text-ink-muted" />
            <div className="text-sm text-ink-muted mt-2">
              Cart is empty — add products from the grid or scan a barcode.
            </div>
          </div>
        ) : (
          cart.map((it) => (
            <div key={it.variantId} className="space-y-1.5">
              <CartItem
                item={it}
                maxQty={allowNegativeStock || it.isCustom ? undefined : Number(it.stockQty)}
                onQtyChange={(q: any) => onQtyChange(it.variantId, q)}
                onDiscountChange={(d: any) => onDiscountChange(it.variantId, d)}
                onRemove={() => onRemove(it.variantId)}
              />
              {it.requiresSerial && (
                <SerialNumberInput
                  value={it.serialNumber || ''}
                  productId={it.productId}
                  productName={it.productName}
                  required
                  onChange={(v: any, status: any) => onSerialChange(it.variantId, v, status)}
                  className="px-1"
                />
              )}
            </div>
          ))
        )}
      </div>

      <div className="border-t border-border px-4 py-3 space-y-3">
        <div className="flex items-center gap-2">
          <span className="text-xs text-ink-muted">Invoice discount (AED)</span>
          <div className="ml-auto">
            {/* Stops at the lines' total after their own discounts, the same
                cap posStore.setInvoiceDiscount and the server apply. */}
            <NumberField
              size="sm"
              width={148}
              hideLabel
              label="Invoice discount in AED"
              min={0}
              max={Math.max(
                0,
                Math.round(((Number(totals.subtotal) || 0) - (Number(totals.itemDiscount) || 0)) * 100) / 100,
              )}
              step={0.01}
              buttonStep={1}
              limitHint={(edge, limit) =>
                edge === 'max' ? `Max discount AED ${limit.toFixed(2)}` : 'No less than AED 0.00'
              }
              value={Number(invoiceDiscount) || 0}
              onValueChange={(n) => onInvoiceDiscountChange(n)}
            />
          </div>
        </div>
        <InvoiceTotalsBlock
          subtotal={totals.subtotal}
          discount={totals.discount}
          taxable={totals.taxable}
          taxRate={totals.taxRate}
          tax={totals.tax}
          total={totals.total}
          size="md"
          animated
        />
        <Button
          className="w-full"
          size="lg"
          onClick={onConfirmPay}
          disabled={cart.length === 0}
          leftIcon={<Banknote className="h-4 w-4" />}
        >
          <span className="whitespace-pre">
            Confirm &amp; Pay · <AnimatedNumber value={Number(totals.total) || 0} />
          </span>
        </Button>
      </div>
    </div>
  );
}

// ============== Confirm pay modal =======================================

function ConfirmPayModal({
  totals,
  customer,
  payments,
  onAddPayment,
  onUpdatePayment,
  onRemovePayment,
  submitting,
  onCancel,
  onConfirm,
}: {
  totals: any;
  customer: any;
  payments: any[];
  onAddPayment: (method: any, amount: any) => void;
  onUpdatePayment: (id: any, patch: any) => void;
  onRemovePayment: (id: any) => void;
  submitting: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  return (
    <div className="fixed inset-0 z-30 flex items-center justify-center bg-black/40 backdrop-blur-sm p-4">
      <div className="w-full max-w-2xl rounded-card bg-surface border border-border shadow-pop overflow-hidden">
        <div className="p-4 border-b border-border flex items-center justify-between">
          <div>
            <div className="text-lg font-semibold text-ink">Confirm sale</div>
            <div className="text-xs text-ink-muted">
              {customer ? customer.name : 'Guest customer'} ·{' '}
              {totals.items.length} item(s)
            </div>
          </div>
          <button
            type="button"
            onClick={onCancel}
            className="inline-flex h-8 w-8 items-center justify-center rounded-full text-ink-muted hover:bg-surface-2"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-0">
          <div className="p-4 border-b md:border-b-0 md:border-r border-border max-h-[60vh] overflow-y-auto">
            <div className="text-xs font-medium text-ink-muted mb-2">
              Order summary
            </div>
            <ul className="space-y-1.5">
              {totals.items.map((it: any) => (
                <li
                  key={it.variantId}
                  className="flex items-start justify-between gap-2 text-sm"
                >
                  <div className="min-w-0">
                    <div className="text-ink truncate">{it.productName}</div>
                    <div className="text-xs text-ink-muted">
                      {it.quantity} × {formatCurrency(it.unitPrice)}
                      {Number(it.lineDiscount || 0) > 0 && (
                        <> · -{formatCurrency(it.lineDiscount)}</>
                      )}
                    </div>
                  </div>
                  <div className="text-ink font-medium shrink-0">
                    {formatCurrency(it.lineTotal)}
                  </div>
                </li>
              ))}
            </ul>
            <div className="border-t border-border mt-4 pt-3">
              <InvoiceTotalsBlock
                subtotal={totals.subtotal}
                discount={totals.discount}
                taxable={totals.taxable}
                taxRate={totals.taxRate}
                tax={totals.tax}
                total={totals.total}
                amountPaid={totals.amountPaid}
                balanceDue={totals.balanceDue}
                showPayments
              />
            </div>
          </div>

          <div className="p-4 space-y-3">
            <div className="text-xs font-medium text-ink-muted">Payments</div>
            <SplitPaymentBuilder
              payments={payments}
              total={totals.total}
              customerLinked={!!customer}
              onAdd={onAddPayment}
              onUpdate={onUpdatePayment}
              onRemove={onRemovePayment}
            />
          </div>
        </div>

        <div className="p-4 border-t border-border flex items-center justify-end gap-2">
          <Button variant="secondary" onClick={onCancel} disabled={submitting}>
            Cancel
          </Button>
          <Button
            onClick={onConfirm}
            loading={submitting}
            disabled={!totals.items.length}
          >
            Confirm invoice
          </Button>
        </div>
      </div>
    </div>
  );
}

// ============== Success screen ==========================================

function SuccessScreen({
  success,
  onNewSale,
}: {
  success: any;
  onNewSale: () => void;
}) {
  const [seconds, setSeconds] = useState(5);
  useEffect(() => {
    if (seconds <= 0) {
      onNewSale();
      return undefined;
    }
    const t = setTimeout(() => setSeconds((s) => s - 1), 1000);
    return () => clearTimeout(t);
  }, [seconds, onNewSale]);

  return (
    <div className="fixed inset-0 z-30 flex items-center justify-center bg-black/40 backdrop-blur-sm p-4">
      <div className="w-full max-w-md rounded-card bg-surface border border-border shadow-pop overflow-hidden">
        <div className="p-6 text-center">
          <div className="mx-auto h-14 w-14 rounded-full bg-success-light text-success inline-flex items-center justify-center">
            <CheckCircle2 className="h-8 w-8" />
          </div>
          <div className="mt-3 text-base font-semibold text-ink">
            Sale recorded
          </div>
          <div className="mt-1 text-sm text-ink-muted">
            {success.customerName || 'Guest customer'}
          </div>
          <div className="mt-4 font-mono text-lg text-accent">
            {success.invoiceNumber}
          </div>
          <div className="mt-3 text-3xl font-semibold text-ink">
            {formatCurrency(success.total)}
          </div>
          <div className="mt-1 text-xs text-ink-muted">
            Paid {formatCurrency(success.amountPaid)} ·{' '}
            {success.balanceDue > 0
              ? `Balance ${formatCurrency(success.balanceDue)} on credit`
              : 'Fully paid'}
          </div>

          {success.warranties && success.warranties.length > 0 && (
            <div className="mt-4 rounded-card border border-success/30 bg-success-light/40 p-3 text-success text-sm font-medium flex items-center justify-center gap-2">
              <CheckCircle2 className="h-4 w-4" />
              {success.warranties.length} warrant
              {success.warranties.length === 1 ? 'y' : 'ies'} created
            </div>
          )}

          <div className="mt-6 flex flex-wrap items-center justify-center gap-2">
            <PrintButton
              invoiceId={success.invoiceId}
              invoiceNumber={success.invoiceNumber}
              kind="receipt"
              label="Print receipt"
              variant="secondary"
              size="md"
            />
            <PrintButton
              invoiceId={success.invoiceId}
              invoiceNumber={success.invoiceNumber}
              kind="invoice"
              label="Print invoice"
              variant="secondary"
              size="md"
            />
            <DownloadPDFButton
              invoiceId={success.invoiceId}
              invoiceNumber={success.invoiceNumber}
              variant="secondary"
              size="md"
              label="PDF"
            />
            <Button onClick={onNewSale}>New sale ({seconds})</Button>
          </div>
        </div>
      </div>
    </div>
  );
}
