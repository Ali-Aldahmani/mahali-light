'use client';

import { useEffect, useState } from 'react';
import { KeyRound, Copy, CheckCircle2, ShieldAlert } from 'lucide-react';
import PageHeader from '@/components/ui/PageHeader';
import Button from '@/components/ui/Button';
import Badge from '@/components/ui/Badge';
import RequirePermission from '@/components/guards/RequirePermission';
import { toast } from '@/store/toastStore';
import { formatDateTime } from '@/lib/utils/format';
import {
  activateLicense,
  getLicense,
  getRequestCode,
  licenseMessage,
  type LicenseDetail,
} from '@/services/licenseService';

const PLAN: Record<string, string> = { short: 'Short term', long: 'Annual', lifetime: 'Lifetime' };

function LicenseInner() {
  const [lic, setLic] = useState<LicenseDetail | null>(null);
  const [requestCode, setRequestCode] = useState('');
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);

  const load = () => getLicense().then(setLic).catch((e: any) => toast.error(e.message));
  useEffect(() => {
    load();
    getRequestCode().then((r) => setRequestCode(r.requestCode)).catch(() => {});
  }, []);

  const activate = async () => {
    setBusy(true);
    try {
      const next = await activateLicense(code.trim());
      setLic(next);
      setCode('');
      toast.success('License activated.');
    } catch (e: any) {
      toast.error(e.message || 'That license code could not be accepted.');
    } finally {
      setBusy(false);
    }
  };

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(requestCode);
      toast.success('Request code copied.');
    } catch {
      toast.error('Copy failed — select the code and copy it by hand.');
    }
  };

  const msg = lic ? licenseMessage(lic as any) : null;
  const active = lic?.state === 'valid' || lic?.state === 'grace';

  return (
    <div className="space-y-6 max-w-3xl">
      <PageHeader title="License" subtitle="This server PC's Bytecra POS license. Tills are covered by it." />

      {lic && lic.required === false ? (
        <section className="card p-5 text-sm text-ink-muted">This installation does not use a license.</section>
      ) : null}

      <section className="card p-5 space-y-3">
        <h2 className="flex items-center gap-2 text-sm font-semibold text-ink">
          {active ? <CheckCircle2 className="h-4 w-4 text-success" /> : <ShieldAlert className="h-4 w-4 text-error" />}
          Current license
        </h2>
        {msg ? <p className={msg.tone === 'error' ? 'text-sm text-error' : 'text-sm text-warning'}>{msg.text}</p> : null}
        {lic?.plan ? (
          <dl className="grid grid-cols-2 gap-x-6 gap-y-2 text-sm">
            <dt className="text-ink-muted">Plan</dt>
            <dd><Badge>{PLAN[lic.plan] || lic.plan}</Badge></dd>
            <dt className="text-ink-muted">Licensed to</dt>
            <dd>{lic.shop || '—'}</dd>
            <dt className="text-ink-muted">Ends</dt>
            <dd>{lic.expiresAt ? formatDateTime(lic.expiresAt) : 'Never'}</dd>
            <dt className="text-ink-muted">Updates until</dt>
            <dd>{lic.updatesUntil ? formatDateTime(lic.updatesUntil) : lic.expiresAt ? 'While active' : 'Always'}</dd>
            <dt className="text-ink-muted">Tills</dt>
            <dd>{lic.tills == null ? 'Unlimited' : lic.tills}</dd>
            <dt className="text-ink-muted">License ID</dt>
            <dd className="font-mono text-xs">{lic.id}</dd>
          </dl>
        ) : (
          <p className="text-sm text-ink-muted">No license entered yet.</p>
        )}
      </section>

      <section className="card p-5 space-y-3">
        <h2 className="flex items-center gap-2 text-sm font-semibold text-ink">
          <KeyRound className="h-4 w-4" /> {active ? 'Renew or replace' : 'Activate'}
        </h2>
        <ol className="list-decimal pl-5 text-sm text-ink-muted space-y-1">
          <li>Copy this PC&apos;s request code and send it to your supplier.</li>
          <li>Paste the license code you receive below and press Activate.</li>
        </ol>
        <div className="rounded-lg bg-surface-2 p-3 font-mono text-xs break-all select-all">{requestCode || '…'}</div>
        <Button variant="secondary" size="sm" onClick={copy} disabled={!requestCode}>
          <Copy className="h-4 w-4" /> Copy request code
        </Button>
        <label className="block text-sm font-medium text-ink" htmlFor="license-code">License code</label>
        <textarea
          id="license-code"
          className="w-full rounded-lg border border-border p-3 font-mono text-xs"
          rows={4}
          spellCheck={false}
          placeholder="BPL1-…"
          value={code}
          onChange={(e) => setCode(e.target.value)}
        />
        <Button onClick={activate} loading={busy} disabled={!code.trim() || busy}>Activate</Button>
      </section>
    </div>
  );
}

export default function LicensePage() {
  return (
    <RequirePermission permission="license.manage">
      <LicenseInner />
    </RequirePermission>
  );
}
