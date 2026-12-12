'use client';

import { useEffect, useMemo, useState } from 'react';
import { usePathname } from 'next/navigation';
import Sidebar from '@/components/layout/Sidebar';
import Header from '@/components/layout/Header';
import AuthGuard from '@/components/guards/AuthGuard';
import PhoneGate from '@/components/mobile/PhoneGate';
import { useSocketStore } from '@/store/socketStore';
import { useAuthStore } from '@/store/authStore';
import { useInventoryStore } from '@/store/inventoryStore';
import { useSupplierStore } from '@/store/supplierStore';
import { useCustomerStore } from '@/store/customerStore';
import { useInvoiceStore } from '@/store/invoiceStore';
import { useWarrantyStore } from '@/store/warrantyStore';
import { useReturnStore } from '@/store/returnStore';
import { useTreasuryStore } from '@/store/treasuryStore';
import { useAttendanceStore } from '@/store/attendanceStore';
import { useBillStore } from '@/store/billStore';
import { useNotificationStore } from '@/store/notificationStore';
import { useBackupStore } from '@/store/backupStore';
import RestoreOverlay from '@/components/backup/RestoreOverlay';
import LicenseBanner from '@/components/license/LicenseBanner';
import ErrorBoundary from '@/components/ErrorBoundary';
import GlobalErrorShell from '@/components/errors/GlobalErrorShell';
import { clearLegacyBrowserCaches } from '@/lib/session/legacyCaches';
import { useKeyboardShortcuts } from '@/hooks/useKeyboardShortcuts';
import KeyboardShortcutOverlay from '@/components/errors/KeyboardShortcutOverlay';
import ShortcutEngine from '@/components/shortcuts/ShortcutEngine';
import { useAppSettingsStore } from '@/store/appSettingsStore';
import {
  onAdjustmentEvent,
  onCustomerBalanceUpdate,
  onInvoiceEditRequestEvent,
  onInvoiceEvent,
  onPurchaseOrderEvent,
  onReorderAlert,
  onStockUpdate,
  onSupplierReturnEvent,
  onWarrantyEvent,
  onWarrantyClaimEvent,
  onReturnEvent,
  onTreasuryEvent,
  onAttendanceEvent,
  onLeaveEvent,
  onCorrectionEvent,
  onBillEvent,
  onExpenseEvent,
  onReconnect,
} from '@/store/socketStore';

const TITLES: Record<string, string> = {
  '/dashboard': 'Dashboard',
  '/team': 'Team',
  '/team/users': 'User Permissions',
  '/users': 'Team',
  '/employees': 'Team',
  '/roles': 'Roles & Permissions',
  '/products': 'Products',
  '/products/new': 'New product',
  '/categories': 'Categories',
  '/attributes': 'Attributes',
  '/inventory': 'Inventory',
  '/inventory/movements': 'Stock movements',
  '/inventory/counts': 'Stock count',
  '/suppliers': 'Suppliers',
  '/purchase-orders': 'Purchase orders',
  '/purchase-orders/new': 'New purchase order',
  '/customers': 'Customers',
  '/customers/outstanding': 'Outstanding receivables',
  '/pos': 'POS',
  '/invoices': 'Invoices',
  '/invoices/edit-requests': 'Edit requests',
  '/settings/printers': 'Printers & branding',
  '/settings/license': 'License',
  '/warranties/lookup': 'Warranty lookup',
  '/warranties': 'Warranties',
  '/warranty-claims': 'Warranty claims',
  '/returns': 'Returns',
  '/returns/new': 'New return request',
  '/returns/requests': 'Return request',
  '/returns/orders': 'Return order',
  '/treasury': 'Treasury',
  '/attendance': 'Attendance',
  '/attendance/leave-balances': 'Leave balances',
  '/attendance/holidays': 'Holidays',
  '/expenses': 'Bills & expenses',
  '/expenses/bills': 'Bill',
  '/finance': 'Finance',
  '/finance/journal': 'Journal entries',
  '/finance/accounts': 'Chart of accounts',
  '/finance/periods': 'Financial periods',
  '/reports': 'Reports',
  '/reports/net-profit': 'Net profit',
  '/reports/scheduled': 'Scheduled reports',
  '/analytics': 'Analytics',
  '/approvals': 'Approvals',
  '/settings': 'Settings',
  '/settings/notifications': 'Notification preferences',
  '/settings/backup': 'Backup & restore',
  '/admin/bug-reports': 'Bug reports',
  '/admin/error-logs': 'Error logs',
};

function DashboardShell({ children }: { children: React.ReactNode }) {
  const pathname = usePathname();
  const [helpOpen, setHelpOpen] = useState(false);
  // The session, not the token: a token refresh mustn't reconnect the socket.
  const sessionKey = useAuthStore((s) => s.sessionKey);
  const fetchAppSettings = useAppSettingsStore((s) => s.fetchPublic);
  useKeyboardShortcuts({ onToggleHelp: () => setHelpOpen((v) => !v) });
  const permissions = useAuthStore((s) => s.user?.permissions || []);
  const connect = useSocketStore((s) => s.connect);
  const disconnect = useSocketStore((s) => s.disconnect);
  const refreshInventory = useInventoryStore((s) => s.refreshAll);
  const refreshAlerts = useInventoryStore((s) => s.refreshAlerts);
  const refreshAdjustments = useInventoryStore((s) => s.refreshAdjustmentsBadge);
  const refreshSupplierSummary = useSupplierStore((s) => s.refreshSummary);
  const refreshCustomerSummary = useCustomerStore((s) => s.refreshSummary);
  const refreshInvoiceSummary = useInvoiceStore((s) => s.refreshSummary);
  const refreshEditRequestsCount = useInvoiceStore((s) => s.refreshEditRequestsCount);
  const refreshWarrantySummary = useWarrantyStore((s) => s.refresh);
  const refreshReturnSummary = useReturnStore((s) => s.refresh);
  const refreshTreasury = useTreasuryStore((s) => s.refresh);
  const refreshTreasuryDrawer = useTreasuryStore((s) => s.refreshDrawer);
  const refreshAttendanceToday = useAttendanceStore((s) => s.refreshToday);
  const refreshAttendancePending = useAttendanceStore((s) => s.refreshPending);
  const applyAttendanceEvent = useAttendanceStore((s) => s.applyAttendanceEvent);
  const refreshUpcomingBills = useBillStore((s) => s.refreshUpcoming);
  const refreshExpenseSummary = useBillStore((s) => s.refreshExpenseSummary);
  const fetchUnreadCount = useNotificationStore((s) => s.fetchUnreadCount);
  const fetchApprovalCount = useNotificationStore((s) => s.fetchApprovalCount);
  const fetchPreferences = useNotificationStore((s) => s.fetchPreferences);
  const resetNotifications = useNotificationStore((s) => s.reset);
  const fetchMaintenance = useBackupStore((s) => s.fetchMaintenance);

  useEffect(() => {
    if (!sessionKey) return undefined;
    connect();
    // The whole catalogue and customer list (names, phones, balances) used
    // to be copied into localStorage on every sign-in and never read or
    // cleared, so it stayed on shared tills (engineering audit F-FE-05).
    clearLegacyBrowserCaches();
    const hasStock = permissions.includes('stock.view') || permissions.includes('*');
    const hasCashView = permissions.includes('cash.view') || permissions.includes('*');
    const canViewApprovals =
      permissions.includes('*') ||
      [
        'return.approve',
        'invoice.edit_approve',
        'stock.adjust_approve',
        'stock.count_approve',
        'attendance.correction_approve',
      ].some((p) => permissions.includes(p));
    // Everything the layout shows; run again after a socket reconnect.
    const refreshAll = () => {
      if (hasStock) refreshInventory();
      fetchAppSettings?.().catch(() => {});
      const hasSupplier = permissions.includes('supplier.view') || permissions.includes('*');
      if (hasSupplier) refreshSupplierSummary?.();
      const hasCustomer = permissions.includes('customer.view') || permissions.includes('*');
      if (hasCustomer) refreshCustomerSummary?.();
      const hasInvoice = permissions.includes('invoice.view') || permissions.includes('*');
      if (hasInvoice) refreshInvoiceSummary?.();
      const hasInvoiceApprove = permissions.includes('invoice.edit_approve') || permissions.includes('*');
      if (hasInvoiceApprove) refreshEditRequestsCount?.();
      const hasWarranty = permissions.includes('warranty.view') || permissions.includes('*');
      if (hasWarranty) refreshWarrantySummary?.();
      const hasReturn = permissions.includes('return.request') || permissions.includes('*');
      if (hasReturn) refreshReturnSummary?.();
      if (hasCashView) refreshTreasury?.();
      const hasAttendanceViewAll = permissions.includes('attendance.view_all') || permissions.includes('*');
      if (hasAttendanceViewAll) {
        refreshAttendanceToday?.();
        refreshAttendancePending?.();
      }
      const hasBillView = permissions.includes('bills.view') || permissions.includes('*');
      if (hasBillView) {
        refreshUpcomingBills?.();
        refreshExpenseSummary?.();
      }

      fetchPreferences?.();
      fetchUnreadCount?.();
      fetchMaintenance?.();
      if (canViewApprovals) fetchApprovalCount?.();
    };
    refreshAll();
    const unsubReconnect = onReconnect(() => refreshAll());

    const approvalsTimer = canViewApprovals
      ? setInterval(() => fetchApprovalCount?.(), 60_000)
      : null;

    let throttleTimer: ReturnType<typeof setTimeout> | null = null;
    const throttledRefresh = () => {
      if (throttleTimer) return;
      throttleTimer = setTimeout(() => {
        throttleTimer = null;
        refreshInventory?.();
      }, 2000);
    };
    const unsubA = onAdjustmentEvent(() => refreshAdjustments?.());
    const unsubB = onReorderAlert(() => refreshAlerts?.());
    const unsubC = onStockUpdate(throttledRefresh);
    const unsubD = onPurchaseOrderEvent(() => refreshSupplierSummary?.());
    const unsubE = onSupplierReturnEvent(() => refreshSupplierSummary?.());
    const unsubF = onCustomerBalanceUpdate(() => refreshCustomerSummary?.());
    const unsubG = onInvoiceEvent(() => refreshInvoiceSummary?.());
    const unsubI = onWarrantyEvent(() => refreshWarrantySummary?.());
    const unsubJ = onWarrantyClaimEvent(() => refreshWarrantySummary?.());
    const unsubK = onReturnEvent(() => refreshReturnSummary?.());
    const unsubL = onTreasuryEvent((p: any) => {
      if (p.kind === 'drawer_opened' || p.kind === 'drawer_closed') {
        refreshTreasuryDrawer?.();
      } else if (p.kind === 'cash_balance' || p.kind === 'bank_balance') {
        if (hasCashView) refreshTreasuryDrawer?.();
      }
    });
    const unsubH = onInvoiceEditRequestEvent(() => refreshEditRequestsCount?.());
    const unsubM = onAttendanceEvent((p: any) => {
      if (p.kind === 'checked_in' || p.kind === 'checked_out') {
        applyAttendanceEvent?.(p);
      } else if (p.kind === 'day_finalized') {
        refreshAttendanceToday?.();
      }
    });
    const unsubN = onLeaveEvent(() => refreshAttendancePending?.());
    const unsubO = onCorrectionEvent(() => refreshAttendancePending?.());
    const unsubP = onBillEvent(() => refreshUpcomingBills?.());
    const unsubQ = onExpenseEvent(() => refreshExpenseSummary?.());

    return () => {
      unsubReconnect();
      unsubA();
      unsubB();
      unsubC();
      unsubD();
      unsubE();
      unsubF();
      unsubG();
      unsubH();
      unsubI();
      unsubJ();
      unsubK();
      unsubL();
      unsubM();
      unsubN();
      unsubO();
      unsubP();
      unsubQ();
      if (throttleTimer) clearTimeout(throttleTimer);
      if (approvalsTimer) clearInterval(approvalsTimer);
      resetNotifications?.();
      disconnect();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionKey]);

  const title = useMemo(() => {
    const match = Object.keys(TITLES)
      .filter((k) => (pathname || '').startsWith(k))
      .sort((a, b) => b.length - a.length)[0];
    return match ? TITLES[match] : '';
  }, [pathname]);

  return (
    <div className="h-screen flex bg-bg">
      <Sidebar />
      <div className="flex-1 flex flex-col min-w-0">
        <Header title={title} />
        <LicenseBanner />
        <GlobalErrorShell>
          <main className="flex-1 overflow-y-auto px-8 py-6">
            <ErrorBoundary>{children}</ErrorBoundary>
          </main>
        </GlobalErrorShell>
      </div>
      <RestoreOverlay />
      <KeyboardShortcutOverlay open={helpOpen} onClose={() => setHelpOpen(false)} />
      <ShortcutEngine />
    </div>
  );
}

export default function DashboardLayout({ children }: { children: React.ReactNode }) {
  return (
    <AuthGuard>
      <PhoneGate>
        <DashboardShell>{children}</DashboardShell>
      </PhoneGate>
    </AuthGuard>
  );
}
