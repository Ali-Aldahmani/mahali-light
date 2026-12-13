'use client';

import { useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { ShoppingCart, X, RefreshCw, Bell } from 'lucide-react';
import Button from '@/components/ui/Button';
import Table, { type TableColumn } from '@/components/ui/Table';
import Badge from '@/components/ui/Badge';
import EmptyState from '@/components/ui/EmptyState';
import ConfirmDialog from '@/components/ui/ConfirmDialog';
import {
  listReorderAlerts,
  dismissReorderAlert,
  runReorderCheck,
} from '@/services/reorderService';
import { useInventoryStore } from '@/store/inventoryStore';
import { useAuthStore } from '@/store/authStore';
import { formatQty, formatRelativeTime } from '@/lib/utils/format';
import { toast } from '@/store/toastStore';
import { fileUrl } from '@/lib/config';
import { onReorderAlert, onStockUpdate } from '@/store/socketStore';
import RowActions from '@/components/ui/RowActions';

export default function AlertsTab() {
  const router = useRouter();
  const permissions = useAuthStore((s) => s.permissions);
  const canDismiss = permissions.includes('stock.adjust_approve');

  const [rows, setRows] = useState<any[]>([]);
  const [loading, setLoading] = useState(false);
  const [confirmDismissId, setConfirmDismissId] = useState<any>(null);
  const [running, setRunning] = useState(false);

  const refreshInventoryAlerts = useInventoryStore((s) => s.refreshAlerts);

  const fetchData = async () => {
    setLoading(true);
    try {
      const res = await listReorderAlerts('pending');
      setRows(res?.data || []);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    fetchData();
  }, []);

  useEffect(() => {
    const unsubA = onReorderAlert(() => {
      fetchData();
      refreshInventoryAlerts?.();
    });
    const unsubB = onStockUpdate(() => fetchData());
    return () => {
      unsubA();
      unsubB();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function handleDismiss() {
    if (!confirmDismissId) return;
    try {
      await dismissReorderAlert(confirmDismissId);
      toast.success('Alert dismissed.');
      setConfirmDismissId(null);
      fetchData();
      refreshInventoryAlerts?.();
    } catch (err: any) {
      toast.error(err?.message || 'Failed to dismiss.');
    }
  }

  async function handleRefreshScan() {
    setRunning(true);
    try {
      const res = await runReorderCheck();
      toast.success(
        `Scanned ${res?.scanned ?? 0} variants. Created ${res?.created ?? 0} new alerts.`,
      );
      fetchData();
      refreshInventoryAlerts?.();
    } catch (err: any) {
      toast.error(err?.message || 'Scan failed.');
    } finally {
      setRunning(false);
    }
  }

  const columns: TableColumn[] = [
    {
      key: 'product',
      header: 'Product',
      render: (r: any) => (
        <div className="flex items-center gap-3 min-w-0">
          <div className="h-9 w-9 rounded bg-surface-2 overflow-hidden flex items-center justify-center text-xs text-ink-muted shrink-0">
            {r.productImage ? (
              <img
                src={fileUrl(r.productImage)}
                alt=""
                className="h-full w-full object-cover"
              />
            ) : (
              '—'
            )}
          </div>
          <div className="min-w-0">
            <button
              type="button"
              onClick={() => router.push(`/products/${r.productId}`)}
              className="text-sm font-medium text-ink hover:text-accent text-left truncate block max-w-[260px]"
              title={r.productName}
            >
              {r.productName}
            </button>
            <div className="text-xs text-ink-muted truncate">
              {r.categoryName || '—'} · SKU {r.sku}
            </div>
          </div>
        </div>
      ),
    },
    {
      key: 'current',
      header: 'Current stock',
      align: 'right',
      render: (r: any) => (
        <div className="flex flex-col items-end gap-0.5">
          <Badge tone={r.currentStock <= 0 ? 'error' : 'warning'} size="sm" dot>
            {formatQty(r.currentStock)} {r.unitLabel || ''}
          </Badge>
          {Number(r.onOrder) > 0 && (
            <span className="text-[0.6875rem] text-ink-muted">+{formatQty(r.onOrder)} on order</span>
          )}
        </div>
      ),
    },
    {
      key: 'reorder',
      header: 'Reorder point',
      align: 'right',
      render: (r: any) => (
        <span className="text-sm">
          {formatQty(r.reorderPoint)} {r.unitLabel || ''}
        </span>
      ),
    },
    {
      key: 'recommended',
      header: 'Recommended order',
      align: 'right',
      render: (r: any) => (
        <span className="text-sm font-medium text-ink">
          {formatQty(r.recommendedOrderQty)} {r.unitLabel || ''}
        </span>
      ),
    },
    {
      key: 'created',
      header: 'Raised',
      render: (r: any) => (
        <span className="text-xs text-ink-muted">
          {formatRelativeTime(r.createdAt)}
        </span>
      ),
    },
    {
      key: 'actions',
      header: '',
      align: 'right',
      render: (r: any) => (
        <RowActions
          label="Alert actions"
          actions={[
            // Placeholder until reorder alerts can draft a PO directly.
            { id: 'po', label: 'Create PO', icon: <ShoppingCart />, disabled: true, onClick: () => {} },
            { id: 'dismiss', label: 'Dismiss', icon: <X />, hidden: !canDismiss, onClick: () => setConfirmDismissId(r.id) },
          ]}
        />
      ),
    },
  ];

  return (
    <div className="space-y-5">
      <div className="flex items-center justify-between">
        <div>
          <h3 className="text-base font-semibold text-ink">Reorder alerts</h3>
          <p className="text-xs text-ink-muted">
            Products at or below their reorder threshold.
          </p>
        </div>
        {canDismiss && (
          <Button
            variant="secondary"
            leftIcon={<RefreshCw className="h-4 w-4" />}
            onClick={handleRefreshScan}
            loading={running}
          >
            Run reorder check
          </Button>
        )}
      </div>

      <Table
        columns={columns}
        rows={rows}
        rowKey={(r: any) => r.id}
        loading={loading}
        empty={
          <EmptyState
            title="All stock levels are healthy"
            description="No active reorder alerts."
            icon={<Bell className="h-5 w-5" />}
          />
        }
      />

      <ConfirmDialog
        open={!!confirmDismissId}
        onClose={() => setConfirmDismissId(null)}
        onConfirm={handleDismiss}
        title="Dismiss this alert?"
        description="The alert will be removed from the active list. A new one may be raised automatically if stock continues to be low."
        confirmLabel="Dismiss"
        variant="danger"
      />
    </div>
  );
}
