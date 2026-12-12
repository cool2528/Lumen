#!/usr/bin/env bash
# 下载官方 NativeP2P Release 的 p2p_peer 作为 Tauri externalBin sidecar（与 fetch-node-sidecar.sh 对齐）。
# 需要 gh CLI 已登录（本地）或 GH_TOKEN 环境变量（CI）。
set -euo pipefail

TAG="${NATIVEP2P_TAG:-v0.3.2}"
REPO="cool2528/native-p2p"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
DEST_DIR="$ROOT/apps/desktop/src-tauri/binaries"

OS_RAW="$(uname -s)"
ARCH_RAW="$(uname -m)"
case "$OS_RAW" in
  Darwin) OS=macos ;;
  Linux) OS=linux ;;
  MINGW*|MSYS*|CYGWIN*) OS=windows ;;
  *) echo "unsupported OS: $OS_RAW" >&2; exit 1 ;;
esac
case "$ARCH_RAW" in
  arm64|aarch64) ARCH=arm64 ;;
  x86_64|amd64) ARCH=x64 ;;
  *) echo "unsupported arch: $ARCH_RAW" >&2; exit 1 ;;
esac

case "$OS-$ARCH" in
  macos-arm64) TRIPLE=aarch64-apple-darwin; ASSET="native-p2p-macos-arm64.tar.gz" ;;
  macos-x64) TRIPLE=x86_64-apple-darwin; ASSET="native-p2p-macos-x64.tar.gz" ;;
  linux-arm64) TRIPLE=aarch64-unknown-linux-gnu; ASSET="native-p2p-linux-arm64.tar.gz" ;;
  linux-x64) TRIPLE=x86_64-unknown-linux-gnu; ASSET="native-p2p-linux-x64.tar.gz" ;;
  windows-x64) TRIPLE=x86_64-pc-windows-msvc; ASSET="native-p2p-windows-x64.zip" ;;
  *) echo "no NativeP2P package for $OS-$ARCH" >&2; exit 1 ;;
esac

EXT=""
BIN_NAME="p2p_peer"
if [ "$OS" = "windows" ]; then
  EXT=".exe"
  BIN_NAME="p2p_peer.exe"
fi
DEST="$DEST_DIR/p2p-peer-${TRIPLE}${EXT}"
WANT_VER="${TAG#v}"
if [ -x "$DEST" ]; then
  CUR_VER="$("$DEST" --version 2>&1 || true)"
  if printf '%s' "$CUR_VER" | grep -Fq "$WANT_VER"; then
    echo "native-p2p sidecar up to date ($WANT_VER): $DEST"
    exit 0
  fi
  echo "updating native-p2p sidecar from ($CUR_VER) to $TAG"
fi

mkdir -p "$DEST_DIR"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
echo "downloading $REPO $TAG asset $ASSET"
gh release download "$TAG" -R "$REPO" --pattern "$ASSET" -D "$TMP"
if [ "$OS" = "windows" ]; then
  if command -v unzip >/dev/null 2>&1; then
    unzip -q "$TMP/$ASSET" -d "$TMP/x"
  else
    WIN_TMP="$(cygpath -w "$TMP" 2>/dev/null || echo "$TMP")"
    powershell.exe -NoProfile -Command "Expand-Archive -LiteralPath '$WIN_TMP\\$ASSET' -DestinationPath '$WIN_TMP\\x' -Force"
  fi
else
  mkdir -p "$TMP/x"
  tar -xzf "$TMP/$ASSET" -C "$TMP/x"
fi
FOUND="$(find "$TMP/x" -name "$BIN_NAME" -type f | head -1)"
if [ -z "$FOUND" ]; then
  echo "p2p_peer not found in package" >&2
  exit 1
fi
cp "$FOUND" "$DEST"
chmod +x "$DEST"
"$DEST" --version
echo "native-p2p sidecar ready: $DEST"
