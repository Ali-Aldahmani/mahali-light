'use strict';
const $ = (id) => document.getElementById(id);
let found = null;
const err = (m) => { $('err').textContent = m || ''; };

$('find').addEventListener('click', async () => {
  err('');
  $('find').disabled = true;
  try {
    const host = $('host').value.trim();
    const port = Number($('port').value) || 443;
    const r = await window.electron.setup.probe({ host, port });
    if (!r.ok) { err(r.error); return; }
    found = { host, port, fingerprint: r.caFingerprint };
    $('fp').textContent = r.caFingerprint;
    $('step1').classList.add('hidden');
    $('step2').classList.remove('hidden');
  } catch (e) {
    err(e.message || String(e));
  } finally {
    $('find').disabled = false;
  }
});
$('back').addEventListener('click', () => { $('step2').classList.add('hidden'); $('step1').classList.remove('hidden'); err(''); });
$('confirm').addEventListener('click', async () => {
  $('confirm').disabled = true;
  const r = await window.electron.setup.pair(found).catch((e) => ({ ok: false, error: e.message }));
  if (!r.ok) { err(r.error); $('confirm').disabled = false; }
});
