'use strict';
const q = new URLSearchParams(location.search);
document.getElementById('msg').textContent = q.get('message') || 'Starting…';
document.getElementById('detail').textContent = q.get('detail') || '';
if (q.get('error')) document.getElementById('spin').classList.add('hidden');
if (window.electron && window.electron.setup) {
  window.electron.setup.onStatus((m) => { document.getElementById('msg').textContent = m; });
}
