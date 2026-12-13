'use strict';
const $ = (id) => document.getElementById(id);
let found = null;
const err = (m) => { $('err').textContent = m || ''; };

function confirmStep(server) {
  found = { host: server.host, port: server.port, fingerprint: server.fingerprint };
  $('code').textContent = server.code || '';
  $('fp').textContent = server.fingerprint;
  $('step1').classList.add('hidden');
  $('step2').classList.remove('hidden');
  err('');
}

async function search() {
  err('');
  $('none').classList.add('hidden');
  $('searching').classList.remove('hidden');
  $('list').textContent = '';
  let servers = [];
  try {
    servers = await window.electron.setup.discover();
  } catch (e) {
    servers = [];
  }
  $('searching').classList.add('hidden');
  if (!servers.length) { $('none').classList.remove('hidden'); return; }
  for (const s of servers) {
    const b = document.createElement('button');
    b.className = 'choice';
    const name = document.createElement('strong');
    name.textContent = s.name;
    const where = document.createElement('span');
    where.textContent = `${s.host}${s.port !== 443 ? `:${s.port}` : ''}`;
    b.append(name, where);
    b.addEventListener('click', () => confirmStep(s));
    $('list').append(b);
  }
}

$('again').addEventListener('click', search);
$('find').addEventListener('click', async () => {
  err('');
  $('find').disabled = true;
  try {
    const host = $('host').value.trim();
    const port = Number($('port').value) || 443;
    const r = await window.electron.setup.probe({ host, port });
    if (!r.ok) { err(r.error); return; }
    confirmStep({ host, port, fingerprint: r.caFingerprint, code: r.code });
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
search();
