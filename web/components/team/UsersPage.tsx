'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import { useServerNow } from '@/lib/utils/serverClock';
import { useRouter } from 'next/navigation';
import { LockOpen, LogOut, Pencil, Plus, Search, Shield, UserCog, UserX } from 'lucide-react';
import PageHeader from '@/components/ui/PageHeader';
import Button from '@/components/ui/Button';
import Input from '@/components/ui/Input';
import Table, { type TableColumn } from '@/components/ui/Table';
import Avatar from '@/components/ui/Avatar';
import { OnlineBadge, RoleBadge, StatusBadge } from '@/components/ui/Badge';
import EmptyState from '@/components/ui/EmptyState';
import ConfirmDialog from '@/components/ui/ConfirmDialog';
import PermissionGate from '@/components/ui/PermissionGate';
import UserFormSlideOver from './UserFormSlideOver';
import { deactivateUser, forceLogout, listUsers, unlockLogin } from '@/services/userService';
import { listRoles } from '@/services/roleService';
import { useAuthStore } from '@/store/authStore';
import { usePresenceStore } from '@/store/presenceStore';
import { toast } from '@/store/toastStore';
import { timeAgo } from '@/lib/utils/format';
import RowActions from '@/components/ui/RowActions';

export default function UsersPage() {
  const now = useServerNow(30000);
  const router = useRouter();
  const hasPermission = useAuthStore((s) => s.hasPermission);
  const currentUserId = useAuthStore((s) => s.user?.id);

  const [fetchedUsers, setUsers] = useState<any[]>([]);
  // Online badges follow the live presence list once it has loaded, so a
  // till that closes or signs in shows here without a refresh (presence
  // audit F07). Until then, the server's answer is used.
  const presenceLoaded = usePresenceStore((s) => s.loaded);
  const onlineUsers = usePresenceStore((s) => s.onlineUsers);
  const users = useMemo(() => {
    if (!presenceLoaded) return fetchedUsers;
    const online = new Set(onlineUsers.map((u) => String(u.userId)));
    return fetchedUsers.map((u) => ({ ...u, isOnline: online.has(String(u.id)) }));
  }, [fetchedUsers, presenceLoaded, onlineUsers]);
  const [meta, setMeta] = useState({ page: 1, limit: 20, total: 0 });
  const [search, setSearch] = useState('');
  const [page, setPage] = useState(1);
  const [loading, setLoading] = useState(true);

  const [roles, setRoles] = useState<any[]>([]);

  const [formOpen, setFormOpen] = useState(false);
  const [editing, setEditing] = useState<any>(null);

  const [confirm, setConfirm] = useState<any>(null); // { type, user }
  const [actionLoading, setActionLoading] = useState(false);

  const fetchUsers = useCallback(async () => {
    setLoading(true);
    try {
      const { data, meta: m } = await listUsers({
        page,
        limit: 20,
        search,
      });
      setUsers(data || []);
      setMeta(m || { page: 1, limit: 20, total: 0 });
    } catch (err: any) {
      toast.error(err?.message || 'Failed to load users');
    } finally {
      setLoading(false);
    }
  }, [page, search]);

  useEffect(() => {
    fetchUsers();
  }, [fetchUsers]);

  useEffect(() => {
    listRoles()
      .then((data: any) => setRoles(data || []))
      .catch(() => {});
  }, []);

  // Debounce search
  useEffect(() => {
    const id = setTimeout(() => setPage(1), 250);
    return () => clearTimeout(id);
  }, [search]);

  const columns = useMemo<TableColumn[]>(
    () => [
      {
        key: 'user',
        header: 'User',
        sortable: false,
        render: (row: any) => (
          <div className="flex items-center gap-3">
            <Avatar
              name={row.employee?.name || row.username}
              size="sm"
              online={row.isOnline}
            />
            <div className="min-w-0">
              <p className="font-medium text-ink truncate">
                {row.employee?.name || row.username}
              </p>
              <p className="text-xs text-ink-muted truncate">@{row.username}</p>
            </div>
          </div>
        ),
        accessor: (r: any) => r.employee?.name || r.username,
      },
      {
        key: 'role',
        header: 'Role',
        render: (row: any) => <RoleBadge role={row.role?.name} />,
        accessor: (r: any) => r.role?.name,
      },
      {
        key: 'status',
        header: 'Status',
        render: (row: any) => <StatusBadge active={row.isActive} />,
        accessor: (r: any) => (r.isActive ? 'active' : 'inactive'),
      },
      {
        key: 'presence',
        header: 'Presence',
        sortable: false,
        render: (row: any) => (
          <div>
            <OnlineBadge online={row.isOnline} />
            {row.lastActiveAt && (
              <p className="text-[0.6875rem] text-ink-muted mt-0.5">
                {row.isOnline ? 'Active' : 'Last seen'} {timeAgo(row.lastActiveAt, now)}
              </p>
            )}
          </div>
        ),
      },
      {
        key: 'actions',
        header: '',
        sortable: false,
        align: 'right',
        render: (row: any) => {
          const isMe = row.id === currentUserId;
          return (
            <RowActions
              label={`Actions for ${row.username}`}
              primary={hasPermission('user.edit') ? 'edit' : undefined}
              actions={[
                {
                  id: 'permissions',
                  label: 'Permissions',
                  icon: <Shield />,
                  hidden: !hasPermission('user.change_role'),
                  onClick: () => router.push(`/team/users/${row.id}/permissions`),
                },
                {
                  id: 'edit',
                  label: 'Edit',
                  icon: <Pencil />,
                  hidden: !hasPermission('user.edit'),
                  onClick: () => {
                    setEditing(row);
                    setFormOpen(true);
                  },
                },
                {
                  id: 'logout',
                  label: 'Force logout',
                  icon: <LogOut />,
                  hidden: !hasPermission('user.force_logout'),
                  disabled: !row.isOnline || isMe,
                  onClick: () => setConfirm({ type: 'force_logout', user: row }),
                },
                {
                  id: 'unlock',
                  label: 'Unlock sign-in',
                  icon: <LockOpen />,
                  hidden: !hasPermission('user.edit') || isMe,
                  onClick: async () => {
                    try {
                      const res = await unlockLogin(row.id);
                      toast.success(
                        res?.lockoutsCleared
                          ? `${row.username} can sign in again.`
                          : `${row.username} wasn't locked out.`,
                      );
                    } catch (err: any) {
                      toast.error(err?.message || 'Could not unlock sign-in.');
                    }
                  },
                },
                {
                  id: 'deactivate',
                  label: 'Deactivate',
                  icon: <UserX />,
                  tone: 'danger',
                  hidden: !hasPermission('user.edit') || !row.isActive || isMe,
                  onClick: () => setConfirm({ type: 'deactivate', user: row }),
                },
              ]}
            />
          );
        },
      },
    ],
    [currentUserId, router, hasPermission, now],
  );

  async function runConfirm() {
    if (!confirm) return;
    setActionLoading(true);
    try {
      if (confirm.type === 'deactivate') {
        await deactivateUser(confirm.user.id);
        toast.success(`Deactivated ${confirm.user.username}.`);
      } else if (confirm.type === 'force_logout') {
        const res = await forceLogout(confirm.user.id);
        toast.success(
          `Closed ${res?.sessionsClosed || 0} session(s) for ${confirm.user.username}.`,
        );
      }
      setConfirm(null);
      fetchUsers();
    } catch (err: any) {
      toast.error(err?.message || 'Action failed.');
    } finally {
      setActionLoading(false);
    }
  }

  const isEmpty = !loading && users.length === 0 && !search;

  return (
    <div>
      <PageHeader
        title="Users"
        subtitle="Login accounts and their roles."
        action={
          <PermissionGate permission="user.create">
            <Button
              leftIcon={<Plus size={16} />}
              onClick={() => {
                setEditing(null);
                setFormOpen(true);
              }}
            >
              Add User
            </Button>
          </PermissionGate>
        }
      />

      <div className="mb-4 flex items-center gap-2">
        <Input
          placeholder="Search by username or employee name…"
          leftIcon={<Search size={14} />}
          value={search}
          onChange={(e: any) => setSearch(e.target.value)}
          containerClassName="max-w-sm flex-1"
        />
      </div>

      {isEmpty ? (
        <EmptyState
          icon={<UserCog size={20} />}
          title="No users yet"
          description="Create the first login account to grant POS access."
          action={
            <PermissionGate permission="user.create">
              <Button
                leftIcon={<Plus size={16} />}
                onClick={() => {
                  setEditing(null);
                  setFormOpen(true);
                }}
              >
                Add User
              </Button>
            </PermissionGate>
          }
        />
      ) : (
        <Table
          columns={columns}
          rows={users}
          loading={loading}
          empty="No users match your search."
          pagination={{
            page: meta.page,
            pageSize: meta.limit,
            total: meta.total,
            onPageChange: (p: number) => setPage(p),
          }}
        />
      )}

      <UserFormSlideOver
        open={formOpen}
        onClose={() => setFormOpen(false)}
        initialValue={editing}
        roles={roles}
        onSaved={fetchUsers}
      />

      <ConfirmDialog
        open={!!confirm}
        onClose={() => setConfirm(null)}
        title={
          confirm?.type === 'force_logout'
            ? `Force logout ${confirm?.user?.username}?`
            : `Deactivate ${confirm?.user?.username}?`
        }
        description={
          confirm?.type === 'force_logout'
            ? 'All of this user’s active sessions will be ended immediately.'
            : 'This user will be unable to sign in. You can reactivate them later by editing their account.'
        }
        confirmLabel={confirm?.type === 'force_logout' ? 'Force logout' : 'Deactivate'}
        variant={confirm?.type === 'deactivate' ? 'danger' : 'primary'}
        onConfirm={runConfirm}
        loading={actionLoading}
      />
    </div>
  );
}
