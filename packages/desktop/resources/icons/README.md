# Icons Placeholder

This directory contains placeholder icon files for electron-builder (§18.1).
Replace these with real designer assets before production release:

- `icon.png` (1024x1024 or 512x512, square PNG) — used by electron-builder to
  generate `icon.ico` (Windows) and `icon.icns` (macOS) automatically when
  the platform-specific icon is missing.
- `icon.ico` (Windows) — multi-resolution ICO (256x256 + 128x128 + 64x64 + 32x32 + 16x16)
- `icon.icns` (macOS) — Apple ICNS format

For v2 (designer-asset pass):
1. Drop real icons into this directory
2. Update `build.win.icon` / `build.mac.icon` paths if needed
3. Re-run `pnpm --filter @shanhai/desktop dist`
