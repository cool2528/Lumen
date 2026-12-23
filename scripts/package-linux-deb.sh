#!/usr/bin/env bash
# 普通版保留桌面上的中文名称。Debian 包名只能使用小写 ASCII 字母、数字和 +.-。
set -euo pipefail

input=${1:?请指定 Tauri 生成的普通版 deb}
output=${2:?请指定输出目录}
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
root="$work/package"
dpkg-deb --raw-extract "$input" "$root"
test -x "$root/usr/bin/lumen-desktop"
sed -i 's/^Package: .*/Package: lumen-desktop/' "$root/DEBIAN/control"

# 保留 Tauri 的 bin/ 和 lib/ 相对位置，避免内置 Node 覆盖系统的 /usr/bin/node。
(
  cd "$root"
  mkdir -p usr/lib/lumen-desktop/lib
  mv usr/bin usr/lib/lumen-desktop/bin
  mv "usr/lib/Lumen 流明" usr/lib/lumen-desktop/lib/
  mkdir usr/bin
  ln -s ../lib/lumen-desktop/bin/lumen-desktop usr/bin/lumen-desktop
  find usr -type f -print0 | LC_ALL=C sort -z | xargs -0 md5sum > DEBIAN/md5sums
)

mkdir -p "$output"
dpkg-deb --root-owner-group -Zgzip --build "$root" "$output/"
