// electron-builder afterPack hook: puts back the link to packages/calls that
// before-pack.js swapped for a copy while the app was packed, and on macOS
// gives the app its Liquid Glass icon.
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// macOS 26 draws an old-style icon (icon.icns, made from icon.png) shrunk onto
// a gray rounded square. An Icon Composer .icon, compiled into Assets.car and
// named by CFBundleIconName, is drawn full size on its own white fill. Older
// macOS ignores CFBundleIconName and keeps using icon.icns.
// electron-builder 25 can't take a .icon itself, so it's compiled here, before
// signing (afterPack runs ahead of it).
const ICON_NAME = 'vibeconferencing-liquid-glass';
const ICON_SRC = path.join(__dirname, `${ICON_NAME}.icon`);

function addLiquidGlassIcon(context) {
  const app = path.join(context.appOutDir, `${context.packager.appInfo.productFilename}.app`);
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'om-icon-'));
  try {
    execFileSync('xcrun', [
      'actool', ICON_SRC,
      '--compile', out,
      '--output-partial-info-plist', path.join(out, 'partial.plist'),
      '--app-icon', ICON_NAME,
      '--include-all-app-icons',
      '--enable-on-demand-resources', 'NO',
      '--development-region', 'en',
      '--target-device', 'mac',
      '--minimum-deployment-target', '11.0',
      '--platform', 'macosx',
      '--errors', '--warnings',
    ], { stdio: ['ignore', 'pipe', 'inherit'] });
    const car = path.join(out, 'Assets.car');
    if (!fs.existsSync(car)) throw new Error('actool wrote no Assets.car');
    fs.copyFileSync(car, path.join(app, 'Contents', 'Resources', 'Assets.car'));
    const plist = path.join(app, 'Contents', 'Info.plist');
    try { execFileSync('plutil', ['-remove', 'CFBundleIconName', plist], { stdio: 'ignore' }); } catch { /* not there yet */ }
    execFileSync('plutil', ['-insert', 'CFBundleIconName', '-string', ICON_NAME, plist]);
    console.log('[after-pack] added the Liquid Glass icon (Assets.car, CFBundleIconName)');
  } finally {
    fs.rmSync(out, { recursive: true, force: true });
  }
}

exports.default = async function afterPack(context) {
  require('./before-pack.js').restoreCallsLink();
  console.log('[after-pack] relinked packages/calls');

  if (context.electronPlatformName !== 'darwin') return;
  try {
    addLiquidGlassIcon(context);
  } catch (err) {
    // A release must not quietly ship the gray-backed icon; a local build may,
    // so a Mac without a new enough Xcode can still build.
    if (process.env.CI) throw new Error(`[after-pack] Liquid Glass icon failed (needs Xcode 26+ actool): ${err.message}`);
    console.warn(`[after-pack] WARNING: Liquid Glass icon skipped, the app keeps icon.icns: ${err.message}`);
  }
};
