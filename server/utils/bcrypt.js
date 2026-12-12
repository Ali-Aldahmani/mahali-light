'use strict';

// Password hashing. @node-rs/bcrypt ships prebuilt N-API binaries, so the
// desktop (Electron) build needs no native rebuild, and its hashes are the
// standard $2b$ format — every password hashed by the old `bcrypt` package
// still verifies. The old package raised a cost below 4 to 4 silently; this
// keeps that (tests run with BCRYPT_ROUNDS=1).
const nrs = require('@node-rs/bcrypt');

const clampCost = (cost) => Math.min(31, Math.max(4, Number(cost) || 12));

module.exports = {
  hash: (password, cost) => nrs.hash(String(password), clampCost(cost)),
  compare: (password, hash) => nrs.compare(String(password), String(hash)),
};
