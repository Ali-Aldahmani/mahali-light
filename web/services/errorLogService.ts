import http from './http';
import { getApiBase, PC_IDENTIFIER } from '@/lib/config';
import { useAuthStore } from '@/store/authStore';

function qs(params: Record<string, any>): string {
  const usp = new URLSearchParams();
  Object.entries(params || {}).forEach(([k, v]) => {
    if (v !== undefined && v !== null && v !== '') usp.set(k, String(v));
  });
  const s = usp.toString();
  return s ? `?${s}` : '';
}

export async function listErrorLogs(params) {
  const res = await http.get(`/error-logs${qs(params)}`);
  return { data: res.data?.data, meta: res.data?.meta };
}

export async function getErrorLog(id) {
  const res = await http.get(`/error-logs/${id}`);
  return res.data?.data;
}

export async function resolveErrorLog(id, resolutionNote) {
  const res = await http.put(`/error-logs/${id}/resolve`, {
    resolution_note: resolutionNote,
  });
  return res.data?.data;
}

export async function cleanupErrorLogs(days = 90) {
  const res = await http.delete(`/error-logs/cleanup?days=${days}`);
  return res.data?.data;
}

// A screen crashed (React error boundary): save it with the server's error
// logs so support sees browser/till crashes too (plan §10.3). Never throws.
let lastReport = '';
export function reportClientError(error: any, extra: { componentStack?: string | null; digest?: string } = {}) {
  try {
    if (typeof window === 'undefined' || !useAuthStore.getState().token) return;
    const message = String(error?.message || error || 'Unknown error').slice(0, 2000);
    const key = `${message}|${window.location.pathname}`;
    if (key === lastReport) return; // the same crash re-rendering
    lastReport = key;
    // Plain fetch, not the axios client: a crash report must never trigger
    // its toasts or sign-out handling.
    fetch(`${getApiBase()}/error-logs/client`, {
      method: 'POST',
      keepalive: true,
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${useAuthStore.getState().token}`,
        'X-PC-Identifier': (window.electron as any)?.pcIdentifier || PC_IDENTIFIER || '',
      },
      body: JSON.stringify({
        message,
        stack: error?.stack ? String(error.stack).slice(0, 8000) : null,
        componentStack: extra.componentStack ? String(extra.componentStack).slice(0, 4000) : null,
        digest: extra.digest || null,
        url: `${window.location.pathname}${window.location.search}`.slice(0, 500),
        source: window.electron ? 'desktop' : 'web',
        appVersion: (window.electron as any)?.appVersion || null,
      }),
    }).catch(() => {});
  } catch (_e) {
    /* reporting must never break the error screen */
  }
}

// One zip for support: errors with stack traces, versions, license, logs.
export async function downloadDiagnostics(days = 7) {
  const token = useAuthStore.getState().token;
  const from = new Date(Date.now() - days * 86400000).toISOString();
  const url = `${getApiBase()}/error-logs/diagnostics?from=${encodeURIComponent(from)}`;
  const filename = `bytecra-diagnostics-${new Date().toISOString().slice(0, 10)}.zip`;
  const ipc = typeof window !== 'undefined' && (window as any).electron;
  if (ipc && typeof ipc.downloadPdf === 'function') {
    return ipc.downloadPdf({ url, token, filename });
  }
  const res = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
  if (!res.ok) throw new Error(`Export failed (${res.status})`);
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
