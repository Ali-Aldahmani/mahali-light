'use strict';
document.querySelectorAll('button.choice').forEach((b) => {
  b.addEventListener('click', async () => {
    document.querySelectorAll('button.choice').forEach((x) => { x.disabled = true; });
    try {
      await window.electron.setup.chooseMode(b.dataset.mode);
    } catch (e) {
      document.getElementById('err').textContent = e.message || String(e);
      document.querySelectorAll('button.choice').forEach((x) => { x.disabled = false; });
    }
  });
});
