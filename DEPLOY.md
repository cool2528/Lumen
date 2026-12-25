# SendShuttle 部署配置清单

仓库地址：`https://github.com/cool2528/SendShuttle.git`

在 GitHub Actions 中创建 `preview` 和 `production` 两个环境，分别设置下表中的凭据。生产环境建议启用审批并限制到 `main` 分支。

| 环境 | 触发方式 | Worker | KV | 凭据名 |
|---|---|---|---|---|
| 预览 | `main` 上的 Web、Worker 或共享包变动，或手动选择 `preview` | [预览配置](apps/worker/wrangler.preview.toml) | `SENDSHUTTLE_FILES_PREVIEW` | `PREVIEW_CLOUDFLARE_API_TOKEN` 和 `PREVIEW_CLOUDFLARE_ACCOUNT_ID` |
| 生产 | 在 `main` 手动运行 SendShuttle Deploy 并选择 `production` | [生产配置](apps/worker/wrangler.toml) | `SENDSHUTTLE_FILES` 或指定的生产 ID | `CLOUDFLARE_API_TOKEN` 和 `CLOUDFLARE_ACCOUNT_ID` |

预览凭据均未设置时，推送只构建和检查。预览配置独立存放在 `apps/worker/wrangler.preview.toml`，使用独立的房间、默认域名和 1 小时文件有效期，关闭托管 TURN。生产仍使用 `wrangler.toml`。本地 `npm run deploy:worker` 直接面向生产，验证打包请在 `apps/worker` 运行 `npx wrangler deploy --config wrangler.preview.toml --dry-run`。

## 一、必填 Secrets（部署到 Cloudflare 用）

在 GitHub 仓库的 **Settings → Environments** 中打开对应环境，添加上述同名 Secret。

| Secret 名称 | 怎么获取 | 用途 |
|-------------|----------|------|
| `CLOUDFLARE_API_TOKEN` | Cloudflare 控制台 → 我的个人资料 → API 令牌 → 创建令牌 → 模板选「编辑 Cloudflare Workers」，权限需包含 `Account:Workers Scripts:Edit` + `Account:Workers KV Storage:Edit` + `Zone:DNS:Edit`（如用自定义域名） | Wrangler 部署 Worker + 自动创建 KV 命名空间 |
| `CLOUDFLARE_ACCOUNT_ID` | Cloudflare 控制台右侧栏「账户 ID」，或在 Workers 页面 URL 里看到的一串 32 位十六进制 | 指定部署到哪个账户 |

> 文件暂存使用 **Cloudflare KV**，[免费档](https://developers.cloudflare.com/kv/platform/pricing/)包含 1 GB 存储空间，无需开通 R2。
> `CLOUDFLARE_KV_NAMESPACE_ID` 是**可选** Secret——部署流程优先复用该环境已有的 KV，首次部署才创建 `SENDSHUTTLE_FILES`。升级无需更改已有 Worker 名称、域名或 KV ID。
> `GITHUB_TOKEN` 是 GitHub 自动提供的，桌面端 Release workflow 不需要手动配置。

### 免费 TURN 中继（可选）

在 [rstream](https://rstream.io/) 创建 Basic 项目，为该项目创建仅有 `turn.credentials.create` 权限的令牌。将项目 ID 和令牌分别保存为 Cloudflare 的生产 Worker 的两个加密变量。可以在控制台添加，也可以在 `apps/worker` 下用 Wrangler 交互式配置。

```bash
npx wrangler secret put RSTREAM_PROJECT_ID
npx wrangler secret put RSTREAM_API_TOKEN
```

重新入房后，直连失败的文件卡片显示「使用免费中继」。未配置时可用实时转发，手填 TURN 地址在「其他发送方式」中。只有用户点击免费中继且有其他在线成员时才会向[项目 API](https://rstream.io/docs/integrations/stun-turn) 申请 600 秒的临时凭据，仅返回给发送方。长期令牌只保存在 Worker，不能写到前端、仓库或日志。

所有房间共用一个 Durable Object 计数，不新增 KV 文件。默认按 [Basic 每月 5 GB](https://rstream.io/pricing) 预留预算，可在 `wrangler.toml` 的 `[vars]` 中设置 `TURN_MONTHLY_BYTES`（十进制字节数，设为 `"0"` 可关闭）。每个 UTC 自然月重新计数。每次按声明文件大小（至少 1 MiB）乘以接收人数，再乘以 2 估算双向流量。签发失败退回预留，签发成功后取消、失败或重试仍占用当次预留。同一来源每分钟最多申请 6 次，全局每分钟 30 次。

预留只控制 SendShuttle 的签发请求，无法限制已签发凭据的实际流量。用量和重置时间以 rstream 控制台为准。建议使用独立免费项目并监控用量。权限或额度异常时不会自动使用其他中继。

## 二、KV 命名空间（首次部署自动创建）

部署会按环境查询或创建对应命名空间。只有生产接受 `CLOUDFLARE_KV_NAMESPACE_ID`，配置的 ID 必须存在，且不得指向预览命名空间。

如需手动创建（可选）：

```bash
npx wrangler kv namespace create SENDSHUTTLE_FILES
# 把输出的 id 填到 wrangler.toml 的 [[kv_namespaces]].id
# 或把它设为 Secret: CLOUDFLARE_KV_NAMESPACE_ID
```

## 三、中转过期（自动，无需配置）

中转文件默认 24 小时过期。KV 用 `expirationTtl` 在写入时自动设置过期时间，**无需手动配置任何生命周期规则**。

> 只有手动选择暂存时才上传到 KV，单个文件上限 25 MiB。WebRTC 直连、TURN 中继和 WebSocket 实时转发均不将文件内容写入 KV。

## 四、可选：自定义域名

部署后打开 Wrangler 输出的 `https://<worker-name>.<subdomain>.workers.dev` 地址。若希望使用自定义域名，可以按以下步骤操作。

1. 在 Cloudflare 上托管域名（免费）
2. `apps/worker/wrangler.toml` 增加：
   ```toml
   [[routes]]
   pattern = "share.yourdomain.com"
   zone_name = "yourdomain.com"
   ```
3. 重新部署即可（需要 token 有 `Zone:DNS:Edit` 权限）

## 五、可选：桌面端 Release 签名

| 平台 | 需要的额外配置 |
|------|----------------|
| Windows | 代码签名证书（EV/OV 证书 + 密码），不签名也能安装但会有 SmartScreen 警告 |
| macOS | Apple Developer 账号 + `CSC_LINK` / `CSC_KEY_PASSWORD` secrets，不签名需要用户右键打开 |
| Linux | 无需额外配置 |

不配置也能正常打包 Release，只是安装时有系统提示。

## 六、本地开发不需要任何 Secret

```bash
npm install
npm run serve
```

本地服务端完全离线运行，不需要 Cloudflare 账号。只有「部署到云端」才需要上面的配置。

---

## 快速对照表

- ✅ **只推代码 + CI 构建测试**：零配置，push 到 main 即自动跑 ci.yml
- ✅ **自动预览**使用 `PREVIEW_` 前缀凭据，**生产**需要在 Actions 手动选择 `production`。
- ✅ **打包与发布**。推送版本标签，或手动运行 [SendShuttle App Release](.github/workflows/release.yml) 并勾选发布。发布双协议版还需勾选「同时构建 SendShuttle Native 双协议桌面版」。Android 默认连接 `https://glmd.de5.net`，可用 Actions 变量 `SENDSHUTTLE_SERVER_URL` 修改，App 内也可修改。
