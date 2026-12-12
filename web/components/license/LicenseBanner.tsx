'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { AlertTriangle } from 'lucide-react';
import { getLicenseStatus, licenseMessage, type LicenseStatus } from '@/services/licenseService';
import { useAuthStore } from '@/store/authStore';
import { cn } from '@/lib/utils/cn';

// Desktop installs only (the API reports required=false elsewhere): a strip
// above every page when the license is ending, ended or missing.
export default function LicenseBanner() {
  const [status, setStatus] = useState<LicenseStatus | null>(null);
  const permissions: string[] = useAuthStore((s: any) => s.permissions) || [];
  const canManage = permissions.includes('*') || permissions.includes('license.manage');

  useEffect(() => {
    let alive = true;
    const load = () => getLicenseStatus().then((s) => { if (alive) setStatus(s); }).catch(() => {});
    load();
    const t = setInterval(load, 15 * 60 * 1000);
    return () => { alive = false; clearInterval(t); };
  }, []);

  const msg = licenseMessage(status);
  if (!msg) return null;
  return (
    <div
      role="status"
      className={cn(
        'flex items-center gap-2 px-8 py-2 text-sm',
        msg.tone === 'error' ? 'bg-error/10 text-error' : 'bg-warning-light text-warning',
      )}
    >
      <AlertTriangle className="h-4 w-4 shrink-0" />
      <span className="flex-1">{msg.text}</span>
      {canManage ? (
        <Link href="/settings/license" className="font-medium underline">
          Open license
        </Link>
      ) : (
        <span>Ask your administrator.</span>
      )}
    </div>
  );
}
