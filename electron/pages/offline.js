'use strict';
const retry = () => window.electron.setup.retry();
document.getElementById('retry').addEventListener('click', retry);
document.getElementById('reset').addEventListener('click', () => window.electron.setup.resetPairing());
setTimeout(retry, 10000);
