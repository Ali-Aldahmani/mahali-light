'use client';

// First-run "Import from an existing installation" (plan Phase 8): moving a
// shop from the Docker version, or to a new PC. Restores a backup made by
// the old installation instead of setting up a new store, then waits for the
// server to come back and sends the operator to sign in with their old
// accounts.

import { useEffect, useState } from 'react';
import { CheckCircle2, Loader2 } from 'lucide-react';
import RestoreFromFileCard from '@/components/backup/RestoreFromFileCard';
import { cancelSetupImport, checkSetupImport, confirmSetupImport, getSetupStatus } from '@/services/setupService';

export default function SetupImportPanel({
  setupToken,
  onBack,
  onDone,
}: {
  setupToken: string;
  onBack: () => void;
  onDone: () => void;
}) {
  const [phase, setPhase] = useState<'choose' | 'restoring' | 'done'>('choose');
  const [message, setMessage] = useState('Restoring the backup…');

  useEffect(() => {
    if (phase !== 'restoring') return undefined;
    let stop = false;
    const tick = async () => {
      if (stop) return;
      try {
        const s: any = await getSetupStatus();
        if (s?.setup_completed) {
          setPhase('done');
          return;
        }
      } catch (err: any) {
        if (err?.code === 'BIZ_MAINTENANCE_MODE' || err?.status === 503) {
          setMessage(err.message || 'Restoring the backup…');
        } else {
          setMessage('The server is restarting with the imported data…');
        }
      }
      if (!stop) setTimeout(tick, 2000);
    };
    const t = setTimeout(tick, 1500);
    return () => { stop = true; clearTimeout(t); };
  }, [phase]);

  if (phase === 'done') {
    return (
      <div className="card max-w-md p-8 text-center">
        <CheckCircle2 size={48} className="mx-auto text-success" />
        <h1 className="mt-4 text-2xl font-semibold text-ink">Your shop is imported</h1>
        <p className="mt-2 text-sm text-ink-muted">
          Sign in with the same usernames and passwords as on the old installation.
        </p>
        <button
          type="button"
          className="mt-6 rounded-lg bg-accent px-6 py-3 text-sm font-semibold text-white"
          onClick={onDone}
        >
          Go to login →
        </button>
      </div>
    );
  }

  if (phase === 'restoring') {
    return (
      <div className="card max-w-md p-8 text-center">
        <Loader2 size={40} className="mx-auto animate-spin text-accent" />
        <h1 className="mt-4 text-xl font-semibold text-ink">Importing your shop</h1>
        <p className="mt-2 text-sm text-ink-muted">{message}</p>
        <p className="mt-4 text-xs text-ink-muted">Keep this window open. This can take a few minutes for a large shop.</p>
      </div>
    );
  }

  return (
    <div className="w-full max-w-xl space-y-3">
      <RestoreFromFileCard
        title="Import from an existing installation"
        intro="Moving from the Docker version or from another PC? Choose a full backup made there (Settings → Backup → Download). It is checked first; nothing changes until you confirm."
        stopNotice="This installation will be replaced by the backup's data, users and settings. Type RESTORE to continue."
        api={{
          check: (file, key, onProgress) => checkSetupImport(setupToken, file, key, onProgress),
          confirm: (id, accept) => confirmSetupImport(setupToken, id, accept),
          cancel: (id) => cancelSetupImport(setupToken, id),
        }}
        onQueued={() => setPhase('restoring')}
      />
      <button type="button" onClick={onBack} className="text-sm text-ink-muted hover:text-ink">
        ← Set up a new store instead
      </button>
    </div>
  );
}
