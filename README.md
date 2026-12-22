# Lumen 流明

跨平台局域网 / 互联网文件快传与即时聊天。同一套前端，四种运行形态：

| 形态 | 平台 | 传输通道 |
|------|------|----------|
| **PWA** | 手机 / 平板 / 桌面浏览器 | 局域网直连 或 Cloudflare |
| **本地服务** | Windows / macOS / Linux | 局域网满速 + 服务端中转 |
| **Tauri 桌面端** | Windows / macOS / Linux | 内置服务 + 托盘常驻 |
| **Capacitor 原生端** | Android / iOS | 可上架应用商店 |

## 核心能力

- **优先点对点直连**。小图可内嵌。云端直连失败后可手动选择 TURN 中继或实时转发，只有主动选择暂存才会把文件上传到 Cloudflare KV。
- **大文件流式传输**：桌面端按块读取并接收到磁盘，进度与错误直接显示在文件卡片上；不设人为 P2P 文件大小上限。浏览器接收端因内存限制最多接收 200 MiB。
- **全免费零绑卡**：云端版只用 Cloudflare 免费层（Workers + Durable Objects + KV + Assets），不依赖需要绑卡的 R2。
- **实时聊天**：基于 WebSocket 的房间广播 + 输入状态 + 历史消息 + 系统通知。
- **扫码配对**：房间二维码 + 邀请链接，手机扫一扫即加入。
- **移动端友好**：响应式触屏布局、相机直传、系统分享面板接收文件、PWA 可安装到桌面。
- **零公网 IP**：Cloudflare Tunnel 免费内网穿透，或部署到 Cloudflare Workers 边缘节点。
- **完全免费**：所有依赖的服务免费额度足够个人 / 小团队。

---

## 5 分钟跑起来

### 前置要求

- Node.js 22.12.0+（推荐 22 或 24）
- npm 10+（Node 24 自带 npm 12）

### 一键启动

```bash
cd lumen
npm install
npm run serve       # 构建前端 + 启动本地服务端
```

启动后终端会打印：

```
  ╭─────────────────────────────────────────────╮
  │  LUMEN 流明 · 局域网快传 & 聊天              │
  ╰─────────────────────────────────────────────╯

  本机      http://localhost:8787
  局域网    http://192.168.1.23:8787
  数据目录  ./data
```

**手机与电脑连同一个 WiFi，浏览器打开「局域网」地址即可**。两边输入同一个房间号（或扫码）就能互传。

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
npx wrangler kv namespace create LUMEN_FILES
# 把输出的 id 填到 apps/worker/wrangler.toml 的 [[kv_namespaces]].id

# 3. 构建前端 + 部署
npm run deploy:worker
```

> GitHub Actions 部署时更省事：只需配置 `CLOUDFLARE_API_TOKEN` + `CLOUDFLARE_ACCOUNT_ID` 两个 Secret，workflow 会自动创建 KV 命名空间并注入配置。详见 [DEPLOY.md](DEPLOY.md)。
>
> **不需要 R2、不需要绑信用卡。** 中转存储用的是 KV 免费层。

部署完成后会得到一个 `https://lumen.<your-subdomain>.workers.dev` 地址，全球可访问，手机浏览器直接打开即可。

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
cloudflared tunnel create lumen
cloudflared tunnel route dns lumen share.yourdomain.com
cloudflared tunnel run lumen
```

### 跨网络 P2P 直连

选择 **云端**，两台设备输入同一个房间号即可尝试跨网直连。桌面端在 WebRTC 尚未建立时，会向支持 PCP 或 NAT-PMP 的路由器申请临时 UDP 映射。房间退出后 Lumen 会释放映射。系统 WebView 无法限定本地 UDP 端口范围，建议清空手动端口并保持自动映射开启。

两台设备都有可达的公网 IPv6 时，Lumen 会自动尝试 IPv6 直连。使用 IPv4 时，部分网络会按目标地址分配不同的公网端口。桌面端开启自动映射且未指定端口时，如果两个 STUN 服务观察到同一公网 IPv4 的相邻端口、路由器未提供映射且常规探测仍无应答，Lumen 会额外尝试一个低优先级的下一端口候选。实际连通性由 WebRTC 验证，端口分配不连续时可能失败。

一键网络自检只确认本机访问服务和获取映射的情况。默认文件直连使用 WebRTC。另有[桌面双协议试用包](docs/native-transport.md)，可对每位成员分别使用原生 WebRTC 或 NativeP2P QUIC。自检和手动配对不会切换文件通道，请以「成员与链路」中对端的实际状态为准。

### 通过 Tailscale 跨网传输

桌面端入房页的「连接方式」始终显示 **Tailscale**。已在房间时，点顶部当前模式返回入房页。双方安装 [Tailscale](https://tailscale.com/download) 并加入同一个 Tailnet。Lumen 启动和窗口重新获得焦点时会检测本机的 Tailscale IPv4 地址，也可点击「重新检测」。仅需一台电脑选择 Tailscale 并建房，另一台设备扫码或在浏览器打开邀请链接。

房间服务监听本机回环和 Tailscale IPv4 地址，文件通过房间连接分块传给在线成员。两台设备互传时，托管房间的电脑就是其中一端。传输时可以用 `tailscale status` 查看底层选路，`direct` 表示设备间直连，`relay` 或 `peer-relay` 表示 Tailscale 正在转发流量。

### 直连失败后如何发送

双方在线时，首次文件直连未成功会自动重新协商一次。同一对端的并发文件共用这轮重试。仍未连通时，在文件卡片上手动选择传输方式。

- **免费 TURN 中继**。配置了 [rstream 项目](DEPLOY.md#免费-turn-中继可选) 的云端房间支持此选项。发送方使用新版网页或桌面端 rc.5 及以上，点击后由房间服务申请临时凭据，双方都无需填写账号。所有房间共享该项目的月额度。额度不足或服务不可用时，可以手动选择其他方式。
- **自定义 TURN**（未启用免费中继时显示「使用 TURN 中继」）。发送方可在 [ExpressTURN](https://www.expressturn.com/) 注册账号，核对预填地址，填入 Dashboard 的 Username 和 Password。也可填写自建服务的 `host:port`、`turn:` 或 `turns:` 地址。勾选记住配置只在当前房间内生效。[rstream 免登录工具](https://rstream.io/tools/turn-server)仅用于短时测试。
- 两种 TURN 方式都通过所选服务转发加密数据，接收方只需在线并支持 TURN。建议双方至少更新至 rc.4，以支持慢速链路上的分块确认。
- **改用实时转发**。双方在线且使用支持实时转发的客户端时，通过云端房间的 WebSocket 分块转发，占用房间服务的请求和运行额度，文件内容不写入 KV。
- **上传到服务器暂存 24 小时**。仅限未发布且不超过 25 MiB 的文件，可供稍后加入的设备下载。云端版本使用 KV 暂存。直连失败、TURN 失败及对方离线均不会自动触发上传。

大文件流式接收需要双方使用新版客户端。桌面端先将收到的数据写入应用临时目录，点击文件卡片后选择保存位置。同一磁盘上保存时直接移动，跨磁盘时复制。传输中断后可在原房间重试。双方支持续传且保留进度时会从断点恢复。离开房间会清理未保存的临时文件，异常退出留下的临时文件会在下次启动时清理。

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

桌面端默认连接云端 `https://glmd.de5.net`，也可以在入房界面选择「局域网」，让同一网络的设备通过邀请链接加入。云端和局域网使用不同的房间服务，设备需要选择同一服务并输入相同房间号。桌面端会记住上次选择，房间顶部的模式标签可返回切换。

云端模式的「代理设置」仍可填写并保存（跟随系统/直连/自定义地址）。注意 Tauri 系统 WebView 没有会话级代理 API，目前实际流量跟随系统代理，自定义代理待后端转发实现；局域网模式始终直连。

系统 WebView 无法限定本地 ICE 端口范围。桌面试用包的原生 WebRTC 支持手动填写 UDP 端口范围，也可使用现有的 PCP/NAT-PMP 自动映射。两种 WebRTC 引擎都按实际候选端口申请映射。原生 QUIC 使用独立的 UDP socket。

桌面端支持托盘常驻、关闭窗口隐藏到托盘、拖拽发送文件。`LUMEN_URL` 环境变量可覆盖启动时的云端地址。

排查直连时，让两端进入同一房间，发送一次文件。出现问题后，在两台电脑上从托盘菜单选择 **导出连接诊断日志…**。日志自动保存在本机数据目录，重启后也能导出最近的记录。两份报告可以按协商和传输标识匹配，查看信令收发、ICE 候选类型、连通性探测的请求与应答、数据通道状态和文件写入进度。报告保留地址类别与端口，省略完整 IP、房间号、聊天正文、文件名和 SDP 原文。

先找最近一次 `app.start` 核对版本，再用 `offerId` 匹配两端协商，用 `link` 关联本端事件。查看 `rtc.router-map` 的 `probe` 了解 PCP 和 NAT-PMP 的结果，`rtc.predicted-candidate` 只表示生成了候选。连接关闭时的 `rtc.summary` 保留最后一次非空采样，`ice-no-reply` 表示采样时发出了探测且未收到对方请求或应答。不同时间的 `rtc.stats` 是累计值，不能相加。

推送 `v1.0.0` 这样的版本标签会通过 GitHub Actions 构建 Windows、macOS、Linux 和 Android 安装包，全部成功后发布到 Releases。也可以手动运行 **Lumen App Release**；取消发布选项时，仅在 Actions 运行记录中保留构建产物。

桌面安装包未签名；Android APK 使用临时调试签名，适合手动安装测试，不同构建之间可能需要卸载旧版才能安装。

### 可选的 NativeP2P 桌面试用包

[构建与验证说明](docs/native-transport.md)包含开关、所需 SDK 和浏览器测试。常规安装包保持原路径。试用包使用单独的应用标识，首次启动时两个开关均关闭。

- 要和网页互传，在桌面端开启「原生 WebRTC」。浏览器继续使用内置 WebRTC。
- 要在两台桌面间使用原生 QUIC，双方开启「NativeP2P QUIC」并使用支持 `nativeFiles: 1` 的房间服务。通过独立渠道核对六位安全码后再确认。
- 退出房间后关闭开关即可回到原有路径。修改传输设置会中断当前房间的传输。

---

## 移动端（Android / iOS）

### 方式一：PWA（零安装）

手机浏览器打开服务地址 → 菜单 → 「添加到主屏幕」。之后像原生 App 一样全屏运行，支持：
- 相机直接拍照发送
- 系统分享面板「分享到 Lumen」
- 离线 App Shell

### 方式二：Capacitor 原生壳

```bash
# 首次添加平台
npm run build:web
cd apps/mobile
npx cap add android
npx cap add ios

# 每次前端改动后
npx cap sync

# 打开原生 IDE 编译
npx cap open android    # Android Studio
npx cap open ios        # Xcode（macOS）
```

本地构建可指定服务器地址，原生 App 内也可以随时修改：

```bash
VITE_LUMEN_NATIVE_APP=true VITE_LUMEN_SERVER_URL=https://your-domain.example npm run build:web
cd apps/mobile
npx cap sync android
```

GitHub Actions 默认使用 `https://glmd.de5.net`，可通过仓库 Actions 变量 `LUMEN_SERVER_URL` 修改默认值。

详见 [apps/mobile/README.md](apps/mobile/README.md)。

---

## 项目结构

```
lumen/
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
│   │       ├── lib/       rtc / useLumen / relay / session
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

- 地址：`https://github.com/cool2528/Lumen.git`
- CI、部署、常规打包和手动试用包工作流位于 `.github/workflows/`
- 部署所需 Secrets 与步骤见 [DEPLOY.md](DEPLOY.md)

## 环境变量

| 变量 | 默认值 | 说明 |
|------|--------|------|
| `PORT` | `8787` | 本地服务端口 |
| `LUMEN_HOST` | `0.0.0.0` | 监听地址 |
| `LUMEN_DATA` | `./data` | 中转文件目录 |
| `LUMEN_WEB_DIST` | `../web/dist` | 前端产物目录 |
| `LUMEN_URL` | `https://glmd.de5.net` | 桌面端启动时使用的云端服务地址 |
| `LUMEN_SERVER_URL` | — | Capacitor 原生壳加载的远程地址 |

## 安全设计

- 房间号隔离：不同房间的消息、成员、文件互不干扰。
- 信令定向转发：WebRTC offer/answer 只发给指定 peer，不广播。
- 路径穿越防护：文件路径经过 `path.resolve` 校验前缀。
- 上传体积限制：服务端 / Worker 双层限额，超限立即中断。
- 中转 TTL：默认 24 小时自动清理过期文件。
- 无第三方追踪：所有数据只经过你自己的服务端或 Cloudflare 账户。

## License

MIT
