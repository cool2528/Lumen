# Lumen 部署配置清单

仓库地址：`https://github.com/cool2528/Lumen.git`

把项目推上去后，按下表配置即可让 GitHub Actions 自动构建 + 部署。

## 一、必填 Secrets（部署到 Cloudflare 用）

在 GitHub 仓库 → **Settings** → **Secrets and variables** → **Actions** → **New repository secret** 添加：

| Secret 名称 | 怎么获取 | 用途 |
|-------------|----------|------|
| `CLOUDFLARE_API_TOKEN` | Cloudflare 控制台 → 我的个人资料 → API 令牌 → 创建令牌 → 模板选「编辑 Cloudflare Workers」，权限需包含 `Account:Workers Scripts:Edit` + `Account:R2:Edit` + `Zone:DNS:Edit`（如用自定义域名） | Wrangler 部署 Worker 和创建 R2 桶 |
| `CLOUDFLARE_ACCOUNT_ID` | Cloudflare 控制台右侧栏「账户 ID」，或在 Workers 页面 URL 里看到的一串 32 位十六进制 | 指定部署到哪个账户 |

> `GITHUB_TOKEN` 是 GitHub 自动提供的，桌面端 Release workflow 不需要手动配置。

## 二、R2 桶（首次部署时自动创建）

deploy.yml 里已经包含 `npx wrangler r2 bucket create lumen-files`，首次运行会自动创建。如果 token 权限不足，手动创建一次即可：

```bash
npx wrangler r2 bucket create lumen-files
```

## 三、R2 生命周期规则（可选但推荐）

中转文件默认 24 小时过期。代码里做了 TTL 标记，但真正的物理清理需要配置 R2  Lifecycle：

Cloudflare 控制台 → R2 → `lumen-files` 桶 → **Settings** → **Lifecycle rules** → 添加规则：
- 条件：对象年龄 > 1 天
- 动作：删除对象

## 四、可选：自定义域名

部署后默认地址是 `https://lumen.<subdomain>.workers.dev`。想用自定义域名：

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
- ✅ **自动部署到 Cloudflare**：填 `CLOUDFLARE_API_TOKEN` + `CLOUDFLARE_ACCOUNT_ID`
- ✅ **自动打包桌面端 Release**：零配置，push `v*` 标签或手动触发 release.yml
