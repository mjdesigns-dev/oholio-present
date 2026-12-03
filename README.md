# Oholio Present

Worship presentation software for church services: lyrics, scripture, media and live video on every screen.
Made by [MJ Designs](https://mjdesigns.media).

**Download:** https://mjdesigns-dev.github.io/oholio-present/

## How this project is laid out
- `app/index.html` is the whole app (one file).
- `main.js` and `preload.js` turn it into a desktop app with Electron: output screens fill their display,
  window sharing for Zoom, downloads go to the Downloads folder, and automatic updates.
- `docs/` is the download page, published with GitHub Pages.
- `.github/workflows/release.yml` builds the Windows installer and the Mac disk image and publishes them
  on the Releases page whenever a version tag is pushed.

## Putting out a new version
1. Change `"version"` in `package.json` (for example to `1.0.1`) and `APP_VERSION` in `app/index.html` to match.
2. Commit and push to `main`. Because `package.json` changed, the build starts by itself.
3. The Actions tab shows the build (about 10 to 15 minutes). When it finishes, version `v1.0.1` is on the Releases page,
   the download page links to it, Windows copies update themselves, and Mac copies show a Download notice.

## Signing (optional, later)
The builds are unsigned, so Windows and macOS show a one-time warning on first install.
With an Apple Developer ID: set `mac.identity` to the certificate name, set `hardenedRuntime` to `true`,
add a zip target, and add notarization. Mac copies can then update themselves too.
