#!/usr/bin/env bash
# 在 CI 的虚拟显示器上从空目录启动已安装程序，验证 Tauri 能找到包内资源。
set -euo pipefail
case "$1" in
  lumen-desktop) app_id=com.lumen.desktop; name='SendShuttle'; node=/usr/lib/lumen-desktop/bin/node ;;
  lumen-native) app_id=com.lumen.desktop.native; name='SendShuttle Native'; node=/usr/bin/lumen-native-node ;;
  *) exit 2 ;;
esac
launcher="/usr/share/applications/$name.desktop"
desktop-file-validate "$launcher"
grep -qx "Exec=$1" "$launcher"
verify=$(dpkg --verify "$1")
if [[ -n "$verify" ]]; then echo "$verify" >&2; exit 1; fi

index="$PWD/apps/web/dist/index.html"
profile=$(mktemp -d)
cd "$profile"
export HOME="$profile" XDG_DATA_HOME="$profile/data" XDG_CONFIG_HOME="$profile/config" XDG_CACHE_HOME="$profile/cache"
export GDK_BACKEND=x11 SENDSHUTTLE_URL=http://127.0.0.1
setsid "/usr/bin/$1" > startup.log 2>&1 &
pid=$!
cleanup() {
  if [[ $? != 0 ]]; then cat startup.log >&2; fi
  kill -- "-$pid" 2>/dev/null || true
  wait "$pid" 2>/dev/null || true
  rm -rf "$profile"
}
trap cleanup EXIT

log="$XDG_DATA_HOME/$app_id/diagnostics/lumen.log"
for _ in {1..120}; do
  if [[ -f "$log" ]] && grep -q '"event":"app.start"' "$log"; then break; fi
  kill -0 "$pid"
  sleep 0.25
done
grep -q '"event":"app.start"' "$log"
pgrep -P "$pid" -f "^$node " >/dev/null
port=$(sed -n 's|.*http://localhost:\([0-9]*\).*|\1|p' startup.log | head -1)
test -n "$port"
curl -fsS "http://127.0.0.1:$port/api/health"
curl -fsS "http://127.0.0.1:$port/" | cmp "$index" -
echo "$1 启动、内置 Node 和首页检查通过"
