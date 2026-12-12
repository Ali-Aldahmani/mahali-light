'use client';

import { useEffect, useMemo, useState } from 'react';
import {
  Activity, Database, Server, ShieldCheck, Trash2, History, FolderOpen,
} from 'lucide-react';
import PageHeader from '@/components/ui/PageHeader';
import Button from '@/components/ui/Button';
import Input from '@/components/ui/Input';
import Tabs from '@/components/ui/Tabs';
import RequirePermission from '@/components/guards/RequirePermission';
import { useAuthStore } from '@/store/authStore';
import { useBackupStore } from '@/store/backupStore';
import BackupStatusCard from '@/components/backup/BackupStatusCard';
import BackupJobRow from '@/components/backup/BackupJobRow';
import RetentionSlider from '@/components/backup/RetentionSlider';
import RestoreConfirmModal from '@/components/backup/RestoreConfirmModal';
import RestoreFromFileCard from '@/components/backup/RestoreFromFileCard';
import ServerFolderPicker from '@/components/backup/ServerFolderPicker';
import { downloadBackup } from '@/services/backupService';
import { toast } from '@/store/toastStore';
import Skeleton from '@/components/ui/skeleton';

const TABS = [
  { value: 'status', label: 'Status', icon: <Activity size={14} /> },
  { value: 'history', label: 'History', icon: <History size={14} /> },
  { value: 'settings', label: 'Settings', icon: <Database size={14} /> },
];

function Toggle({
  checked,
  onChange,
  label,
  helper,
  disabled = false,
}: {
  checked: boolean;
  onChange?: (v: boolean) => void;
  label: string;
  helper?: string;
  disabled?: boolean;
}) {
  return (
    <label
      className={`flex items-center justify-between gap-3 rounded-card border border-border bg-surface px-3 py-2.5 ${
        disabled ? 'opacity-60 cursor-not-allowed' : 'cursor-pointer'
      }`}
    >
      <span>
        <span className="block text-sm font-medium text-ink">{label}</span>
        {helper && <span className="block text-xs text-ink-muted">{helper}</span>}
      </span>
      <span
        role="switch"
        aria-checked={checked}
        aria-disabled={disabled}
        onClick={() => !disabled && onChange?.(!checked)}
        className={`relative inline-flex h-5 w-9 shrink-0 items-center rounded-full transition-colors ${
          checked ? 'bg-accent' : 'bg-surface-2'
        }`}
      >
        <span
          className={`inline-block h-4 w-4 transform rounded-full bg-white shadow transition-transform ${
            checked ? 'translate-x-4' : 'translate-x-0.5'
          }`}
        />
      </span>
    </label>
  );
}

function BackupSettingsPageInner() {
  const role = useAuthStore((s) => s.user?.role);
  const hasPerm = useAuthStore((s) => s.hasPermission);
  const canConfigure = role === 'Admin' || hasPerm('backup.configure');
  const canRestore = role === 'Admin' || hasPerm('backup.restore');
  const canDownload = hasPerm('backup.download');

  const [tab, setTab] = useState('status');
  const [draft, setDraft] = useState<Record<string, any> | null>(null);
  const [restoreJob, setRestoreJob] = useState<any>(null);
  const [nasTesting, setNasTesting] = useState(false);

  const jobs = useBackupStore((s) => s.jobs);
  const loadingJobs = useBackupStore((s) => s.loadingJobs);
  const settings = useBackupStore((s) => s.settings);
  const destinations = useBackupStore((s) => s.destinations);
  const diskUsage = useBackupStore((s) => s.diskUsage);
  const usbDrives = useBackupStore((s) => s.usbDrives);

  const fetchJobs = useBackupStore((s) => s.fetchJobs);
  const fetchSettings = useBackupStore((s) => s.fetchSettings);
  const fetchDestinations = useBackupStore((s) => s.fetchDestinations);
  const fetchDiskUsage = useBackupStore((s) => s.fetchDiskUsage);
  const fetchUsbDrives = useBackupStore((s) => s.fetchUsbDrives);
  const runBackup = useBackupStore((s) => s.runBackup);
  const saveSettings = useBackupStore((s) => s.saveSettings);
  const testNas = useBackupStore((s) => s.testNasConnection);
  const triggerRestore = useBackupStore((s) => s.triggerRestore);
  const cleanupRetention = useBackupStore((s) => s.cleanupRetention);

  useEffect(() => {
    fetchJobs();
    fetchSettings();
    fetchDestinations();
    fetchDiskUsage();
    fetchUsbDrives();
    const id = setInterval(() => {
      fetchDestinations();
      fetchDiskUsage();
      fetchUsbDrives();
    }, 30000);
    return () => clearInterval(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (settings && !draft) setDraft({ ...settings });
  }, [settings, draft]);

  const lastJob = jobs?.[0] || null;
  const isRunning = useMemo(() => jobs?.some((j: any) => j.status === 'running'), [jobs]);

  // Poll for running jobs.
  useEffect(() => {
    if (!isRunning) return undefined;
    const id = setInterval(() => fetchJobs(), 5000);
    return () => clearInterval(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isRunning]);

  const dirty = useMemo(() => {
    if (!draft || !settings) return false;
    const compareKeys = [
      'schedule_6h_enabled', 'schedule_nightly_enabled', 'schedule_weekly_enabled', 'schedule_monthly_enabled',
      'local_enabled', 'local_path',
      'nas_enabled', 'nas_ip', 'nas_path',
      'usb_enabled', 'usb_auto_detect',
      'retention_6h_days', 'retention_nightly_days', 'retention_weekly_weeks',
      'notify_on_success', 'notify_on_failure',
      'compression_enabled', 'compression_level',
      'encryption_enabled',
      'pg_dump_path', 'pg_restore_path',
    ];
    return compareKeys.some((k) => draft[k] !== settings[k])
      || (draft.nas_password && draft.nas_password.length > 0);
  }, [draft, settings]);

  const handleSave = async () => {
    if (!draft) return;
    const patch: Record<string, any> = {};
    Object.keys(draft).forEach((k) => {
      if (k === 'updated_at' || k === 'id') return;
      patch[k] = draft[k];
    });
    if (!patch.nas_password) delete patch.nas_password;
    await saveSettings(patch);
    setDraft((d) => ({ ...d, nas_password: '' }));
    fetchSettings();
  };

  const handleDownload = async (job: any) => {
    try {
      await downloadBackup(job.id, job.job_number, job.local_file_path);
    } catch (err: any) {
      toast.error(err.message || 'Download failed.');
    }
  };

  const handleConfirmRestore = async (job: any) => {
    setRestoreJob(null);
    await triggerRestore(job.id, 120);
  };

  if (!draft) {
    return (
      <div className="rounded-card border border-border bg-surface p-5">
        <Skeleton lines={6} label="Loading backup settings" />
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <PageHeader
        title="Backup & restore"
        subtitle="Manage scheduled backups, off-site copies, retention and disaster recovery."
      />

      <Tabs items={TABS} value={tab} onChange={setTab} />

      {tab === 'status' && (
        <BackupStatusCard
          lastJob={lastJob}
          diskUsage={diskUsage}
          destinations={destinations}
          settings={settings}
          isRunning={isRunning}
          onRunBackup={(t: any) => runBackup(t)}
        />
      )}

      {tab === 'history' && (
        <div className="card overflow-hidden">
          <div className="flex items-center justify-between border-b border-border px-4 py-3">
            <h2 className="text-sm font-semibold text-ink">Backup history</h2>
            <Button variant="ghost" size="sm" onClick={() => fetchJobs()}>
              Refresh
            </Button>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-left text-sm">
              <thead className="bg-surface-2 text-xs uppercase tracking-wide text-ink-muted">
                <tr>
                  <th className="px-3 py-2">Job</th>
                  <th className="px-3 py-2">Started</th>
                  <th className="px-3 py-2">Size</th>
                  <th className="px-3 py-2">Destinations</th>
                  <th className="px-3 py-2">Status</th>
                  <th className="px-3 py-2 text-right">Actions</th>
                </tr>
              </thead>
              <tbody>
                {loadingJobs && (
                  <tr>
                    <td className="px-3 py-4" colSpan={6}>
                      <Skeleton lines={4} label="Loading backup history" />
                    </td>
                  </tr>
                )}
                {!loadingJobs && (!jobs || jobs.length === 0) && (
                  <tr>
                    <td className="px-3 py-6 text-center text-ink-muted" colSpan={6}>
                      No backups have been run yet.
                    </td>
                  </tr>
                )}
                {jobs?.map((job: any) => (
                  <BackupJobRow
                    key={job.id}
                    job={job}
                    canDownload={canDownload}
                    canRestore={canRestore}
                    onDownload={handleDownload}
                    onRestore={(j: any) => setRestoreJob(j)}
                  />
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {tab === 'history' && role === 'Admin' && canRestore && <RestoreFromFileCard />}

      {tab === 'settings' && (
        <SettingsForm
          draft={draft}
          setDraft={setDraft}
          canConfigure={canConfigure}
          isAdmin={role === 'Admin'}
          usbDrives={usbDrives}
          nasTesting={nasTesting}
          onTestNas={async () => {
            setNasTesting(true);
            try {
              await testNas({
                nas_ip: draft.nas_ip,
                nas_path: draft.nas_path,
              });
            } finally {
              setNasTesting(false);
            }
          }}
          onRetentionCleanup={cleanupRetention}
        />
      )}

      {tab === 'settings' && dirty && canConfigure && (
        <div className="sticky bottom-4 z-10 flex justify-end">
          <div className="card flex items-center gap-3 px-4 py-3 shadow-pop">
            <span className="text-sm text-ink-muted">You have unsaved changes.</span>
            <Button variant="secondary" onClick={() => setDraft({ ...settings, nas_password: '' })}>
              Discard
            </Button>
            <Button onClick={handleSave}>
              <ShieldCheck size={14} /> Save settings
            </Button>
          </div>
        </div>
      )}

      <RestoreConfirmModal
        open={Boolean(restoreJob)}
        job={restoreJob}
        onCancel={() => setRestoreJob(null)}
        onConfirm={handleConfirmRestore}
      />
    </div>
  );
}

function SectionCard({ title, icon, children }: { title: string; icon?: React.ReactNode; children: React.ReactNode }) {
  return (
    <section className="card p-5">
      <header className="mb-3 flex items-center gap-2">
        {icon}
        <h2 className="text-sm font-semibold text-ink">{title}</h2>
      </header>
      <div className="space-y-3">{children}</div>
    </section>
  );
}

function SettingsForm({
  draft,
  setDraft,
  canConfigure,
  isAdmin,
  usbDrives,
  nasTesting,
  onTestNas,
  onRetentionCleanup,
}: {
  draft: Record<string, any>;
  setDraft: (updater: (d: any) => any) => void;
  canConfigure: boolean;
  isAdmin: boolean;
  usbDrives: any[];
  nasTesting: boolean;
  onTestNas: () => void;
  onRetentionCleanup: () => void;
}) {
  const set = (patch: Record<string, any>) => setDraft((d: any) => ({ ...d, ...patch }));
  const [pickingFolder, setPickingFolder] = useState(false);
  // Only an Admin can change backup locations (the server enforces it too).
  const canChoosePath = canConfigure && isAdmin;

  return (
    <div className="grid grid-cols-1 gap-4 xl:grid-cols-2">
      <SectionCard title="Schedules" icon={<Activity size={16} className="text-accent" />}>
        <Toggle
          checked={!!draft.schedule_6h_enabled}
          onChange={(v) => set({ schedule_6h_enabled: v })}
          label="6-hour DB backup"
          helper="Database-only sweep every 6 hours."
          disabled={!canConfigure}
        />
        <Toggle
          checked={!!draft.schedule_nightly_enabled}
          onChange={(v) => set({ schedule_nightly_enabled: v })}
          label="Nightly full backup"
          helper="Full backup at 02:00 every night."
          disabled={!canConfigure}
        />
        <Toggle
          checked={!!draft.schedule_weekly_enabled}
          onChange={(v) => set({ schedule_weekly_enabled: v })}
          label="Weekly full backup"
          helper="Full backup every Sunday at 03:00."
          disabled={!canConfigure}
        />
        <Toggle
          checked={!!draft.schedule_monthly_enabled}
          onChange={(v) => set({ schedule_monthly_enabled: v })}
          label="Monthly archive"
          helper="Permanent archive on the 1st of each month."
          disabled={!canConfigure}
        />
      </SectionCard>

      <SectionCard title="Destinations" icon={<Server size={16} className="text-accent" />}>
        <Toggle
          checked={!!draft.local_enabled}
          onChange={(v) => set({ local_enabled: v })}
          label="Local disk"
          helper="Stores backups on the server PC."
          disabled={!canConfigure}
        />
        <div className="flex flex-col gap-1.5">
          <label htmlFor="backup-local-path" className="text-sm font-medium text-ink">Local path</label>
          <div className="flex gap-2">
            <Input
              id="backup-local-path"
              value={draft.local_path || ''}
              onChange={(e: any) => set({ local_path: e.target.value })}
              disabled={!canChoosePath}
              placeholder="./backups"
              containerClassName="flex-1 min-w-0"
            />
            <Button
              variant="secondary"
              leftIcon={<FolderOpen size={15} />}
              onClick={() => setPickingFolder(true)}
              disabled={!canChoosePath}
            >
              Browse…
            </Button>
          </div>
          <p className="text-xs text-ink-muted">
            Click Browse to pick a folder on the server, or type the full path. Default ./backups.
          </p>
        </div>
        <ServerFolderPicker
          open={pickingFolder}
          initialPath={draft.local_path || ''}
          onCancel={() => setPickingFolder(false)}
          onSelect={(p) => {
            set({ local_path: p });
            setPickingFolder(false);
          }}
        />

        <div className="mt-4">
          <Toggle
            checked={!!draft.nas_enabled}
            onChange={(v) => set({ nas_enabled: v })}
            label="NAS (network storage)"
            helper="UNC or mounted share copy after each backup."
            disabled={!canConfigure}
        />
        </div>
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
          <Input
            label="NAS IP"
            value={draft.nas_ip || ''}
            onChange={(e: any) => set({ nas_ip: e.target.value })}
            placeholder="192.168.50.51"
            disabled={!canConfigure}
          />
          <Input
            label="NAS path"
            value={draft.nas_path || ''}
            onChange={(e: any) => set({ nas_path: e.target.value })}
            placeholder="/volume1/pos-backups"
            disabled={!canConfigure}
          />
        </div>
        {/* Username and password fields were here, but nothing ever used them. */}
        <p className="text-xs text-ink-muted">
          The server must already have access to this folder: sign in to the share or mount it on the server itself.
        </p>
        <Button
          variant="secondary"
          size="sm"
          onClick={onTestNas}
          loading={nasTesting}
          disabled={!draft.nas_enabled || !canConfigure}
        >
          Test NAS connection
        </Button>

        <div className="mt-4">
          <Toggle
            checked={!!draft.usb_enabled}
            onChange={(v) => set({ usb_enabled: v })}
            label="USB drive"
            helper="Copy to any plugged-in removable drive."
            disabled={!canConfigure}
        />
          <Toggle
            checked={!!draft.usb_auto_detect}
            onChange={(v) => set({ usb_auto_detect: v })}
            label="Auto-detect drives"
            helper="Disable to manually choose a drive only."
            disabled={!canConfigure}
        />
          <div className="mt-2 rounded-card border border-border bg-surface-2/40 p-3 text-xs text-ink-muted">
            {usbDrives?.length ? (
              <ul className="space-y-1">
                {usbDrives.map((d: any) => (
                  <li key={d.device}>
                    <span className="font-medium text-ink">{d.description}</span>{' '}
                    — {d.mountpoint}
                  </li>
                ))}
              </ul>
            ) : (
              'No removable drives detected.'
            )}
          </div>
        </div>
      </SectionCard>

      <SectionCard title="Retention" icon={<Trash2 size={16} className="text-accent" />}>
        <RetentionSlider
          label="6-hour backups"
          value={draft.retention_6h_days}
          min={1}
          max={30}
          unit="days"
          onChange={(v: number) => set({ retention_6h_days: v })}
        />
        <RetentionSlider
          label="Nightly backups"
          value={draft.retention_nightly_days}
          min={7}
          max={120}
          unit="days"
          onChange={(v: number) => set({ retention_nightly_days: v })}
        />
        <RetentionSlider
          label="Weekly backups"
          value={draft.retention_weekly_weeks}
          min={4}
          max={52}
          unit="weeks"
          onChange={(v: number) => set({ retention_weekly_weeks: v })}
        />
        <RetentionSlider
          label="Monthly archives"
          value={120}
          min={120}
          max={120}
          unit="months"
          locked
          helper="Monthly archives are kept forever and never auto-purged."
        />
        <Button variant="secondary" size="sm" onClick={onRetentionCleanup} disabled={!canConfigure}>
          Run retention cleanup now
        </Button>
      </SectionCard>

      <SectionCard title="Compression & notifications" icon={<Database size={16} className="text-accent" />}>
        <Toggle
          checked={!!draft.compression_enabled}
          onChange={(v) => set({ compression_enabled: v })}
          label="Enable compression"
          helper="Smaller archives but slower CPU."
          disabled={!canConfigure}
        />
        <RetentionSlider
          label="Compression level"
          value={draft.compression_level}
          min={1}
          max={9}
          unit="(1 fast → 9 small)"
          onChange={(v: number) => set({ compression_level: v })}
        />
        <Toggle
          checked={!!draft.encryption_enabled}
          onChange={(v) => set({ encryption_enabled: v })}
          label="Encrypt backup archives"
          helper="AES-256 with the server's MAHALI_BACKUP_SECRET. Keep a copy of that secret off this server — without it, encrypted backups cannot be restored."
          disabled={!canConfigure}
        />
        <Toggle
          checked={!!draft.notify_on_success}
          onChange={(v) => set({ notify_on_success: v })}
          label="Notify on success"
          disabled={!canConfigure}
        />
        <Toggle
          checked={!!draft.notify_on_failure}
          onChange={(v) => set({ notify_on_failure: v })}
          label="Notify on failure"
          disabled={!canConfigure}
        />
        <Input
          label="pg_dump path override"
          value={draft.pg_dump_path || ''}
          onChange={(e: any) => set({ pg_dump_path: e.target.value })}
          placeholder="(empty = use PATH)"
          hint="Optional. Use only if pg_dump is not on the server's PATH."
          disabled={!canConfigure}
        />
        <Input
          label="pg_restore path override"
          value={draft.pg_restore_path || ''}
          onChange={(e: any) => set({ pg_restore_path: e.target.value })}
          placeholder="(empty = use PATH)"
          disabled={!canConfigure}
        />
      </SectionCard>
    </div>
  );
}

export default function BackupSettingsPage() {
  return (
    <RequirePermission permission="backup.view">
      <BackupSettingsPageInner />
    </RequirePermission>
  );
}
