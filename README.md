# SendShuttle 传梭

在电脑、手机和浏览器间传文件、发消息。打开 SendShuttle，点「创建新房间」，另一台设备扫码或打开邀请链接就能加入。

[下载安装包](https://github.com/cool2528/SendShuttle/releases) · [Native 桌面版指南](docs/native-transport.md) · [自己部署](DEPLOY.md) · [AGPL-3.0-only](LICENSE)

两台电脑互传，优先下载 **SendShuttle Native**。Windows 选 `x64-setup.exe`，Apple 芯片的 Mac 选 `aarch64.dmg`，Intel Mac 选 `x64.dmg`，Debian 或 Ubuntu 选 `amd64.deb`。手机可直接用浏览器，Android 也提供测试 APK。每个版本的 `SHA256SUMS.txt` 列出安装包校验值。

升级前先保存房间里尚未保存的文件并退出旧客户端。普通版和 Native 版使用各自的设置，升级请选同一类型。若系统保留了旧快捷方式或登录项，请改用 SendShuttle。

| 形态 | 平台 | 传输通道 |
|------|------|----------|
| **PWA** | 手机 / 平板 / 桌面浏览器 | 浏览器 WebRTC |
| **本地服务** | Windows / macOS / Linux | 提供房间、信令与可选中转 |
| **SendShuttle 桌面版** | Windows / macOS / Linux | 系统 WebView 的 WebRTC |
| **SendShuttle Native** | Windows / macOS / Linux | 桌面优先 QUIC，可自动尝试内置组网。与浏览器通过 WebRTC 互传 |
| **Capacitor 移动端** | Android / iOS | 系统 WebView 的 WebRTC |

## 核心能力

- **创建房间就能用**。自动生成名字和房间号，另一台设备扫码、打开邀请链接或粘贴完整链接加入。房间断线后自动重连。
- **文件默认直传**。选择、拖入、粘贴或系统分享的文件先留在本机，确认收件人后再发送。小图和缩略图默认也不经房间服务。需要内嵌图片、中继或暂存时由发送方选择。
- **大文件流式传输**。桌面端分块读写，浏览器单个文件接收上限为 200 MiB。新版客户端能提前识别上限，小文件可以先发。多人房间会标明哪些设备收到了文件。
- **可自建云端房间**。使用 Cloudflare Workers、Durable Objects、KV 和 Assets，无需 R2。可用量取决于账户配额和实际使用情况。
- **实时聊天**：基于 WebSocket 的房间广播 + 输入状态 + 历史消息 + 系统通知。
- **移动端友好**。支持拍照后确认发送、系统分享面板接收文件和安装 PWA。
- **零公网 IP**：Cloudflare Tunnel 免费内网穿透，或部署到 Cloudflare Workers 边缘节点。

---

## 5 分钟跑起来

### 前置要求

- Node.js 22.12.0+（推荐 22 或 24）
- npm 10+

### 一键启动

```bash
git clone https://github.com/cool2528/SendShuttle.git
cd SendShuttle
npm ci
npm run serve       # 构建前端 + 启动本地服务端
```

启动后终端会打印：

```
  ╭─────────────────────────────────────────────╮
  │  SendShuttle 传梭 · 局域网快传 & 聊天       │
  ╰─────────────────────────────────────────────╯

  本机      http://localhost:8787
  局域网    http://192.168.1.23:8787
  数据目录  ./data
```

**手机与电脑连同一个 Wi-Fi**。在电脑浏览器打开终端打印的局域网地址，点击「创建新房间」。用手机扫码，确认房间号后加入。选择文件，核对收件人，再点发送。桌面试用包用户可以直接看[第一次传文件](docs/native-preview.md#第一次传文件)。

### 开发模式（热重载）

```bash
# 终端 1：服务端
npm run dev

# 终端 2：前端（http://localhost:5173，手机可用局域网 IP 访问）
npm run dev:web
```

前端 Vite 开发服务器把 `/api` 和 `/ws` 代理到 8787 端口，无需改代码。

---

## 部署到互联网（Cloudflare 免费层）

### 方案 A：Workers 边缘部署（推荐）

```bash
# 1. 登录 Cloudflare
npx wrangler login

# 2. 创建 KV 命名空间（中转文件，免费无需绑卡）
npx wrangler kv namespace create SENDSHUTTLE_FILES
# 把输出的 id 填到 apps/worker/wrangler.toml 的 [[kv_namespaces]].id

# 3. 构建前端 + 部署
npm run deploy:worker
```

> GitHub Actions 会为预览和生产分别创建 KV。主分支推送仅部署已配置的预览环境，生产部署需从主分支手动触发。详见 [DEPLOY.md](DEPLOY.md)。
>
> **不需要 R2、不需要绑信用卡。** 中转存储用的是 KV 免费层。

部署完成后，手机浏览器可直接打开 Wrangler 输出的 `https://<worker-name>.<your-subdomain>.workers.dev` 地址。

[Workers 免费档](https://developers.cloudflare.com/workers/platform/pricing/)每天提供 10 万次请求。[Durable Objects](https://developers.cloudflare.com/durable-objects/platform/pricing/)每天提供 10 万次请求和 13,000 GB·秒运行额度，入站 WebSocket 消息按每 20 条计 1 次请求。[KV](https://developers.cloudflare.com/kv/platform/pricing/)提供 1 GB 存储空间和每天 1,000 次写入，每个暂存文件分别写入文件内容和元数据。

### 方案 B：Cloudflare Tunnel（保留本地服务）

不想把文件放云上？用 Tunnel 把本地服务安全暴露到公网：

```bash
# 安装 cloudflared
winget install Cloudflare.cloudflared          # Windows
brew install cloudflare/cloudflare/cloudflared # macOS

# 临时公网地址（无需账号）
cloudflared tunnel --url http://localhost:8787

# 固定域名（需 Cloudflare 账号 + 免费托管域名）
cloudflared tunnel login
cloudflared tunnel create sendshuttle
cloudflared tunnel route dns sendshuttle share.yourdomain.com
cloudflared tunnel run sendshuttle
```

### 跨网络 P2P 直连

选择 **云端**，两台设备输入同一个房间号即可尝试跨网直连。桌面端在 WebRTC 尚未建立时，会向支持 PCP 或 NAT-PMP 的路由器申请临时 UDP 映射。房间退出后 SendShuttle 会释放映射。系统 WebView 无法限定本地 UDP 端口范围，建议清空手动端口并保持自动映射开启。

两台设备都有可达的公网 IPv6 时，SendShuttle 会自动尝试 IPv6 直连。使用 IPv4 时，部分网络会按目标地址分配不同的公网端口。桌面端开启自动映射且未指定端口时，如果两个 STUN 服务观察到同一公网 IPv4 的相邻端口、路由器未提供映射且常规探测仍无应答，SendShuttle 会额外尝试一个低优先级的下一端口候选。实际连通性由 WebRTC 验证，端口分配不连续时可能失败。

普通版文件直连使用 WebRTC。[SendShuttle Native](docs/native-transport.md) 按收件人选择线路。同一份文件可以直传给另一台电脑，也能同时发到浏览器。点击「房间成员」里的设备可查看具体协议。连接工具里的网络自检和手动配对不会切换文件通道。

### 两台电脑跨网络传文件

两台电脑都使用新版 **SendShuttle Native**，加入同一个云端房间后正常发送即可。保留「自动选择」，应用会先试直传，遇到阻碍时再尝试 EasyTier。两端都能获取公网 IPv4 映射时，应用还可以借用房间协调双方打洞，无需填写节点、注册账号或安装组网软件。出现安全码时，请通过电话或当面核对。

在「连接工具」中看到「EasyTier · 辅助打洞直连」，说明辅助通道已经关闭，文件由两端直接传送。房间会收到建立连接所需的控制消息。网络限制仍可能导致直连失败。

云端两台新版 Native 在直连和可用专网失败后会提示「房间加密转发」。请再次核对安全码，双方确认后通过原房间加密传输。服务可以看到文件名和大小，不暂存文件内容。普通网页端手动选择的实时转发没有这层端到端加密。

如果双方已有同一个 Tailscale 专网，可以在入房前打开「设置 → 文件传输 → 自定义直连协议」，分别点「去授权」。在系统浏览器确认一次即可，应用只接入自己的文件通道。Tailscale 可能通过中继传输。授权保留在本机，可在同一位置移除。内置组网支持 Windows x64、macOS 13 及以上和 Linux x64。详情见[选路和使用范围](docs/native-transport.md#应用内组网)。

如果跨网直连始终失败，云端双方可在「设置 → 文件传输 → 自定义直连协议 → 应用内组网」选择「优先 Akkio 公共中转」。仅双方都开启时才会连接第三方节点，文件端到端加密。该节点使用限时共享带宽，默认关闭。

### 通过系统 Tailscale 建房

双方安装 [Tailscale](https://tailscale.com/download) 并加入同一个 Tailnet。桌面端在入房页展开「更多连接方式」选择 **Tailscale 建房**，应用会检测本机地址。也可以点「重新检测」。只需一台电脑建房，另一台设备扫码或打开邀请链接。

房间服务监听本机回环和 Tailscale IPv4 地址，文件通过房间连接分块传给在线成员。两台设备互传时，托管房间的电脑就是其中一端。传输时可以用 `tailscale status` 查看底层选路，`direct` 表示设备间直连，`relay` 或 `peer-relay` 表示 Tailscale 正在转发流量。

### 直连失败后如何发送

双方在线时，首次 WebRTC 直连未成功会自动重新协商一次。同一对端的并发文件共用这轮重试。仍未连通时，点「重试直连」，或在文件卡片中选择其他方式。可用选项取决于房间服务。拒绝安全配对会停止整批发送。

- **使用免费中继**。配置了 [rstream 项目](DEPLOY.md#免费-turn-中继可选) 的云端房间支持此选项。发送方点击后由房间服务申请临时 TURN 凭据，双方都无需填写账号。所有房间共享该项目的月额度。额度不足或服务不可用时，可以展开「其他发送方式」。
- **自定义 TURN**（未启用免费中继时显示「使用 TURN 中继」）。发送方可在 [ExpressTURN](https://www.expressturn.com/) 注册账号，核对预填地址，填入 Dashboard 的 Username 和 Password。也可填写自建服务的 `host:port`、`turn:` 或 `turns:` 地址。勾选记住配置只在当前房间内生效。[rstream 免登录工具](https://rstream.io/tools/turn-server)仅用于短时测试。
- 两种 TURN 方式都通过所选服务转发加密数据，接收方只需在线并支持 TURN。建议双方至少更新至 rc.4，以支持慢速链路上的分块确认。
- **改用实时转发**。双方在线且使用支持实时转发的客户端时，通过云端房间的 WebSocket 分块转发，占用房间服务的请求和运行额度，文件内容不写入 KV。
- **上传到服务器暂存 24 小时**。仅限未发布且不超过 25 MiB 的文件，可供稍后加入的设备下载。云端版本使用 KV 暂存。直连失败、TURN 失败及对方离线均不会自动触发上传。

传输中断后可以在原房间重试。双方支持续传且保留进度时会从断点恢复，已送达的成员不会收到重复文件。新版房间服务只把带收件人名单的实时文件卡片发给发送方和本次接收方，文件名仍通过房间服务转发。旧服务可能把卡片广播到房间并记入历史。

### 收到文件后

桌面端先将文件写入临时目录。点击文件卡片选择位置，或用底部按钮一键保存到下载文件夹或已设置的目录。存放时自动避开同名文件。支持文件夹选择器的浏览器可以一次选目录保存多份文件，其他浏览器逐个下载。普通网页下载只能确认浏览器已开始下载，请检查浏览器的下载结果。

离开房间或更改连接前，应用会提醒处理未保存和待发送的文件。主动离开会清理未保存内容。桌面应用意外退出后，重启时会尝试找回最近 24 小时内收完、有本地接收记录且仍保留在临时目录中的文件。请及时保存。未传完的文件不能跨进程续传。

---

## 桌面端（Tauri 2 + 系统 WebView）

```bash
# 开发运行（自动拉起内置服务）
npm run desktop

# 打包三平台安装包 → release/ 目录
npm run desktop:pack
```

产物（Tauri bundler 按平台生成）：
- Windows：NSIS 安装包 `.exe` + MSI
- macOS：`.dmg` + 应用包
- Linux：AppImage + deb

桌面端默认连接云端 `https://glmd.de5.net`。要在同一 Wi-Fi 内互传，可以在入房页展开「更多连接方式」，选择「局域网」后建房。只输入房间号时两端必须使用相同服务。粘贴完整邀请时，核对来源并点击加入即可临时连接邀请方，离开后恢复自己的服务。

云端模式的「代理设置」仍可填写并保存（跟随系统/直连/自定义地址）。注意 Tauri 系统 WebView 没有会话级代理 API，目前实际流量跟随系统代理，自定义代理待后端转发实现；局域网模式始终直连。

系统 WebView 无法限定本地 ICE 端口范围。桌面试用包的原生 WebRTC 支持手动填写 UDP 端口范围，也可使用现有的 PCP/NAT-PMP 自动映射。两种 WebRTC 引擎都按实际候选端口申请映射。原生 QUIC 使用独立的 UDP socket。

桌面端支持托盘常驻、关闭窗口隐藏到托盘、拖拽发送文件。`SENDSHUTTLE_URL` 环境变量可覆盖启动时的云端地址。

排查直连时，让两端进入同一房间，发送一次文件。出现问题后，在两台电脑上从托盘菜单选择 **导出连接诊断日志…**。日志自动保存在本机数据目录，重启后也能导出最近的记录。两份报告可以按协商和传输标识匹配，查看信令收发、ICE 候选类型、连通性探测的请求与应答、数据通道状态和文件写入进度。报告保留地址类别与端口，省略完整 IP、房间号、聊天正文、文件名和 SDP 原文。

先找最近一次 `app.start` 核对版本，再用 `offerId` 匹配两端协商，用 `link` 关联本端事件。查看 `rtc.router-map` 的 `probe` 了解 PCP 和 NAT-PMP 的结果，`rtc.predicted-candidate` 只表示生成了候选。连接关闭时的 `rtc.summary` 保留最后一次非空采样，`ice-no-reply` 表示采样时发出了探测且未收到对方请求或应答。不同时间的 `rtc.stats` 是累计值，不能相加。

推送 `v1.0.0` 这样的版本标签会通过 GitHub Actions 构建 Windows、macOS、Linux 和 Android 安装包，全部成功后发布到 Releases。也可以手动运行 **SendShuttle App Release**，勾选「同时构建 SendShuttle Native 桌面版」，在同一版本中提供 Windows x64、Apple 芯片 Mac、Intel Mac 和 Linux x64 的 Native 安装包。

只想试用 Native 版时，勾选「同时构建 SendShuttle Native 桌面版」，取消勾选「发布到 GitHub Releases」。构建通过后可在本次 Actions 运行记录的 **Artifacts** 下载 Native 安装包，保留 7 天。普通桌面版和 Android 在此模式下只做构建验证，不上传安装包，Releases 页面保持不变。

Windows 和 Linux 安装包未签名。macOS 使用临时签名，未经 Apple 公证。Android APK 使用临时调试签名，适合手动安装测试，不同构建之间可能需要卸载旧版才能安装。

### 可选的 NativeP2P 桌面试用包

在 [Releases](https://github.com/cool2528/SendShuttle/releases) 中选择文件名以 `SendShuttle-Native_` 开头的安装包。Windows 选 `x64-setup.exe`，Apple 芯片 Mac 选 `aarch64.dmg`，Intel Mac 选 `x64.dmg`，Debian 或 Ubuntu 选 `amd64.deb`。无需另装 SDK 或 Node.js。

[构建与验证说明](docs/native-transport.md)包含所需 SDK 和浏览器测试。常规安装包保持原路径。试用包使用独立的应用标识，首次启动默认选「自动选择」。升级会尊重已保存的开关，包括明确关闭的选项。

- 浏览器继续使用内置 WebRTC，无需安装插件。两台新版桌面可通过成员信息或定向信令协商 QUIC。通过独立渠道核对六位安全码后再确认。
- 需要恢复原有路径时，在「设置 → 文件传输」选择「系统兼容模式」并重新入房。修改传输设置会中断当前房间的传输。

---

## 移动端（Android / iOS）

### 方式一：PWA（零安装）

手机浏览器打开服务地址 → 菜单 → 「添加到主屏幕」。之后像原生 App 一样全屏运行，支持：
- 相机直接拍照发送
- 系统分享面板「分享到 SendShuttle」
- 离线 App Shell

### 方式二：Capacitor 原生壳

```bash
# 首次添加平台，在仓库根目录构建本地界面
VITE_SENDSHUTTLE_NATIVE_APP=true npm run build:web
cd apps/mobile
npx cap add android
APP_VERSION=1.2.0-rc.11 node ../../scripts/prepare-android.mjs
# iOS 需要 macOS 和 Xcode
npx cap add ios
node ../../scripts/generate-icons.mjs ios

# 每次前端改动后
npx cap sync

# 打开原生 IDE 编译
npx cap open android    # Android Studio
npx cap open ios        # Xcode（macOS）
```

本地构建可指定服务器地址，原生 App 内也可以随时修改：

```bash
VITE_SENDSHUTTLE_NATIVE_APP=true VITE_SENDSHUTTLE_SERVER_URL=https://your-domain.example npm run build:web
cd apps/mobile
npx cap sync android
```

GitHub Actions 默认使用 `https://glmd.de5.net`，可通过仓库 Actions 变量 `SENDSHUTTLE_SERVER_URL` 修改默认值。

详见 [apps/mobile/README.md](apps/mobile/README.md)。

---

## 项目结构

```
SendShuttle/
├── packages/shared/       协议与公共类型（三端共用）
├── apps/
│   ├── server/            本地 / 局域网 Node 服务端
│   │   └── src/
│   │       ├── index.ts   HTTP + WS + 静态托管
│   │       ├── rooms.ts   房间 / 广播 / 信令
│   │       ├── storage.ts 中转文件存储 + Range
│   │       └── discovery.ts mDNS 服务发现
│   ├── worker/            Cloudflare Workers + DO + KV
│   ├── web/               React PWA（移动优先）
│   │   ├── public/        manifest / sw / 图标
│   │   └── src/
│   │       ├── lib/       rtc / useSendShuttle / relay / session
│   │       └── components/ Gate / ChatView / MessageList / Composer / QrSheet
│   ├── desktop/           Tauri 壳（src-tauri/ 为 Rust 主进程）
│   └── mobile/            Capacitor 配置
└── scripts/smoke.mjs      端到端冒烟测试
```

---

## 验证

```bash
npm run smoke     # 健康接口、上传下载、聊天、房间能力、信令和静态托管
```

## GitHub 仓库

- 地址：`https://github.com/cool2528/SendShuttle.git`
- CI、部署、常规打包和手动试用包工作流位于 `.github/workflows/`
- 部署所需 Secrets 与步骤见 [DEPLOY.md](DEPLOY.md)

## 环境变量

| 变量 | 默认值 | 说明 |
|------|--------|------|
| `PORT` | `8787` | 本地服务端口 |
| `SENDSHUTTLE_HOST` | `0.0.0.0` | 监听地址 |
| `SENDSHUTTLE_DATA` | `./data` | 中转文件目录 |
| `SENDSHUTTLE_WEB_DIST` | `../web/dist` | 前端产物目录 |
| `SENDSHUTTLE_URL` | `https://glmd.de5.net` | 桌面端启动时使用的云端服务地址 |
| `SENDSHUTTLE_SERVER_URL` | — | Capacitor 原生壳加载的远程地址，也可在 Actions 中设置同名变量指定默认服务 |
| `VITE_SENDSHUTTLE_NATIVE_APP` | `false` | 构建移动端本地界面时设为 `true` |
| `VITE_SENDSHUTTLE_SERVER_URL` | `https://glmd.de5.net` | 移动端本地界面首次连接的服务 |
| `VITE_SENDSHUTTLE_SOURCE_URL` | 当前 GitHub 构建对应的源码 | 自建或修改后部署时，指向实际运行版本的完整源码 |

升级时可以沿用原有环境变量和本地设置。新旧变量同时存在时优先读取新名称。

## 安全设计

- 房间号隔离：不同房间的消息、成员、文件互不干扰。
- 信令定向转发：WebRTC offer/answer 只发给指定 peer，不广播。
- 路径穿越防护：文件路径经过 `path.resolve` 校验前缀。
- 上传体积限制：服务端 / Worker 双层限额，超限立即中断。
- 中转 TTL：默认 24 小时自动清理过期文件。
- 中继由发送方选择。使用 TURN 时，加密的文件数据会经过所选服务商。

## 开源许可

本项目采用 [GNU Affero General Public License 第 3 版](LICENSE)（`AGPL-3.0-only`）。应用的「设置 → 开源许可」可查看许可证全文并获取对应源码。若修改程序并通过网络向用户提供服务，请在应用中提供该修改版本的完整对应源码。第三方依赖沿用各自的许可证。
