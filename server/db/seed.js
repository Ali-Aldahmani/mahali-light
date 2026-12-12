require('dotenv').config();
const bcrypt = require('../utils/bcrypt');
const { getPool, query, withTransaction } = require('./postgres');
const { ROLE_DEFAULTS } = require('../../shared/permissions');

const SYSTEM_ROLES = [
  { name: 'Admin', description: 'Full system access', is_system: true },
  { name: 'Manager', description: 'Store management access', is_system: true },
  { name: 'Cashier', description: 'POS and invoicing access', is_system: true },
  { name: 'Warehouse', description: 'Inventory management access', is_system: true },
];

const ALL_PERMISSIONS = [
  ['audit.view', 'View Record Audit Logs', 'audit'],
  ['invoice.view', 'View Invoices', 'invoice'],
  ['invoice.create', 'Create Invoice', 'invoice'],
  ['invoice.edit_request', 'Request Invoice Edit', 'invoice'],
  ['invoice.edit_approve', 'Approve Invoice Edit', 'invoice'],
  ['invoice.edit_direct', 'Edit Invoice Directly', 'invoice'],
  ['invoice.override_price', 'Override Invoice Item Price', 'invoice'],
  ['invoice.custom_item', 'Add Custom/Third-Party Invoice Item', 'invoice'],
  ['invoice.cancel', 'Cancel Invoice', 'invoice'],
  ['invoice.refund', 'Refund Invoice', 'invoice'],
  ['invoice.print', 'Print Invoice', 'invoice'],
  ['invoice.download', 'Download Invoice PDF', 'invoice'],
  ['invoice.delete', 'Delete Invoice', 'invoice'],
  ['product.view', 'View Products', 'product'],
  ['product.create', 'Create Product', 'product'],
  ['product.edit', 'Edit Product', 'product'],
  ['product.delete', 'Delete Product', 'product'],
  ['product.adjust_stock', 'Adjust Stock', 'product'],
  ['product.view_cost', 'View Cost Price', 'product'],
  ['product.manage_pricing_restrictions', 'Manage Pricing Restrictions', 'product'],
  ['supplier.view', 'View Suppliers', 'supplier'],
  ['supplier.create', 'Create Supplier', 'supplier'],
  ['supplier.edit', 'Edit Supplier', 'supplier'],
  ['supplier.delete', 'Delete Supplier', 'supplier'],
  ['supplier.purchase_order.create', 'Create Purchase Order', 'supplier'],
  ['supplier.purchase_order.pay', 'Pay Purchase Order', 'supplier'],
  ['po.comments.view', 'View Purchase Order Comments', 'supplier'],
  ['po.comments.create', 'Create Purchase Order Comments', 'supplier'],
  ['po.comments.react', 'React to Purchase Order Comments', 'supplier'],
  ['customer.view', 'View Customers', 'customer'],
  ['customer.create', 'Create Customer', 'customer'],
  ['customer.edit', 'Edit Customer', 'customer'],
  ['customer.delete', 'Delete Customer', 'customer'],
  ['customer.collect_payment', 'Collect Customer Payment', 'customer'],
  ['customer.void_payment', 'Void a Customer Payment', 'customer'],
  ['bank.overdraft', 'Take a Bank Account Below Zero', 'bank'],
  ['customer.edit_credit_limit', 'Change a Customer Credit Limit', 'customer'],
  ['customer.view_balance', 'View Customer Balance', 'customer'],
  ['employee.view', 'View Employees', 'employee'],
  ['employee.create', 'Create Employee', 'employee'],
  ['employee.edit', 'Edit Employee', 'employee'],
  ['employee.delete', 'Delete Employee', 'employee'],
  ['user.create', 'Create User', 'user'],
  ['user.edit', 'Edit User', 'user'],
  ['user.change_role', 'Change User Role', 'user'],
  ['user.force_logout', 'Force Logout User', 'user'],
  ['stock.view', 'View Stock', 'stock'],
  ['stock.adjust_request', 'Request Stock Adjustment', 'stock'],
  ['stock.adjust_approve', 'Approve Stock Adjustment', 'stock'],
  ['stock.adjust_direct', 'Adjust Stock Directly', 'stock'],
  ['stock.count_initiate', 'Initiate Stock Count', 'stock'],
  ['stock.count_approve', 'Approve Stock Count', 'stock'],
  ['cash.view', 'View Cash Drawer', 'cash'],
  ['cash.adjust', 'Adjust Cash Drawer', 'cash'],
  ['cash.override_closed_drawer', 'Take Cash With the Drawer Closed', 'cash'],
  ['cash.approve_close', 'Approve Drawer Close Differences', 'cash'],
  ['invoice.take_over', "Take Over Another Cashier's Draft Sale", 'invoice'],
  ['bank.view', 'View Bank Accounts', 'bank'],
  ['bank.transact', 'Bank Transactions', 'bank'],
  ['return.request', 'Submit Return Request', 'return'],
  ['return.approve', 'Approve Return Request', 'return'],
  ['return.process', 'Process Return Directly', 'return'],
  ['attendance.view_own', 'View Own Attendance', 'attendance'],
  ['attendance.view_all', 'View All Attendance', 'attendance'],
  ['attendance.mark_manual', 'Mark Manual Attendance', 'attendance'],
  ['attendance.correction_request', 'Request Attendance Correction', 'attendance'],
  ['attendance.correction_approve', 'Approve Attendance Correction', 'attendance'],
  ['bills.view', 'View Bills', 'bills'],
  ['bills.pay', 'Pay Bills', 'bills'],
  ['bills.manage', 'Manage Bills', 'bills'],
  ['bills.notifications', 'Receive Bill Reminders', 'bills'],
  ['finance.view_dashboard', 'View Finance Dashboard', 'finance'],
  ['finance.view_pl', 'View P&L Report', 'finance'],
  ['finance.view_balance_sheet', 'View Balance Sheet', 'finance'],
  ['finance.view_cashflow', 'View Cash Flow', 'finance'],
  ['finance.view_vat', 'View VAT Report', 'finance'],
  ['finance.view_journal', 'View Journal Entries', 'finance'],
  ['finance.close_period', 'Close Financial Period', 'finance'],
  ['finance.export_reports', 'Export Financial Reports', 'finance'],
  ['finance.manage_payment_fees', 'Manage Card Fees', 'finance'],
  ['payroll.view', 'View Payroll and Salaries', 'payroll'],
  ['payroll.manage', 'Set Salaries and Prepare Payroll', 'payroll'],
  ['payroll.approve', 'Approve and Void Payroll', 'payroll'],
  ['payroll.pay', 'Pay Salaries and Advances', 'payroll'],
  ['report.financial', 'Financial Reports', 'report'],
  ['report.schedule', 'Schedule Reports', 'report'],
  ['report.sales', 'Sales Reports', 'report'],
  ['report.inventory', 'Inventory Reports', 'report'],
  ['report.suppliers', 'Supplier Reports', 'report'],
  ['report.customers', 'Customer Reports', 'report'],
  ['report.employees', 'Employee Reports', 'report'],
  ['report.attendance', 'Attendance Reports', 'report'],
  ['report.warranty', 'Warranty Reports', 'report'],
  ['report.returns', 'Returns Reports', 'report'],
  ['report.bills', 'Bills Reports', 'report'],
  ['report.analytics', 'Analytics Reports', 'report'],
  ['report.export_pdf', 'Export PDF', 'report'],
  ['report.export_csv', 'Export CSV', 'report'],
  ['report.export_excel', 'Export Excel', 'report'],
  ['notification.broadcast', 'Send Broadcast Notification', 'notification'],
  ['notification.manage', 'Manage Notifications (Admin)', 'notification'],
  ['analytics.view_dashboard', 'View Dashboard Analytics', 'analytics'],
  ['analytics.view', 'View Analytics Hub', 'analytics'],
  ['analytics.view_peaks', 'View Peak Analytics', 'analytics'],
  ['analytics.view_seasonality', 'View Product Seasonality', 'analytics'],
  ['analytics.view_reorder', 'View Reorder Forecast', 'analytics'],
  ['analytics.manage_reorder_settings', 'Recalculate & Manage Reorder', 'analytics'],
  ['analytics.export_forecast', 'Export Forecast', 'analytics'],
  ['backup.view', 'View Backups', 'backup'],
  ['backup.run_manual', 'Run Manual Backup', 'backup'],
  ['backup.restore', 'Restore Backup', 'backup'],
  ['backup.download', 'Download Backup Archives', 'backup'],
  ['backup.configure', 'Configure Backup', 'backup'],
  ['settings.view', 'View Settings', 'settings'],
  ['settings.edit', 'Edit Settings', 'settings'],
  ['license.manage', 'Manage License (desktop)', 'settings'],
  ['errors.view_all', 'View All Error Logs', 'errors'],
  ['errors.resolve', 'Resolve Error Logs', 'errors'],
  ['bug.view_all', 'View All Bug Reports', 'bug'],
  ['bug.manage', 'Manage Bug Reports', 'bug'],
  ['warranty.view', 'View Warranties', 'warranty'],
  ['warranty.create', 'Create Warranty', 'warranty'],
  ['warranty.edit', 'Edit Warranty', 'warranty'],
  ['warranty.void', 'Void Warranty', 'warranty'],
  ['warranty.claim', 'Process Warranty Claim', 'warranty'],
  ['report.employee_performance_own', 'View Own Performance', 'report'],
  ['report.employee_performance_all', 'View All Performance', 'report'],
];

// Returns the keys this run created, so only those get default grants.
async function ensurePermissions() {
  const created = new Set();
  for (const [key, label, mod] of ALL_PERMISSIONS) {
    const { rows } = await query(
      `INSERT INTO permissions (key, label, module) VALUES ($1,$2,$3)
       ON CONFLICT (key) DO UPDATE SET label = EXCLUDED.label, module = EXCLUDED.module
       RETURNING (xmax = 0) AS inserted`,
      [key, label, mod],
    );
    if (rows[0]?.inserted) created.add(key);
  }
  return created;
}

async function ensureRoles() {
  for (const role of SYSTEM_ROLES) {
    await query(
      `INSERT INTO roles (name, description, is_system) VALUES ($1,$2,$3)
       ON CONFLICT (name) DO UPDATE SET description = EXCLUDED.description, is_system = EXCLUDED.is_system`,
      [role.name, role.description, role.is_system],
    );
  }
}

// This runs at every server start. It used to delete and rewrite each system
// role's permissions, so any change an Admin made on the Roles screen was undone
// by the next restart. Now a role only gets its defaults when it has none yet,
// plus any permission this run created. Grants for existing permissions come
// from migrations, as they already do.
async function assignRolePermissions(createdKeys = new Set()) {
  const { rows: perms } = await query('SELECT id, key FROM permissions');
  const permByKey = new Map(perms.map((p) => [p.key, p.id]));
  const allKeys = perms.map((p) => p.key);

  for (const [roleName, keys] of Object.entries(ROLE_DEFAULTS)) {
    const { rows } = await query('SELECT id FROM roles WHERE name = $1', [roleName]);
    if (!rows.length) continue;
    const roleId = rows[0].id;
    const defaults = keys === '*' ? allKeys : keys;
    const { rows: [{ count }] } = await query(
      'SELECT COUNT(*)::int AS count FROM role_permissions WHERE role_id = $1', [roleId],
    );
    const target = count === 0 ? defaults : defaults.filter((key) => createdKeys.has(key));

    await withTransaction(async (client) => {
      for (const key of target) {
        const permId = permByKey.get(key);
        if (!permId) continue;
        await client.query(
          'INSERT INTO role_permissions (role_id, permission_id) VALUES ($1,$2) ON CONFLICT DO NOTHING',
          [roleId, permId],
        );
      }
    });
  }
}

async function ensureAdminUser() {
  if (process.env.NODE_ENV === 'production') {
    console.log('[seed] skipping default admin in production — create it in the setup wizard');
    return;
  }

  const { rows } = await query('SELECT id FROM users WHERE username = $1', ['admin']);
  if (rows.length) {
    console.log('[seed] admin user already exists');
    return;
  }

  const { rows: roleRows } = await query("SELECT id FROM roles WHERE name = 'Admin'");
  if (!roleRows.length) throw new Error('Admin role missing');

  const rounds = Number(process.env.BCRYPT_ROUNDS || 12);
  const hash = await bcrypt.hash('admin123', rounds);

  await query(
    `INSERT INTO users (username, password_hash, role_id, is_active)
     VALUES ($1,$2,$3,true)`,
    ['admin', hash, roleRows[0].id],
  );
  console.log('[seed] created default admin user (username: admin, password: admin123)');
}

async function run() {
  console.log('[seed] starting...');
  const createdKeys = await ensurePermissions();
  await ensureRoles();
  await assignRolePermissions(createdKeys);
  await ensureAdminUser();
  console.log('[seed] done.');
}

if (require.main === module) {
  run()
    .then(() => getPool().end())
    .catch((err) => {
      console.error(err);
      process.exit(1);
    });
}

module.exports = { run };
