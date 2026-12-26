# SendShuttle Native 桌面版

这份试用包把文件传输接入 NativeP2P。浏览器继续用内置 WebRTC，无需插件。桌面端可以用原生 WebRTC 和网页互传，也可以给另一台支持的桌面端走 QUIC。内置的 EasyTier 和 Tailscale 提供额外的文件通道。文字聊天、房间管理、文件卡片和信令仍走同一个房间服务。

## 快速试用

1. 打开 **SendShuttle Native**，直接点「创建新房间」。名字和房间号可自动生成。新装试用版默认使用「自动选择」，已有设置会保留，包括显式关闭的选项。普通版仍使用系统 WebRTC。
2. 想用内置新版房间服务完整验证时，第一台电脑先展开「更多连接方式」，选择「局域网」再建房。另一台设备扫码、用浏览器打开邀请，或者在客户端粘贴完整邀请链接。桌面端会显示目的地，点击加入才校验房间服务并临时连接，退出后恢复原服务。只输入房号时，双方需在同一服务上。
3. 选择、拖入、粘贴或从系统分享文件，核对收件人后点发送。首次建立 QUIC 或应用内组网配对时，两端通过当面或电话等独立渠道核对六位安全码。只有完全相同才点击「安全码一致」。不一致或无法确认就拒绝。拒绝后同批排队的文件一起停止。
4. QUIC 核实身份后可勾选「本次运行期间信任此设备」。信任与已验证的公钥指纹绑定。双方都记住对方时，跨房间重连无需再次确认。单方信任时仍能核对安全码。设置中可移除信任，下次连接生效。任一端应用重启后需要重新核对，私钥与信任列表不写入配置。
5. 点击「房间成员」中的设备查看通道和统计。文件卡片显示各收件人的进度、送达和失败原因。房间连接中断、设备唤醒或重新上线时会尝试恢复连接，也可点「立即重连」。选「设置 → 文件传输 → 系统兼容模式」重新入房可回到原路径。

桌面端连接 HTTPS 云端房间时，首次使用系统 WebView。断线后在 WebView 与桌面原生 HTTP/1.1 升级连接之间切换，始终访问同一房间服务。原生路径按应用设置使用代理，通过仅本机可用的一次性回环地址传递 WebSocket 帧。锁房、主动离房会停止重试。诊断日志将建连、等待入房确认和心跳超时分别记为 `connect`、`join`、`heartbeat`。原生路径失败时 `socket.native` 记录阶段和耗时，不含地址或房间号。
6. 收到文件后可在底部一次保存到下载文件夹或已选目录。点击单张卡片仍可单独保存。重名文件自动编号，批量保存失败时只重试未保存项。支持文件夹选择器的网页端也可一次保存多份。没有该能力的浏览器逐份发起下载，是否完成由浏览器决定。

自建服务也可以在此版本的 SendShuttle 根目录运行 `npm ci` 和 `npm run serve`，把所有设备连接到终端打印的同一地址。要只在本机测试，可在启动前将 `SENDSHUTTLE_HOST` 设为 `127.0.0.1`。桌面进程可通过 `SENDSHUTTLE_URL` 指定该服务。当前试用包没有更新线上服务。即使旧服务过滤了成员信息里的 `nativeFiles`，两台新版桌面仍可通过房间定向信令协商 QUIC。

## 如何选择通道

| 条件 | 文件路径 |
|---|---|
| 两台桌面都打开 QUIC，并通过成员信息或定向信令确认支持 | 优先 NativeP2P QUIC，首次发送时配对 |
| 网页、无 QUIC 能力的旧客户端或只有一端打开 QUIC | 桌面有原生 WebRTC 开关时用它，否则用系统 WebView 的 WebRTC |
| 同一房间有新桌面和网页 | 每个接收方独立协商，只发布一张文件卡片 |
| 两个开关都关闭，或使用常规安装包 | 原有 WebRTC 文件通道 |
| 手动 TURN | 原生 WebRTC 支持 TURN/UDP，TCP 和 TLS 地址仍需系统 WebRTC。只将凭据传给发起方的独立会话 |
| 云端双方手选 Akkio 公共中转 | 优先尝试 EasyTier 的加密中转，双方确认后传文件 |
| 两台新版电脑均启用组网，普通直传不可用 | 尝试双方可用的 EasyTier 或已授权的 Tailscale，再次配对后才传文件 |
| 文件直连和可用专网都不通，云端服务及双方均支持加密转发 | 重新核对安全码，两端同意后经房间实时转发密文 |
| 系统 Tailscale 建房、内嵌小图、实时转发或暂存 | 沿用原有路径和限制 |

- 原生 WebRTC 沿用与旧版兼容的有序可靠文件通道，每块 16 KiB。新版双方协商每 256 KiB 累计确认，尾块立即确认，发送窗口在 512 KiB 到 4 MiB 之间调整。旧端保持 1 MiB 确认间隔。TURN 与实时转发单独处理。普通浏览器接收上限为 200 MiB，桌面接收流式写入临时文件。
- 系统选择器和桌面拖放直接使用文件令牌。仅有 HTML 文件对象时，大于等于 512 KiB 的文件优先通过单次本机连接流式暂存，校验 WebView 来源、临时票据、请求方法和长度，不能使用该连接时保留原分块 IPC。多收件人发送共用源令牌，QUIC 可复用一次准备的只读文件清单。
- QUIC 在身份验证开始前未接通时，如果原生 WebRTC 已打开，2.5 秒后改用它，否则最多等 7 秒再尝试 WebRTC。本机已确认安全码后，仅本机明确报告打洞失败时才可换到重新核对安全码的组网通道。拒绝、认证失败、等待确认超时或传输中断会停止对应发送，不自动降级或上传文件。网络自检与手动配对工具不会切换文件链路。
- 一次发送固定接收方。网页通过 `receiveLimit` 声明单文件接收上限。能接收的成员按文件独立筛选，全部超限的文件保留在待发区。旧端没有声明时仍由接收端检查。中断后在原房间点重试，已确认完成的成员不重复接收。两端支持续传且保留进度时，WebRTC 和组网通道从连续偏移恢复，QUIC 复验分块后恢复。跨协议、跨房间和进程重启后的续传不在本版范围内。
- 普通直传没有内嵌图片或缩略图。房间服务仍能看到文件名、大小等卡片信息。新版 Node 与 Worker 只为发送方和 `to` 名单里的成员投递实时文件卡片，不将它们加入房间公共历史。旧服务可能广播和保存这些卡片。文字、明确选择的聊天图片及服务器暂存消息仍按房间历史处理。
- 离房和切换连接前检查待发、传输中和待保存的文件。桌面端完成接收后，在本机临时文件旁记录净化后的名称、大小和接收时间。异常退出后，重启时只找回最近 24 小时内有记录且长度相符的完整接收文件。正常保存、主动放弃或正常退出会清理相应临时内容。恢复不含发送缓存和接收中的分块。
- 原生 WebRTC 可使用手动转发的 UDP 端口范围，支持按候选端口申请 PCP/NAT-PMP 映射。WebView 使用系统分配的端口。QUIC 独立分配 UDP socket。此次没有增加原生 TURN TCP/TLS、音视频或移动端原生绑定。
- 云端会话按房间解析 STUN 列表，在当前 WebRTC socket 上追加有界采样。诊断记录 IPv4 / IPv6 的映射变化、候选类型、检查与应答数、RTT 和建链时长，不包含 SDP、地址、文件名、摘要和凭据。局域网和手选 TURN 不触发追加采样。
- 使用 `node scripts/native-desktop-e2e.mjs --turn-only` 可复验直连候选丢失后的手动中继。测试在本机私有 IPv4 接口启动临时 STUN/TURN 服务，退出即关闭。浏览器用该服务替代公网 STUN，在无法解析 mDNS 的运行器上也能提供数字地址。直连候选仍会被丢弃，发送端必须经 TURN 送达。多网卡机器可用 `SENDSHUTTLE_TEST_TURN_BIND` 指定浏览器所在的本机接口。
- WebRTC 新版双方协商流式 SHA-256。续传前双方各自读取已有前缀，摘要不同时自动从零开始，末尾摘要验证通过才完成。旧客户端仍可完整首传，旧断点无法校验时要求重新发送。源文件的长度或修改时间变化会使现有令牌失效。桌面接收和跨盘保存会预检剩余空间。启动时清理能确认原进程已退出的接收临时目录。
- QUIC 准备清单由每房间一个按需启动的后台线程分块处理，多位收件人复用清单。准备中可暂停、继续或取消，暂停时后续文件可以先发。复验落盘块后返回位图。发送方按文件大小预留 30 至 300 秒等待位图，正常传输的空闲超时保持 120 秒。准备、断点核对、收尾校验和等待确认分别显示，本机检查不计入网络速度，收到对端确认后才算送达。

## 应用内组网

**日常使用**　两端保留「自动选择」即可。桌面端优先复用已配对连接，通常先尝试 NativeP2P QUIC 和已预热的 WebRTC。遇到网络不通，双方均支持组网时再尝试备用线路。浏览器和旧版仍走原有协议。拒绝安全码会终止整批发送。已开始传输的文件只在原通道重试。

**EasyTier 直连**　每对设备建立一个临时网络。房间定向信令交换临时公钥、证书与 ICE 候选。两端通过 X25519 和 HKDF 得到网络密钥，密钥不发到房间。Pion ICE 先协商一条 UDP 直连。云端房间使用现有 STUN 列表，局域网房间不访问公共 STUN。

**辅助打洞**　两端均支持新版协议、云端房间可用、两端都有公网 IPv4 映射时，双方可以在初次 ICE 未通后启用 EasyTier 的 UDP 打洞。已绑定网卡或指定少于 8 个 UDP 端口的配置保留原 ICE 流程。辅助节点只存在于一端的应用进程内，通过房间定向传递控制消息（`SSP1`）。此路径不会自动接入第三方公共节点。EasyTier 只能使用本机已配置的 STUN 服务和对方公告的公网映射地址，不创建虚拟网卡、系统路由、代理或子网出口。

双方各自检查 EasyTier 的下一跳和跳数，确认到达对方的一跳直连后先断开辅助通道，再建立文件连接并核对安全码。受限网络仍可能无法打通。这时会继续尝试双方支持的其他线路。房间加密转发使用独立通道（`SST1`），需要双方确认。

**诊断日志**　`native.punch` 表示已开始尝试。查看同一文件的 `transfer.complete`，`engine=easytier`、`route=direct`、`assisted=true` 表示辅助打洞成功，`engine=room`、`route=relay` 表示文件走房间加密转发。`requestedMode` 记录发起时的选择。多人发送时，`transfer.route` 的 `mixed` 表示本次发送有多种路径，请分别查看每个收件人的完成记录。

**Tailscale（可选）**　在进入云端房间前，两端分别在「设置 → 文件传输 → 自定义直连协议」点「去授权」。系统浏览器会打开 Tailscale 官方登录页，授权后会添加一个名为 SendShuttle 的应用节点。双方设备需在同一个允许互访的专网中。如果两台电脑都已授权却不在同一专网，应用会继续尝试其他可用线路，无需切换账号。

仅在双方均声明可用时按需启动 tsnet。两端上线并交换临时标识后，应用最多用 4 秒在自己的专网设备列表中查找对方。房间不能指定任意 IP 或端口。访问控制应允许应用节点之间的 TCP 41358。该端口仅在专网用户态协议栈中监听。Tailscale 可经 DERP 中继，因此界面单列为专网。

离房关闭节点，授权留在本机应用数据目录下的 `sendshuttle-tsnet`。在同一处点「移除授权」会注销并清理本机状态。如果设备离线，按提示在 Tailscale 管理台删除该节点。

**Akkio 公共中转（可选）**　当两个网络无法打通 UDP，可在两台电脑入房前分别选择「设置 → 文件传输 → 自定义直连协议 → 应用内组网 → 优先 Akkio 公共中转」。仅当云端双方都选择时，才通过 TCP 主动连接 [Akkio 的洛杉矶公益节点](https://akkio.cc/)（`lax.akkio.cc:33355`）。节点可以看到网络标识、IP 和流量。每次配对生成独立网络及密钥，文件流另有双向 TLS 1.3 加密和六位安全码确认。服务为限时共享，速度与可用性没有保证。关闭此选项后重新入房即可停用。仅支持发现和打洞的[共享节点](https://easytier.cn/guide/network/host-public-server.html)无法代替允许中转的节点。

**自动选择**　EasyTier 直连与 Tailscale 均可用时，发送端按本机时区给出尝试顺序。中国大陆时区先试 EasyTier，其他时区先试 Tailscale。时区只作为本地提示，不查询 IP 所在地，不把时区发给房间。双方使用发起方指定的同一条通道。可在高级设置里改为优先某条线路或「关闭组网」。选择「系统兼容模式」会停用所有原生通道。「更多连接方式 → Tailscale 建房」仍是原来的系统专网建房功能，只有该方式才需要系统客户端。

**房间加密转发**　适用于两端都装有新版 Native、启用应用内组网、房间服务启用实时转发的场景。云端 Worker 已支持，普通 Node 局域网服务不提供这条线路。应用会先尝试直连和可用专网。直连失败后会在原房间试建加密通道，不用注册第三方服务。此时请再次独立核对六位安全码。双方都选择「安全码一致，同意加密转发」才会开始发送文件。本次在房间内与这台设备的后续文件可复用该连接。房间断线、离房或对方离线后连接失效。

文件内容以 TLS 密文走定向二进制 WebSocket 帧，不经过聊天历史和文件 KV。房间服务仍能看到文件名、大小、收件人和流量。转发会占用房间服务带宽及消息额度。失败卡片上手动选择的「通过房间服务实时转发」沿用普通协议，服务可以读取内容。

**保护范围**　上述需要组网进程的通道都使用临时证书双向验证的 TLS 1.3，六位安全码来自本次会话。两端均确认后才开放文件通道，QUIC 设备信任不会代替这次确认。组网进程通过匿名管道与桌面端交换限定大小的数据帧，不接收本机文件路径。双方使用与原生 WebRTC 一致的暂停、取消、续传和完整性校验。组网信令使用已有的 `native-file` 定向消息版本 2，无需另部署组网协调服务器。手选 TURN、普通实时转发及暂存保留原有流程。

在构建目录配置好测试用组网程序后，运行 `node scripts/native-desktop-e2e.mjs --encrypted-only` 可在本地 Worker 模拟两端没有共同 UDP 地址族，验证拒绝、确认、落盘校验和暂停中取消。只有手动指定 `--akkio-only` 的测试会用两个临时节点通过 Akkio 发送 256 字节随机样本，常规测试不接入公益节点。

已安装 Playwright WebKit 的开发环境可设置 `SENDSHUTTLE_BROWSER=webkit` 再运行上述 `--encrypted-only` 测试。即使 WebView 没有提供 `RTCPeerConnection`，这项测试也会通过真实原生进程验证文件通道。

**系统支持**　Windows x64、macOS 13+（Apple 芯片与 Intel）、Linux x64。[Go 1.27 需要 macOS 13](https://go.dev/doc/go1.27#darwin)。在 macOS 12 上，应用保留原有 QUIC 和 WebRTC 并隐藏内置组网功能。普通版、浏览器和移动端不打包组网程序。

## 使用预编译 SDK 构建

SendShuttle Native `1.2.0-rc.14` 使用 [NativeP2P 提交 `d2b7ad0`](https://github.com/cool2528/native-p2p/tree/d2b7ad064b409164b8f90a9c25db1fb65986b251)。该提交包含 Windows 双栈修复，并允许在首个 STUN 服务无响应时继续收集备用映射。请使用此提交的源码或对应 SDK，可在 SDK 的 `DELIVERY.json` 中核对 `git_revision`。

双方均声明支持备用直连时，QUIC 在双方交换完所有候选后连续 8 秒没有收到任何经过认证的 ICE 请求或响应，就可以提前尝试备用直连。已收到认证流量、候选未交换完成和旧版客户端连接均保留原 30 秒上限。拒绝配对或身份验证失败仍会终止发送。

通过可信渠道核对校验清单的来源，取其中对应 SDK 的 64 位十六进制 SHA-256 摘要。安装 Python 3.11+、Node.js 22.12+、Go 1.27.4+（CI 使用 1.27.5）、Rust stable 和本机 Tauri 2 编译依赖，Windows 还需要 Git Bash。以下命令在 SendShuttle 根目录执行。

```bash
npm ci
bash scripts/fetch-node-sidecar.sh
python scripts/prepare-native-transport.py --sdk "$SDK_ZIP" --sdk-sha256 "$SDK_SHA256" --test --bundle
```

脚本先核对 ZIP 的 SHA-256，再核对平台、SDK 版本、库路径和所用文件的长度及摘要。此路径无需 NativeP2P 源码、CMake 或单独安装 OpenSSL。`--test` 验证文件模块和真实 Rust 传输，搭配 `--bundle` 还会运行 Tauri 桥测试。C++ 的 CTest 和浏览器探针在源码构建阶段运行。

## 从源码构建

SendShuttle 与 [native-p2p](https://github.com/cool2528/native-p2p) 默认放在同一父目录。可使用同批次源码包中的 NativeP2P，须包含 `include/nativep2p/webrtc.h`、`include/nativep2p/external.h`、新版 `include/nativep2p/transfer.h` 和 `scripts/prepare_webrtc.py`。首次准备依赖需要网络。工具包括 Node.js 22.12+、Git、Python 3、Go 1.27.4+、Rust stable、CMake 3.24+、C++17 工具链及 Tauri 2 平台依赖。

| 平台 | 准备工作 |
|---|---|
| Windows x64 | VS 2022 的 C++ 桌面工具链、WebView2、Git Bash。用 vcpkg 安装 `openssl:x64-windows-static-md`，以便静态链接 OpenSSL 并与 Rust 的动态 CRT 匹配 |
| Linux x64 | GTK 3、WebKitGTK 4.1、Ayatana AppIndicator、librsvg 开发包及 patchelf。Ubuntu 包名见工作流 |
| macOS arm64、x64 | Xcode 命令行工具，部署目标 12.0。工作流仅做本地签名，尚待真机验证 |

Windows PowerShell 示例，在 SendShuttle 根目录执行。`bash` 使用 Git Bash。

```powershell
$env:OPENSSL_ROOT_DIR = Join-Path $env:VCPKG_ROOT 'installed\x64-windows-static-md'
npm ci
& "$env:ProgramFiles\Git\bin\bash.exe" scripts/fetch-node-sidecar.sh
python scripts/prepare-native-transport.py --test --bundle
```

Linux 或 macOS 可以使用 NativeP2P 自带的依赖脚本，在新的可写目录构建固定版本的静态 OpenSSL。macOS arm64 将下面的 `linux-x64` 换为 `macos-arm64`。

```bash
deps="$(mktemp -d)"
python3 ../native-p2p/scripts/ci_build.py dependencies --platform linux-x64 --dependency-dir "$deps"
export OPENSSL_ROOT_DIR="$deps/install"
npm ci
bash scripts/fetch-node-sidecar.sh
python3 scripts/prepare-native-transport.py --test --bundle
```

- [准备脚本](../scripts/prepare-native-transport.py) 支持 `--source` 指定 NativeP2P 源码目录，`--openssl` 指定静态 OpenSSL 3.5+ 前缀。非标准布局可用 `OPENSSL_LICENSE_FILE` 指向该版本许可。它构建 SDK 和诊断程序，生成链接清单，收集许可，并调用 Tauri。`--test` 运行 CTest、Go 组网测试和 Rust 传输测试，构建两个互通测试程序。省略 `--bundle` 可只准备 SDK 和测试。
- 自行运行 Cargo 时，将 `NATIVEP2P_LINK_MANIFEST` 设为脚本打印的 `build-desktop/nativep2p-Release.txt` 绝对路径。清单只在该构建环境有效。Tauri 的 `native-transport` feature 与 [试用包配置](../apps/desktop/src-tauri/tauri.native.conf.json) 配套使用。
- 输出位于 `apps/desktop/src-tauri/target/release/bundle/` 下的 `nsis`、`deb` 或 `dmg`。应用标识、主程序名和两个子程序名见 [SendShuttle Native 打包配置](../apps/desktop/src-tauri/tauri.native.conf.json)。许可文件位于资源目录的 `native-notices`。保留原有发行工作流和常规版应用标识。
- 手动运行 [NativeP2P 桌面试验包](../.github/workflows/native-transport.yml) 时，输入 NativeP2P 完整 40 位提交 SHA。工作流先验证源码和 SDK，再用 SDK 构建安装包。Windows、Linux 临时运行器还会执行安装和卸载，macOS 挂载并校验应用签名。完整试用产物保留 7 天，不部署 Worker 或创建发行版。
- 公开发布时，手动运行 [SendShuttle App Release](../.github/workflows/release.yml)，填写版本号，勾选「同时构建 SendShuttle Native 桌面版」和「发布到 GitHub Releases」。流程使用固定的 NativeP2P 提交，给普通版与 Native 版写入同一版本号。四个 Native 安装包通过测试后，随常规安装包一起发布。带有 `-rc.` 的版本标为预发布。
- 在干净的 SendShuttle 提交上运行 `python scripts/package-native-preview.py --pair "$SDK_ZIP" "$INSTALLER" --output release/preview` 可收集同一版本的两仓源码、SDK、安装包和校验清单。SDK 旁需有 `native-p2p-source.zip`。多平台时重复传入 `--pair`，使用新的输出目录。

## 测试与排查

在上述 `--test --bundle` 完成后执行以下命令。浏览器往返探针与本地 TURN 测试服务需要用 NativeP2P 源码执行过 `--test`。自定义源码目录时用 `NATIVEP2P_WEBRTC_PROBE` 和 `NATIVEP2P_ICE_SERVER` 指向对应程序。可用 `SENDSHUTTLE_BROWSER=firefox` 或 `SENDSHUTTLE_BROWSER=edge` 选择浏览器。Firefox 需先用 `node node_modules/playwright-core/cli.js install firefox` 准备对应版本。

```bash
npm run typecheck
node --import tsx --test scripts/rtc.test.mjs
npm run smoke -- --bundled
node scripts/web-e2e.mjs
node scripts/native-webrtc-e2e.mjs
export SENDSHUTTLE_TEST_MESH="$(find "$PWD/apps/desktop/src-tauri/binaries" -name 'sendshuttle-mesh-*' -type f -print -quit)"
node scripts/native-desktop-e2e.mjs --large --turn --mesh
node scripts/native-desktop-e2e.mjs --worker --large
```

[浏览器往返测试](../scripts/native-webrtc-e2e.mjs) 通过本地房间交换信令，实际文件走 DataChannel。[混合房间测试](../scripts/native-desktop-e2e.mjs) 用两个真实的 Rust/C++ 进程和一个普通网页端，以测试适配器替代 Tauri 的选择器和事件桥，覆盖拒绝配对、验证前超时、混合投递、双向接收、部分重试及大文件边界。另用真实 Tauri 进程验证系统选择器、IPC、保存和开关。

排查时先确认服务地址、房间号和双方开关。托盘可导出连接诊断，`native.open` 的 `engine` 字段显示 `rtc` 或 `quic`，`transfer.start`、`transfer.complete` 和 `transfer.failed` 记录传输阶段。共享日志前检查并移除个人信息。无需提供文件、完整 SDP、临时凭据或安全码。

### 0.4.1 体验与兼容性验证

- Node 和本地 Worker 混合房间覆盖批量拒绝一次后停止、传输中加入的设备不收到卡片、未声明上限的旧网页拒收 200 MiB + 1 字节、已声明上限的网页被跳过后仍收到小文件。故意让一次批量保存中的一项失败，重试只写这一项。
- Windows 两个真实 WebView2 客户端与网页端覆盖自动、仅 QUIC、仅原生 WebRTC、系统兼容模式和旧服务五种组合。另核对了已信任设备跨房连接、撤销及单边信任。使用隔离进程模拟异常退出，重启后找回两个已完成文件，保存时保留原目录同名文件。
- 从 Windows NSIS 和 Linux DEB 分别解包启动 Release 客户端。Linux（WSL2、WebKitGTK）建局域网房间，Windows（WebView2）粘贴完整邀请链接加入，Chrome 作为第三端。三端各发一个文件，其余两端保存，六份内容核对一致。Windows 退出邀请房间后，确认配置未改并重新在原服务一键建房。两包各自的内置 Node 均通过 13 项冒烟测试。两个平台的桌面桥测试各通过 7 项。
- Chrome 159、Edge 159 和 Firefox 159 各完成三组原生 WebRTC 往返，覆盖双方发起协商、空文件和非整块数据。Node 服务源码版和打包版各通过 13 项冒烟测试，RTC 与房间测试通过 29 项，网页端到端检查通过 53 项。预览和生产 Worker 均通过本地构建预检，未部署线上服务。
- WSL2 的 Ubuntu 24.04 隔离网络中，两个协议在 IPv4、IPv6、延迟和模拟移动网络共八项内容核对通过。16 MiB 文件在延迟环境下原生 WebRTC 和 QUIC 分别为 9.27 和 25.87 MiB/s，在限速并有抖动丢包的环境下分别为 0.38 和 3.66 MiB/s。仅为本机各一次测量，不能代表实际公网。
- Windows 与 Linux 已在临时运行器上试装和卸载，macOS 的两种架构已在 GitHub Actions 上通过构建、签名完整性和传输测试。用户电脑上的安装与跨系统互传、Safari、手机真机和跨运营商网络仍需验证。本轮没有部署线上服务。

### 前一版验证记录

- Windows x64 与 Ubuntu 24.04 x64（WSL2）均通过可选 SDK CTest 和 Rust 实传，包括空文件、双向同时发送相同内容、断线续传和取消。两种协议都通过了 Windows ↔ WSL2 私有网卡和 Windows IPv6 回环双向内容核对。
- Chrome 159、Edge 159、Firefox 159 各完成三组浏览器往返，覆盖双方发起协商、空文件、尾块及完整窗口。Firefox 有一次超过 30 秒超时，保留原时限并增加分阶段诊断后，单独复测和连续三轮复测都通过，尚未定位首次超时原因。
- Chrome 和 Firefox 通过混合房间测试。Chrome 的大文件用例中，网页拒收 200 MiB + 1 字节，桌面端接收并核对通过。禁用桌面系统 WebRTC 并丢弃直连候选后，手选本机 TURN/UDP 令两条发送链路都经过中继，浏览器和桌面分别核对了文件。
- 本地 Node 服务的源码版和打包版各通过 13 项冒烟测试。`--worker` 用 Wrangler 本地运行 `wrangler.preview.toml` 的 Durable Object，真实创建房间，完成混合互传并确认文件 KV 为空。预览与生产配置都通过 `--dry-run`。没有使用线上资源或部署服务。
- Windows 两个 Tauri 进程与一个网页端实测双开、各开一项、全关及旧服务和旧网页（`9258d8e`）五种组合，核对保存内容。另在真实 WebView2 中验证了信任勾选、跨房间配对、撤销、单方信任和两个设置预设。
- Windows NSIS 解包运行。Linux DEB 在 WSL2 的隔离 Ubuntu 24.04 根目录安装，核对依赖、文件和版本后，使用其中的 Release 客户端建局域网房间。Windows 客户端和 Chrome 加入。三个发送方各发一个文件，其余两端保存，六次内容核对全部通过。两台桌面间使用 QUIC，双方与 Chrome 使用原生 WebRTC。该 Linux 环境的 WebKitGTK 未提供 `RTCPeerConnection`，验证了原生引擎可以独立工作。结束后执行 `dpkg --purge`，确认客户端及资源已清除。
- 两个安装包均已核对内置资源和许可，使用各自包内的 Node 运行服务冒烟测试，各 13/13 通过。Linux 图形测试环境缺少部分 GStreamer 音频插件，未验证提示音。Linux 包使用同一版本的 Web 和 Node 构建产物，桌面程序、SDK 和 DEB 在 WSL2 内编译打包。
- Windows 版 Playwright WebKit 27.2 没有提供 `RTCPeerConnection`。Safari、跨运营商、公网 IPv6、热点切换和真实受限 UDP 网络尚待实测。各平台的正式发行签名和公证尚未进入发布流程。

### 大文件实测

0.4.1 在 Windows x64 同机使用 QUIC 传输 10 GiB，完整一轮 375.734 秒（27.25 MiB/s），其中清单准备 71.937 秒，收尾校验 54.578 秒，两进程峰值工作集 24.8 和 23.8 MiB。另一次在 8000 MiB 强制断线，重连后花 46.891 秒复验已有内容，从 8,388,608,000 字节继续。两次最终文件均通过独立 SHA-256 核对。三收件人各收 64 MiB 的测试复用两次清单，三份内容一致。具体耗时取决于设备、磁盘和网络。

#### 0.4.0 对照记录

以下数据来自同机的 Release Rust 发送和接收进程，使用实际 C++ SDK。每项单独跑一次，按连接建立后到双方确认完成计时，包括 QUIC 首次准备和接收端收尾校验。另用独立 SHA-256 复核所有落盘文件。峰值为单进程工作集或 RSS，不包含 WebView 和 Node。两平台使用不同的 OpenSSL 构建，不能只按操作系统解释速度差异。

| 平台 | 路径 | 1 GiB（MiB/s） | 10 GiB（MiB/s） | 10 GiB 发送 / 接收峰值（MiB） |
|---|---|---:|---:|---:|
| Windows x64 | QUIC | 27.55 | 26.56 | 23.8 / 23.9 |
| Windows x64 | 原生 WebRTC | 23.57 | 23.92 | 21.7 / 18.2 |
| Ubuntu 24.04 x64（WSL2） | QUIC | 64.84 | 62.95 | 29.1 / 28.4 |
| Ubuntu 24.04 x64（WSL2） | 原生 WebRTC | 27.03 | 26.43 | 24.8 / 19.0 |

Windows 两种协议的 10 GiB 用例均在接收进度达到 8000 MiB 后强制断线。旧版 QUIC 等位图 30 秒后失败。修复后复验耗时 46.672 秒，从 8,388,608,000 字节恢复。原生 WebRTC 从 8,390,459,392 字节恢复。两者补传后完整摘要一致。另一次 Windows QUIC 的三个收件人各收 64 MiB，合计 55.6 MiB/s，复用两次清单。

在准备好 `NATIVEP2P_LINK_MANIFEST` 后可独立复现。10 GiB 单收件人场景需要约 21 GiB 可用临时空间。`--interrupt-mib` 会关闭两端会话后重新配对，只允许单收件人，记录恢复偏移和剩余字节的传输速度。

```bash
cargo build --release --locked --manifest-path apps/desktop/native-transport/Cargo.toml --example room_peer
python scripts/native-transfer-bench.py --engine quic --mib 10240 --interrupt-mib 8000
python scripts/native-transfer-bench.py --engine rtc --mib 1024 --interrupt-mib 512
python scripts/native-transfer-bench.py --engine quic --mib 64 --receivers 3
bash scripts/native-network-check.sh
```

最后一项只在支持 `unshare` 和 `tc netem` 的 Linux 上运行。脚本在独立网络命名空间内模拟 IPv4、IPv6、约 40 ms 往返延迟和带抖动丢包的限速链路。16 MiB 样本中，约 40 ms 往返时原生 WebRTC 从 0.77 提升到 2.33 MiB/s，35 ± 4 ms 单向延迟、0.25% 丢包、40 Mbit/s 限速时从 0.33 提升到 0.38 MiB/s。最终预编译 SDK 复测八项均通过，以上两项分别为 4.53 和 0.42 MiB/s。单次结果有波动，弱网吞吐仍有改进空间。该模拟不代表真实跨运营商网络。

### 桌面界面性能样本

两台 Windows Tauri 调试进程运行在同一台电脑，使用 Release C++ 库和 WebView2 159。每轮重启应用，用 65,537 字节预热，随后发送 32 MiB + 37 字节随机文件。每组 3 次直连均成功，中继 0 次。双方卡片完成后点击保存，逐字节核对，保存和核对耗时不计入。表中每列各取三次中位数。

| 路径与选文件方式 | 建链 | 点击发送到双方完成 | 端到端 MiB/s | 传输阶段 MiB/s | 双端 CPU 秒 | 峰值工作集 MiB |
|---|---:|---:|---:|---:|---:|---:|
| WebView，HTML 输入 | 112 ms | 11.151 s | 2.9 | 8.3 | 26.484 | 2205.2 |
| 原生 WebRTC，系统选择器 | 42 ms | 1.915 s | 16.7 | 20.1 | 8.188 | 1177.2 |
| NativeP2P QUIC，系统选择器 | 457 ms | 1.890 s | 16.9 | 23.3 | 5.266 | 1269.0 |

建链时间取发送端 `rtc.channel` 或 `native.open` 的 `elapsedMs`，QUIC 包括测试程序自动核对安全码的时间。传输阶段按发送端 `transfer.start` 到 `transfer.complete` 计时。双端 CPU 秒为两边已有进程树的累计 CPU 时间差。峰值工作集按约 50 ms 加采集开销的间隔采样，包含界面、WebView2 和 Node，共享页可能重复计数。

早期测试中，将原生两组的输入改成 HTML 文件，触发分块 IPC 暂存，中位耗时分别为 12.137 s 和 11.032 s。随后在同台机器上用 32 MiB 文件各做一次前后对照，流式暂存使原生 WebRTC 从 10.241 s 降到 1.907 s，QUIC 从 10.782 s 降到 1.897 s。两次都核对了本机单次请求和接收内容。上述结果只反映这台机器和本地链路，不能推断公网速度或打洞成功率。

## 组网组件与许可

- [Go 模块与依赖版本](../apps/desktop/mesh/go.mod)和 [校验值](../apps/desktop/mesh/go.sum)随源码发布。使用 [EasyTier Go SDK](https://github.com/EasyTier/EasyTier/tree/2d5d1c9ee8538dbed4e3111f4f19e73a279a7d3c/easytier-go) 的未修改内嵌核心，核心源码对应[该 SDK 记录的提交](https://github.com/EasyTier/EasyTier/tree/469614084533781d4352668042a31594718f604a)。Tailscale 使用 [tsnet](https://tailscale.com/docs/features/tsnet)。安装包的 `native-notices/Mesh.txt` 包含程序与依赖的许可。
- [构建脚本](../apps/desktop/mesh/build.py)会校验 EasyTier Go SDK 的 `udp.go` 和 `listener.go`，在临时副本中修复 UDP 接收和 TCP 接入时并发读取就绪标记的问题。不会改写 Go 模块缓存。升级 SDK 时需复核这两处修改。直接运行 `go build` 会绕过修复。
- 在 `apps/desktop/mesh` 执行 `python build.py test ./...` 可通过回环网络和本地控制服务验证两种通道，无需登录个人账号。Linux 上可另用 `python build.py test -race -timeout=240s ./...` 检查并发读写。设置 `CGO_ENABLED=0` 后用 `python build.py build sendshuttle-mesh` 重建独立程序，Windows 文件名添加 `.exe`。可将其放到桌面端主程序旁重新打包，macOS 需重新签名。仅构建普通版无需 Go。
- `node scripts/native-desktop-e2e.mjs --mesh-only` 单独验证组网配对拒绝、取消、混合房间和自动换路。可附加 `--worker` 验证本地 Worker，附加 `--large` 发送 96 MiB 并验证暂停恢复。真实跨网表现仍与防火墙、NAT 和可用专网有关。

## 实现入口

- [应用内组网](../apps/desktop/mesh)、[线路选择](../apps/web/src/lib/mesh.ts)、[桌面授权](../apps/desktop/src-tauri/src/native_bridge/mesh.rs)
- [逐成员选路和发送](../apps/web/src/lib/useSendShuttle.ts)、[连接协商](../apps/web/src/lib/nativeTransport.ts)、[收件人进度](../apps/web/src/lib/delivery.ts)
- [Tauri 主进程文件桥](../apps/desktop/src-tauri/src/native_bridge.rs)、[Rust 传输模块](../apps/desktop/native-transport/src/lib.rs)
- [Node 房间](../apps/server/src/rooms.ts)、[Worker 房间](../apps/worker/src/index.ts)、[共享协议](../packages/shared/src/index.ts)
- NativeP2P 源码内的 `docs/webrtc-integration.md` 记录双通道决策、C/C++ API、构建选项、投入估算和 SDK 测试。
