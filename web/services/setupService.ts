import http, { apiGet, apiPost } from './http';

export function getSetupStatus() {
  return apiGet('/setup/status');
}

// The setup code is printed in the server log / setup-code.txt; the server
// never hands it out over HTTP. Check it before the wizard continues.
export function verifySetupCode(code: string) {
  return apiPost('/setup/verify-code', { code });
}

export function completeSetup(payload, setupToken?: string) {
  const headers = setupToken ? { 'X-Setup-Token': setupToken } : undefined;
  return apiPost('/setup/complete', payload, headers ? { headers } : undefined);
}

export async function testServerConnection(baseUrl) {
  const url = `${baseUrl.replace(/\/$/, '')}/api/setup/ping`;
  const res = await http.get(url, { timeout: 5000 });
  return res.data?.data;
}

// First-run import of an existing installation's backup (plan Phase 8).
// Same checks as Settings -> Backup -> Restore from a file; the setup code
// stands in for an Admin sign-in.
export async function checkSetupImport(setupToken: string, file: File, backupKey?: string, onProgress?: (p: number) => void) {
  const fd = new FormData();
  if (backupKey) fd.append('backupKey', backupKey);
  fd.append('file', file);
  const res = await http.post('/setup/import', fd, {
    headers: { 'Content-Type': 'multipart/form-data', 'X-Setup-Token': setupToken },
    timeout: 0,
    onUploadProgress: (e: any) => {
      if (onProgress && e.total) onProgress(Math.round((e.loaded / e.total) * 100));
    },
  });
  return res.data?.data;
}
export function confirmSetupImport(setupToken: string, uploadId: string, acceptRisks: boolean) {
  return apiPost(`/setup/import/${uploadId}`, { confirm: 'RESTORE', acceptRisks }, { headers: { 'X-Setup-Token': setupToken } });
}
export function cancelSetupImport(setupToken: string, uploadId: string) {
  return http.delete(`/setup/import/${uploadId}`, { headers: { 'X-Setup-Token': setupToken } });
}
