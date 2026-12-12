import { apiGet, apiPost } from './http';

export type LicenseState = 'valid' | 'grace' | 'expired' | 'wrong_machine' | 'invalid' | 'missing';

export interface LicenseStatus {
  required: boolean;
  state: LicenseState;
  writable: boolean;
  plan: 'short' | 'long' | 'lifetime' | null;
  expiresAt: string | null;
  updatesUntil: string | null;
  daysLeft: number | null;
  graceDaysLeft: number | null;
  warn: boolean;
}

export interface LicenseDetail extends Partial<LicenseStatus> {
  id?: string;
  shop?: string;
  issuedAt?: string;
  tills?: number | null;
  reason?: string;
}

export function getLicenseStatus() {
  return apiGet<LicenseStatus>('/license/status');
}

export function getLicense() {
  return apiGet<LicenseDetail>('/license');
}

export function getRequestCode() {
  return apiGet<{ requestCode: string }>('/license/request-code');
}

export function activateLicense(code: string) {
  return apiPost<LicenseDetail>('/license/activate', { code });
}

/** One line for the banner / page header, or null when nothing to say. */
export function licenseMessage(s: LicenseStatus | null): { tone: 'warn' | 'error'; text: string } | null {
  if (!s || !s.required) return null;
  switch (s.state) {
    case 'valid':
      return s.warn && s.daysLeft != null
        ? { tone: 'warn', text: `The license ends in ${s.daysLeft} day${s.daysLeft === 1 ? '' : 's'}. Renew it to keep recording sales.` }
        : null;
    case 'grace':
      return { tone: 'warn', text: `The license has ended. Sales stay open for ${s.graceDaysLeft ?? 0} more day${s.graceDaysLeft === 1 ? '' : 's'} — renew it now.` };
    case 'expired':
      return { tone: 'error', text: 'The license has ended. New sales and stock changes are paused; reports, reprints and backups still work.' };
    case 'wrong_machine':
      return { tone: 'error', text: 'This license belongs to a different computer. New sales and stock changes are paused.' };
    case 'invalid':
      return { tone: 'error', text: 'The license could not be verified. New sales and stock changes are paused.' };
    case 'missing':
    default:
      return { tone: 'error', text: 'This copy is not activated yet. New sales and stock changes are paused until a license is entered.' };
  }
}
