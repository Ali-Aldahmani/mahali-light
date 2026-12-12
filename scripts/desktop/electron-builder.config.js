'use strict';

// electron-builder configuration for the Windows installer (used by
// scripts/build-desktop.js, which stages the protected app tree first).

const path = require('path');

module.exports = ({ ROOT, STAGE, electronVersion }) => ({
  appId: 'com.bytecra.pos',
  productName: 'Bytecra POS',
  copyright: 'Copyright © Bytecra',
  electronVersion,
  directories: { app: STAGE, output: path.join(ROOT, 'dist-desktop'), buildResources: path.join(ROOT, 'assets') },
  asar: true,
  // Hardening (design §8.5): the shipped exe cannot be used as a plain Node
  // runtime, takes no NODE_OPTIONS / --inspect, loads only its own app.asar,
  // and refuses an app.asar whose contents changed after signing.
  electronFuses: {
    runAsNode: false,
    enableNodeOptionsEnvironmentVariable: false,
    enableNodeCliInspectArguments: false,
    enableEmbeddedAsarIntegrityValidation: true,
    onlyLoadAppFromAsar: true,
    enableCookieEncryption: true,
    // grantFileProtocolExtraPrivileges stays on: the local setup / status
    // pages are file:// pages inside app.asar.
  },
  // Native modules must live outside the asar archive.
  asarUnpack: ['node_modules/sharp/**', 'node_modules/@img/**', 'node_modules/@node-rs/**'],
  files: ['**/*', '!**/*.map', '!**/*.md', '!**/test/**', '!**/tests/**'],
  extraResources: [
    { from: path.join(ROOT, 'vendor', 'postgres'), to: 'postgres' },
    { from: path.join(ROOT, 'web', '.next', 'standalone'), to: 'web', filter: ['**/*'] },
  ],
  win: {
    target: ['nsis'],
    icon: path.join(ROOT, 'assets', 'icon.ico'),
    artifactName: 'BytecraPOS-Setup-${version}.${ext}',
    // Signed when CSC_LINK / CSC_KEY_PASSWORD are set.
    signtoolOptions: { signingHashAlgorithms: ['sha256'], publisherName: ['Bytecra'] },
  },
  nsis: {
    oneClick: false,
    perMachine: true,
    allowElevation: true,
    allowToChangeInstallationDirectory: true,
    createDesktopShortcut: true,
    createStartMenuShortcut: true,
    shortcutName: 'Bytecra POS',
    deleteAppDataOnUninstall: false,
    include: path.join(ROOT, 'assets', 'installer.nsh'),
  },
  // Release feed for electron-updater (latest.yml + installer + blockmap).
  publish: [{ provider: 'github', owner: 'Ali-Aldahmani', repo: 'mahali-light', releaseType: 'release' }],
});
