#!/usr/bin/env bash
# 只在新的用户和网络命名空间中修改 lo，宿主网卡和路由保持原样。
set -euo pipefail
cd "$(dirname "$0")/.."
peer="${LUMEN_ROOM_PEER:-apps/desktop/native-transport/target/release/examples/room_peer}"
test -x "$peer"
for profile in loopback ipv6 delayed mobile; do
  echo "network=$profile"
  unshare --user --map-root-user --net bash -euo pipefail -c '
    ip link set lo up
    bind=127.0.0.1
    case "$1" in
      ipv6) bind=::1 ;;
      delayed) tc qdisc add dev lo root netem delay 20ms limit 4000 ;;
      mobile) tc qdisc add dev lo root netem delay 35ms 4ms loss 0.25% rate 40mbit limit 2000 ;;
    esac
    for engine in rtc quic; do
      python3 scripts/native-transfer-bench.py --peer "$2" --engine "$engine" --mib "$3" --bind "$bind"
    done
  ' test "$profile" "$peer" "${LUMEN_BENCH_MIB:-16}"
done
