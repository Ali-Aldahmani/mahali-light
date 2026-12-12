'use client';

// Restore from a backup file the operator picks (plan §9.5): moving a shop
// to a new PC, or a backup kept on a USB stick / e-mail. The server checks
// the file first and explains what it found; the restore runs only after
// the operator has read that and typed RESTORE.

import { useRef, useState } from 'react';
import { AlertTriangle, CheckCircle2, FileUp, ShieldAlert, XCircle } from 'lucide-react';
import Button from '../ui/Button';
import Input from '../ui/Input';
import { toast } from '@/store/toastStore';
import { formatDateTime } from '@/lib/utils/format';
import {
  cancelRestoreFile,
  checkRestoreFile,
  confirmRestoreFile,
  type RestoreFileVerdict,
} from '@/services/backupService';

const SIGNATURE_TEXT: Record<string, string> = {
  valid: 'Signature checked: made by this installation and not changed since.',
  unchecked: 'Signature not checked (made with another backup key).',
  unsigned: 'Not signed (made without a backup key).',
};

type Api = {
  check: (file: File, backupKey?: string, onProgress?: (p: number) => void) => Promise<RestoreFileVerdict>;
  confirm: (uploadId: string, acceptRisks: boolean) => Promise<any>;
  cancel: (uploadId: string) => Promise<any>;
};
const DEFAULT_API: Api = {
  check: checkRestoreFile,
  confirm: (id, accept) => confirmRestoreFile(id, accept),
  cancel: cancelRestoreFile,
};

export default function RestoreFromFileCard({
  api = DEFAULT_API,
  title = 'Restore from a file',
  intro = 'Use a backup file from a USB stick or another PC (for example when moving the shop to a new computer). The file is checked first. Nothing changes until you confirm.',
  stopNotice = 'All tills are signed out and the POS stops while restoring. Type RESTORE to continue.',
  onQueued,
}: {
  api?: Api;
  title?: string;
  intro?: string;
  stopNotice?: string;
  onQueued?: () => void;
} = {}) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [file, setFile] = useState<File | null>(null);
  const [backupKey, setBackupKey] = useState('');
  const [progress, setProgress] = useState<number | null>(null);
  const [verdict, setVerdict] = useState<RestoreFileVerdict | null>(null);
  const [accepted, setAccepted] = useState(false);
  const [typed, setTyped] = useState('');
  const [busy, setBusy] = useState(false);

  const reset = async () => {
    if (verdict?.uploadId) await api.cancel(verdict.uploadId).catch(() => {});
    setVerdict(null);
    setFile(null);
    setAccepted(false);
    setTyped('');
    setProgress(null);
    if (inputRef.current) inputRef.current.value = '';
  };

  const check = async () => {
    if (!file) return;
    setBusy(true);
    setProgress(0);
    try {
      setVerdict(await api.check(file, backupKey.trim() || undefined, setProgress));
    } catch (err: any) {
      toast.error(err?.message || 'The file could not be checked.');
    } finally {
      setBusy(false);
      setProgress(null);
    }
  };

  const restore = async () => {
    if (!verdict?.uploadId) return;
    setBusy(true);
    try {
      await api.confirm(verdict.uploadId, verdict.status === 'needs_confirm' ? accepted : false);
      if (onQueued) onQueued();
      else toast.success('Restore scheduled. Everyone is being warned; it starts in 2 minutes.');
      setVerdict(null);
      setFile(null);
      setTyped('');
      setAccepted(false);
    } catch (err: any) {
      toast.error(err?.message || 'The restore could not start.');
    } finally {
      setBusy(false);
    }
  };

  const canRestore = verdict && verdict.status !== 'rejected' && typed.trim().toUpperCase() === 'RESTORE'
    && (verdict.status === 'ok' || accepted);

  return (
    <section className="card p-5">
      <header className="mb-3 flex items-center gap-2">
        <FileUp size={16} className="text-accent" />
        <h2 className="text-sm font-semibold text-ink">{title}</h2>
      </header>
      <p className="mb-4 text-sm text-ink-muted">{intro}</p>

      {!verdict && (
        <div className="space-y-3">
          <input
            ref={inputRef}
            type="file"
            accept=".gz,.enc,.tar,application/gzip"
            onChange={(e) => setFile(e.target.files?.[0] || null)}
            className="block w-full text-sm text-ink file:mr-3 file:rounded-control file:border-0 file:bg-surface-2 file:px-3 file:py-2 file:text-ink"
          />
          <Input
            type="password"
            label="Backup key (only for an encrypted backup from another PC)"
            value={backupKey}
            onChange={(e) => setBackupKey(e.target.value)}
            autoComplete="off"
          />
          <div className="flex items-center gap-3">
            <Button onClick={check} disabled={!file || busy}>
              <FileUp size={14} /> Check file
            </Button>
            {progress !== null && <span className="text-xs text-ink-muted">Uploading… {progress}%</span>}
          </div>
        </div>
      )}

      {verdict && (
        <div className="space-y-4 text-sm">
          <div className="rounded-card border border-border bg-surface-2/40 p-3">
            <p className="font-semibold text-ink">{verdict.summary.fileName}</p>
            <p className="text-xs text-ink-muted">
              {verdict.summary.shopName ? `${verdict.summary.shopName} · ` : ''}
              {verdict.summary.createdAt ? `made ${formatDateTime(verdict.summary.createdAt)} · ` : ''}
              {verdict.summary.appVersion ? `v${verdict.summary.appVersion} · ` : ''}
              {verdict.summary.type === 'full' ? 'Full (database + files)' : verdict.summary.type ? 'Database only' : ''}
            </p>
            {verdict.summary.signature && SIGNATURE_TEXT[verdict.summary.signature] && (
              <p className="mt-1 text-xs text-ink-muted">{SIGNATURE_TEXT[verdict.summary.signature]}</p>
            )}
          </div>

          {verdict.status === 'rejected' && (
            <div className="rounded-card border border-error-light bg-error-light/30 p-3 text-error">
              <p className="mb-1 flex items-center gap-2 font-semibold"><XCircle size={16} /> This file cannot be restored</p>
              <ul className="list-disc space-y-1 pl-5">{verdict.reasons.map((r) => <li key={r}>{r}</li>)}</ul>
            </div>
          )}

          {verdict.status === 'ok' && (
            <p className="flex items-center gap-2 text-success"><CheckCircle2 size={16} /> The file checked out.</p>
          )}

          {verdict.status !== 'rejected' && verdict.warnings.length > 0 && (
            <div className="rounded-card border border-warning-light bg-warning-light/30 p-3 text-warning">
              <p className="mb-1 flex items-center gap-2 font-semibold"><ShieldAlert size={16} /> Read before restoring</p>
              <ul className="list-disc space-y-1 pl-5">{verdict.warnings.map((w) => <li key={w}>{w}</li>)}</ul>
              {verdict.status === 'needs_confirm' && (
                <label className="mt-2 flex items-center gap-2 font-medium">
                  <input type="checkbox" checked={accepted} onChange={(e) => setAccepted(e.target.checked)} />
                  I understand. Restore this backup anyway.
                </label>
              )}
            </div>
          )}

          {verdict.status !== 'rejected' && (
            <div className="space-y-2">
              <p className="flex items-center gap-2 text-error">
                <AlertTriangle size={14} /> {stopNotice}
              </p>
              <Input value={typed} onChange={(e) => setTyped(e.target.value)} placeholder="RESTORE" autoComplete="off" />
            </div>
          )}

          <div className="flex items-center gap-3">
            <Button variant="secondary" onClick={reset} disabled={busy}>
              {verdict.status === 'rejected' ? 'Choose another file' : 'Cancel'}
            </Button>
            {verdict.status !== 'rejected' && (
              <Button variant="danger" onClick={restore} disabled={!canRestore || busy}>
                Restore this backup
              </Button>
            )}
          </div>
        </div>
      )}
    </section>
  );
}
