#!/usr/bin/env bash
# 下载官方 Node.js 二进制作为 Tauri externalBin sidecar（本机 Homebrew 的 node 依赖 libnode dylib，不能单独分发）。
set -euo pipefail

VERSION="${NODE_VERSION:-22.14.0}"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
DEST_DIR="$ROOT/apps/desktop/src-tauri/binaries"

OS_RAW="$(uname -s)"
ARCH_RAW="$(uname -m)"
case "$OS_RAW" in
  Darwin) OS=darwin ;;
  Linux) OS=linux ;;
  MINGW*|MSYS*|CYGWIN*) OS=win ;;
  *) echo "unsupported OS: $OS_RAW" >&2; exit 1 ;;
esac
case "$ARCH_RAW" in
  arm64|aarch64) ARCH=arm64 ;;
  x86_64|amd64) ARCH=x64 ;;
  *) echo "unsupported arch: $ARCH_RAW" >&2; exit 1 ;;
esac

case "$OS-$ARCH" in
  darwin-arm64) TRIPLE=aarch64-apple-darwin; PKG="node-v${VERSION}-darwin-arm64.tar.gz" ;;
  darwin-x64) TRIPLE=x86_64-apple-darwin; PKG="node-v${VERSION}-darwin-x64.tar.gz" ;;
  linux-arm64) TRIPLE=aarch64-unknown-linux-gnu; PKG="node-v${VERSION}-linux-arm64.tar.gz" ;;
  linux-x64) TRIPLE=x86_64-unknown-linux-gnu; PKG="node-v${VERSION}-linux-x64.tar.gz" ;;
  win-x64) TRIPLE=x86_64-pc-windows-msvc; PKG="node-v${VERSION}-win-x64.zip" ;;
  *) echo "no Node package for $OS-$ARCH" >&2; exit 1 ;;
esac

EXT=""
[ "$OS" = "win" ] && EXT=".exe"
DEST="$DEST_DIR/node-${TRIPLE}${EXT}"
if [ -x "$DEST" ] && [ -s "$DEST.LICENSE" ]; then
  echo "sidecar exists: $DEST"
  exit 0
fi

mkdir -p "$DEST_DIR"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
URL="https://nodejs.org/dist/v${VERSION}/${PKG}"
echo "downloading $URL"
curl -fsSL "$URL" -o "$TMP/pkg.zip"
if [ "$OS" = "win" ]; then
  if command -v unzip >/dev/null 2>&1; then
    unzip -q "$TMP/pkg.zip" -d "$TMP"
  else
    WIN_TMP="$(cygpath -w "$TMP" 2>/dev/null || echo "$TMP")"
    powershell.exe -NoProfile -Command "Expand-Archive -LiteralPath '$WIN_TMP\\pkg.zip' -DestinationPath '$WIN_TMP' -Force"
  fi
else
  tar -xf "$TMP/pkg.zip" -C "$TMP"
fi
SRC="$TMP/node-v${VERSION}-${OS}-${ARCH}"
if [ "$OS" = "win" ]; then
  BIN="$SRC/node.exe"
else
  BIN="$SRC/bin/node"
fi
if [ -x "$DEST" ]; then
  # Older checkouts cached the executable without its accompanying license.
  if ! cmp -s "$BIN" "$DEST"; then
    echo "Cached Node differs from $PKG. Supply its matching license at $DEST.LICENSE." >&2
    exit 1
  fi
else
  cp "$BIN" "$DEST"
  chmod +x "$DEST"
fi
cp "$SRC/LICENSE" "$DEST.LICENSE"
"$DEST" --version
echo "sidecar ready: $DEST"
