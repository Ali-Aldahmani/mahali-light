import http, { apiGet, apiPost, apiPut, apiDelete, apiGetWithMeta } from './http';
import { getApiBase } from '@/lib/config';
import { useAuthStore } from '@/store/authStore';

function qs(params: Record<string, any>): string {
  const usp = new URLSearchParams();
  Object.entries(params || {}).forEach(([k, v]) => {
    if (v !== undefined && v !== null && v !== '') usp.set(k, String(v));
  });
  const s = usp.toString();
  return s ? `?${s}` : '';
}

export function listBackupJobs(params) {
  return apiGetWithMeta(`/backup/jobs${qs(params)}`);
}
export function getBackupJob(id) {
  return apiGet(`/backup/jobs/${id}`);
}
export function runManualBackup(type = 'db_only') {
  return apiPost(`/backup/run`, { type });
}
export function restoreBackup(jobId, confirmDelaySeconds = 120) {
  return apiPost(`/backup/restore/${jobId}`, {
    confirm: 'RESTORE',
    confirmDelaySeconds,
  });
}
export type RestoreFileVerdict = {
  uploadId: string | null;
  status: 'ok' | 'needs_confirm' | 'rejected';
  reasons: string[];
  warnings: string[];
  summary: {
    fileName?: string;
    appVersion?: string | null;
    createdAt?: string | null;
    shopName?: string | null;
    type?: string | null;
    signature?: 'valid' | 'invalid' | 'unsigned' | 'unchecked';
    sameShop?: boolean;
    currentHasData?: boolean;
  };
};

// Step 1 of restore-from-file: upload + server-side checks. Never restores.
export async function checkRestoreFile(
  file: File,
  backupKey?: string,
  onProgress?: (percent: number) => void,
): Promise<RestoreFileVerdict> {
  const fd = new FormData();
  if (backupKey) fd.append('backupKey', backupKey);
  fd.append('file', file);
  const res = await http.post('/backup/restore-from-file', fd, {
    headers: { 'Content-Type': 'multipart/form-data' },
    timeout: 0,
    onUploadProgress: (e: any) => {
      if (onProgress && e.total) onProgress(Math.round((e.loaded / e.total) * 100));
    },
  });
  return res.data?.data;
}
// Step 2: the restore itself (after the operator read the verdict).
export function confirmRestoreFile(uploadId: string, acceptRisks: boolean, confirmDelaySeconds = 120) {
  return apiPost(`/backup/restore-from-file/${uploadId}`, {
    confirm: 'RESTORE',
    acceptRisks,
    confirmDelaySeconds,
  });
}
export function cancelRestoreFile(uploadId: string) {
  return apiDelete(`/backup/restore-from-file/${uploadId}`);
}

export function getBackupSettings() {
  return apiGet(`/backup/settings`);
}
export function updateBackupSettings(patch) {
  return apiPut(`/backup/settings`, patch);
}
export function getDiskUsage() {
  return apiGet(`/backup/disk-usage`);
}
export function getDestinationsHealth() {
  return apiGet(`/backup/destinations`);
}
export function testNas(body) {
  return apiPost(`/backup/test-nas`, body);
}
export function listUsbDrives() {
  return apiGet(`/backup/usb-drives`);
}
export function getMaintenanceStatus() {
  return apiGet(`/backup/status`);
}
export function runRetentionCleanup() {
  return apiPost(`/backup/retention/cleanup`, {});
}

// Download a backup archive. We hand the browser a real download dialog
// when running in a regular tab, and the Electron save-dialog when the
// preload bridge is available.
export async function downloadBackup(jobId, jobNumber, localFilePath?: string | null) {
  const token = useAuthStore.getState().token;
  const url = `${getApiBase()}/backup/jobs/${jobId}/download`;
  // Encrypted archives keep their .enc suffix so nobody mistakes them for a
  // plain tarball (decrypt with scripts/decryptBackup.js).
  const ext = localFilePath?.endsWith('.enc') ? '.tar.gz.enc' : '.tar.gz';
  const filename = `${jobNumber || 'backup'}${ext}`;
  const ipc = typeof window !== 'undefined' && window.electron;
  if (ipc && typeof ipc.backupDownload === 'function') {
    return ipc.backupDownload({ url, token, filename, jobId });
  }
  if (ipc && typeof ipc.downloadPdf === 'function') {
    return ipc.downloadPdf({ url, token, filename });
  }
  const res = await fetch(url, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!res.ok) throw new Error(`Download failed (${res.status})`);
  const blob = await res.blob();
  const link = document.createElement('a');
  link.href = window.URL.createObjectURL(blob);
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  window.URL.revokeObjectURL(link.href);
  return { success: true };
}

// Folder picker for the Local path: folders on the server machine, since
// that is where backups are written. Admin only.
export interface ServerFolderListing {
  path: string;
  parent: string | null;
  folders: { name: string; path: string }[];
  truncated: boolean;
  writable: boolean;
  roots: { name: string; path: string }[];
  sep: string;
}
export function browseServerFolders(path?: string): Promise<ServerFolderListing> {
  return apiGet(`/backup/folders${qs({ path })}`);
}
export function createServerFolder(parent: string, name: string): Promise<ServerFolderListing> {
  return apiPost(`/backup/folders`, { parent, name });
}
