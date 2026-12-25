#!/usr/bin/env bash
# 普通版与双协议版共用 Debian 版本排序，下载文件名仍使用应用的原始版本。
set -euo pipefail

if [[ $# != 2 || ! -f "$1" ]]; then
  echo '需要唯一一个 Tauri 生成的 deb 文件和一个输出目录' >&2
  exit 1
fi
input=$1
output=${2:?请指定输出目录}
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
root="$work/package"
dpkg-deb --raw-extract "$input" "$root"
control="$root/DEBIAN/control"
version=$(sed -n 's/^Version: //p' "$control")
arch=$(sed -n 's/^Architecture: //p' "$control")
[[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$ && -n "$arch" ]]

# 已发布的 1.2.0-rc.N 被 dpkg 判为高于 1.2.0。仅这一系列加上修订后缀，
# 让已安装旧包的用户也能依次升级到新预发布版、正式版和后续版本。
stable=${version%%-*}
if [[ "$stable" == 1.2.0 ]]; then stable+=+lumen1; fi
deb_version=$stable
if [[ "$version" == *-* ]]; then deb_version+="~${version#*-}"; fi
sed -i "s/^Version: .*/Version: $deb_version/" "$control"

if [[ -x "$root/usr/bin/lumen-native" ]]; then
  # 新名称仅改变展示与下载文件名，沿用原包名以支持原地升级。
  sed -i 's/^Package: .*/Package: lumen-native/' "$control"
  filename="SendShuttle Native_${version}_${arch}.deb"
else
  test -x "$root/usr/bin/lumen-desktop"
  filename="SendShuttle_${version}_${arch}.deb"
  sed -i 's/^Package: .*/Package: lumen-desktop/' "$control"
  # 保留 Tauri 的 bin/ 与 lib/ 相对位置，避免覆盖系统的 /usr/bin/node。
  mkdir -p "$root/usr/lib/lumen-desktop/lib"
  mv "$root/usr/bin" "$root/usr/lib/lumen-desktop/bin"
  mv "$root/usr/lib/SendShuttle" "$root/usr/lib/lumen-desktop/lib/"
  mkdir "$root/usr/bin"
  ln -s ../lib/lumen-desktop/bin/lumen-desktop "$root/usr/bin/lumen-desktop"
fi
(
  cd "$root"
  find usr -type f -print0 | LC_ALL=C sort -z | xargs -0 md5sum > DEBIAN/md5sums
)

dpkg-deb --root-owner-group -Zgzip --build "$root" "$work/$filename"
actual=$(dpkg-deb -f "$work/$filename" Version)
if [[ "$version" == *-* ]]; then dpkg --compare-versions "$actual" lt "$stable"; fi
if [[ "$stable" == 1.2.0+lumen1 ]]; then dpkg --compare-versions "$actual" gt 1.2.0-rc.7; fi
mkdir -p "$output"
mv "$work/$filename" "$output/"
