#!/usr/bin/env bash
set -euo pipefail

# Build a macOS .pkg installer wrapping the built Tauri .app bundle and postinstall script.
# Produces: <output-dir>/NetworkHelper.Desktop_<version>_<arch>.pkg (arch: aarch64 | x64)
#
# Usage:
#   bash scripts/build-macos-pkg.sh --target aarch64-apple-darwin --bundle-dir target/release/bundle
#   bash scripts/build-macos-pkg.sh --arch x64 --bundle-dir target/x86_64-apple-darwin/release/bundle

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"

TARGET_TRIPLE=""
ARCH_ARG=""
VERSION_ARG=""
BUNDLE_DIR=""
OUTPUT_DIR=""

while [ "$#" -gt 0 ]; do
  case "$1" in
    --target)
      TARGET_TRIPLE="${2:-}"
      shift 2
      ;;
    --arch)
      ARCH_ARG="${2:-}"
      shift 2
      ;;
    --version)
      VERSION_ARG="${2:-}"
      shift 2
      ;;
    --bundle-dir)
      BUNDLE_DIR="${2:-}"
      shift 2
      ;;
    --output-dir)
      OUTPUT_DIR="${2:-}"
      shift 2
      ;;
    -h|--help)
      echo "Usage: bash scripts/build-macos-pkg.sh [--target <triple>] [--arch aarch64|x64] [--version <ver>] [--bundle-dir <dir>] [--output-dir <dir>]"
      exit 0
      ;;
    *)
      echo "Unknown option: $1" >&2
      exit 1
      ;;
  esac
done

# Resolve architecture label (aarch64 | x64) and distribution hostArchitectures (arm64 | x86_64).
RAW_ARCH="${ARCH_ARG}"
if [ -z "$RAW_ARCH" ] && [ -n "$TARGET_TRIPLE" ]; then
  case "$TARGET_TRIPLE" in
    aarch64-apple-darwin) RAW_ARCH="aarch64" ;;
    x86_64-apple-darwin) RAW_ARCH="x64" ;;
    *)
      echo "Unsupported macOS target triple: ${TARGET_TRIPLE}" >&2
      exit 1
      ;;
  esac
fi
if [ -z "$RAW_ARCH" ]; then
  RAW_ARCH="$(uname -m)"
fi

case "$RAW_ARCH" in
  aarch64|arm64)
    ARCH_LABEL="aarch64"
    HOST_ARCH="arm64"
    ;;
  x64|x86_64|amd64)
    ARCH_LABEL="x64"
    HOST_ARCH="x86_64"
    ;;
  *)
    echo "Unsupported macOS architecture: ${RAW_ARCH}" >&2
    exit 1
    ;;
esac

if [ -z "$VERSION_ARG" ]; then
  VERSION_ARG="$(node -e 'const fs=require("node:fs"); console.log(JSON.parse(fs.readFileSync(process.argv[1], "utf8")).version);' "${REPO_ROOT}/src-tauri/tauri.conf.json")"
fi
if [ -z "$VERSION_ARG" ]; then
  echo "Failed to resolve application version." >&2
  exit 1
fi

if [ -z "$BUNDLE_DIR" ]; then
  if [ -n "$TARGET_TRIPLE" ] && [ -d "${REPO_ROOT}/target/${TARGET_TRIPLE}/release/bundle" ]; then
    BUNDLE_DIR="${REPO_ROOT}/target/${TARGET_TRIPLE}/release/bundle"
  else
    BUNDLE_DIR="${REPO_ROOT}/target/release/bundle"
  fi
fi

APP_PATH="${BUNDLE_DIR}/macos/NetworkHelper Desktop.app"
if [ -L "$APP_PATH" ] || [ ! -d "$APP_PATH" ]; then
  echo "Expected non-symlink .app bundle at ${APP_PATH}" >&2
  exit 1
fi

PREINSTALL_SRC="${REPO_ROOT}/scripts/macos-pkg/preinstall"
POSTINSTALL_SRC="${REPO_ROOT}/scripts/macos-pkg/postinstall"
if [ -L "$PREINSTALL_SRC" ] || [ ! -f "$PREINSTALL_SRC" ]; then
  echo "Expected non-symlink preinstall script at ${PREINSTALL_SRC}" >&2
  exit 1
fi
if [ -L "$POSTINSTALL_SRC" ] || [ ! -f "$POSTINSTALL_SRC" ]; then
  echo "Expected non-symlink postinstall script at ${POSTINSTALL_SRC}" >&2
  exit 1
fi

if [ -z "$OUTPUT_DIR" ]; then
  OUTPUT_DIR="${BUNDLE_DIR}/pkg"
fi
mkdir -p "$OUTPUT_DIR"

WORK_DIR="$(mktemp -d /tmp/nh-macos-pkg.XXXXXX)"
cleanup() {
  rm -rf "$WORK_DIR"
}
trap cleanup EXIT

PAYLOAD_ROOT="${WORK_DIR}/root"
SCRIPTS_DIR="${WORK_DIR}/scripts"
COMPONENT_PLIST="${WORK_DIR}/component.plist"
COMPONENT_PKG="${WORK_DIR}/NetworkHelper.Desktop.component.pkg"
DIST_XML="${WORK_DIR}/distribution.xml"
OUTPUT_PKG="${OUTPUT_DIR}/NetworkHelper.Desktop_${VERSION_ARG}_${ARCH_LABEL}.pkg"

mkdir -p "${PAYLOAD_ROOT}/Applications" "$SCRIPTS_DIR"

# Copy .app bundle preserving internal symlinks and permissions cleanly.
/usr/bin/ditto "$APP_PATH" "${PAYLOAD_ROOT}/Applications/NetworkHelper Desktop.app"
cp "$PREINSTALL_SRC" "${SCRIPTS_DIR}/preinstall"
cp "$POSTINSTALL_SRC" "${SCRIPTS_DIR}/postinstall"
chmod 0755 "${SCRIPTS_DIR}/preinstall" "${SCRIPTS_DIR}/postinstall"

# Disable bundle relocation so macOS Installer always installs to /Applications/NetworkHelper Desktop.app.
/usr/bin/pkgbuild --analyze --root "$PAYLOAD_ROOT" "$COMPONENT_PLIST"
/usr/libexec/PlistBuddy -c "Set :0:BundleIsRelocatable false" "$COMPONENT_PLIST" >/dev/null 2>&1 || true

/usr/bin/pkgbuild \
  --root "$PAYLOAD_ROOT" \
  --component-plist "$COMPONENT_PLIST" \
  --scripts "$SCRIPTS_DIR" \
  --identifier "org.networkhelper.desktop" \
  --version "$VERSION_ARG" \
  --install-location "/" \
  "$COMPONENT_PKG"

cat > "$DIST_XML" <<EOF
<?xml version="1.0" encoding="utf-8"?>
<installer-gui-script minSpecVersion="2">
  <title>NetworkHelper Desktop ${VERSION_ARG}</title>
  <options customize="never" require-scripts="false" hostArchitectures="${HOST_ARCH}"/>
  <domains enable_localSystem="true" enable_currentUserHome="false" enable_anywhere="false"/>
  <choices-outline>
    <line choice="default">
      <line choice="org.networkhelper.desktop"/>
    </line>
  </choices-outline>
  <choice id="default"/>
  <choice id="org.networkhelper.desktop" visible="false">
    <pkg-ref id="org.networkhelper.desktop"/>
  </choice>
  <pkg-ref id="org.networkhelper.desktop" version="${VERSION_ARG}" onConclusion="none">NetworkHelper.Desktop.component.pkg</pkg-ref>
</installer-gui-script>
EOF

rm -f "$OUTPUT_PKG"
/usr/bin/productbuild \
  --distribution "$DIST_XML" \
  --package-path "$WORK_DIR" \
  "$OUTPUT_PKG"

echo "Built macOS installer package: ${OUTPUT_PKG}"
