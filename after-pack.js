const { execFileSync } = require('child_process')
const path = require('path')

// Without an Apple Developer ID, electron-builder skips signing and leaves a broken
// seal that macOS reports as "damaged". An ad-hoc signature keeps the app openable.
// If a real identity is available, electron-builder re-signs over this afterwards.
exports.default = async ({ electronPlatformName, appOutDir, packager }) => {
  if (electronPlatformName !== 'darwin') return
  const appPath = path.join(appOutDir, `${packager.appInfo.productFilename}.app`)
  execFileSync('codesign', ['--force', '--deep', '--sign', '-', appPath], { stdio: 'inherit' })
}
