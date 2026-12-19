#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
NATIVE_DIR="$ROOT_DIR/native"
APP_DIR="$ROOT_DIR/Aether.app"
MACOS_DIR="$APP_DIR/Contents/MacOS"
RES_DIR="$APP_DIR/Contents/Resources"
HELPERS_DIR="$RES_DIR/Helpers"
ICONSET_DIR="$NATIVE_DIR/Aether.iconset"

mkdir -p "$NATIVE_DIR/bin" "$MACOS_DIR" "$RES_DIR" "$HELPERS_DIR"

echo "1/4 Compiling native PDFKit helper (aether-pdf)..."
swiftc -O -framework PDFKit -framework CoreGraphics -framework ImageIO -framework UniformTypeIdentifiers \
  "$NATIVE_DIR/PDFHelper.swift" -o "$NATIVE_DIR/bin/aether-pdf"
cp "$NATIVE_DIR/bin/aether-pdf" "$HELPERS_DIR/aether-pdf"
chmod +x "$HELPERS_DIR/aether-pdf"
rm -f "$MACOS_DIR/aether-pdf"

echo "2/4 Generating Aether.icns icon..."
swiftc -O -framework AppKit -framework CoreGraphics \
  "$NATIVE_DIR/generate_icon.swift" -o "$NATIVE_DIR/bin/generate_icon"
rm -rf "$ICONSET_DIR"
mkdir -p "$ICONSET_DIR"
BASE_PNG="$NATIVE_DIR/bin/icon_1024.png"
"$NATIVE_DIR/bin/generate_icon" "$BASE_PNG"

for sz in 16 32 128 256 512; do
  sips -z "$sz" "$sz" "$BASE_PNG" --out "$ICONSET_DIR/icon_${sz}x${sz}.png" >/dev/null
  sz2=$((sz * 2))
  sips -z "$sz2" "$sz2" "$BASE_PNG" --out "$ICONSET_DIR/icon_${sz}x${sz}@2x.png" >/dev/null
done
iconutil -c icns "$ICONSET_DIR" -o "$RES_DIR/Aether.icns"
rm -rf "$ICONSET_DIR" "$BASE_PNG"

echo "3/4 Compiling native macOS app shell (Aether)..."
swiftc -O -parse-as-library -framework AppKit -framework WebKit -framework AVFoundation -framework UniformTypeIdentifiers -framework Security \
  "$NATIVE_DIR/AetherApp.swift" -o "$MACOS_DIR/Aether"
chmod +x "$MACOS_DIR/Aether"

echo "4/4 Writing and validating Info.plist..."
cat > "$APP_DIR/Contents/Info.plist" << 'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleDevelopmentRegion</key>
  <string>zh_TW</string>
  <key>CFBundleExecutable</key>
  <string>Aether</string>
  <key>CFBundleIconFile</key>
  <string>Aether</string>
  <key>CFBundleIdentifier</key>
  <string>app.aether.reader</string>
  <key>CFBundleInfoDictionaryVersion</key>
  <string>6.0</string>
  <key>CFBundleName</key>
  <string>Aether Reader</string>
  <key>CFBundleDisplayName</key>
  <string>Aether Reader</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleShortVersionString</key>
  <string>1.0.0</string>
  <key>CFBundleVersion</key>
  <string>1</string>
  <key>LSMinimumSystemVersion</key>
  <string>14.0</string>
  <key>NSHighResolutionCapable</key>
  <true/>
  <key>NSAppTransportSecurity</key>
  <dict>
    <key>NSAllowsLocalNetworking</key>
    <true/>
  </dict>
  <key>CFBundleDocumentTypes</key>
  <array>
    <dict>
      <key>CFBundleTypeName</key>
      <string>E-Book Document</string>
      <key>CFBundleTypeRole</key>
      <string>Viewer</string>
      <key>LSHandlerRank</key>
      <string>Alternate</string>
      <key>CFBundleTypeExtensions</key>
      <array>
        <string>epub</string>
        <string>pdf</string>
        <string>txt</string>
        <string>md</string>
        <string>markdown</string>
        <string>cbz</string>
        <string>docx</string>
        <string>html</string>
        <string>htm</string>
        <string>fb2</string>
        <string>mobi</string>
        <string>azw3</string>
        <string>prc</string>
      </array>
    </dict>
  </array>
</dict>
</plist>
PLIST

plutil -lint "$APP_DIR/Contents/Info.plist"
echo "Build complete: $APP_DIR"
