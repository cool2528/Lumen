import { readFile, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

export function deployment(environment, event, ref) {
  if (ref !== 'refs/heads/main') throw new Error('部署仅允许使用 main 分支');
  if (environment === 'preview' && ['push', 'workflow_dispatch'].includes(event)) {
    return { name: 'lumen-preview', config: 'wrangler.preview.toml',
      title: 'SENDSHUTTLE_FILES_PREVIEW', previous: 'LUMEN_FILES_PREVIEW', placeholder: 'REPLACE_WITH_PREVIEW_KV_NAMESPACE_ID' };
  }
  if (environment === 'production' && event === 'workflow_dispatch') {
    return { name: 'lumen', config: 'wrangler.toml',
      title: 'SENDSHUTTLE_FILES', previous: 'LUMEN_FILES', placeholder: 'REPLACE_WITH_KV_NAMESPACE_ID' };
  }
  throw new Error('生产部署只能在 Actions 手动选择 production');
}

const validId = id => /^[0-9a-f]{32}$/i.test(id);

export async function namespace(target, env, request = fetch) {
  const account = env.CLOUDFLARE_ACCOUNT_ID;
  const token = env.CLOUDFLARE_API_TOKEN;
  if (!validId(account) || !token) throw new Error('当前环境的 Cloudflare 凭据未配置或无效');
  const expected = target.name === 'lumen' ? env.CLOUDFLARE_KV_NAMESPACE_ID : '';
  if (expected && !validId(expected)) throw new Error('生产 KV ID 格式错误');
  const api = async (suffix, options = {}) => {
    const response = await request(
      `https://api.cloudflare.com/client/v4/accounts/${account}/storage/kv/namespaces${suffix}`,
      { ...options, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' } },
    );
    if (!response.ok) throw new Error(`Cloudflare KV 请求失败，HTTP ${response.status}`);
    const json = await response.json();
    if (!json.success || !json.result) throw new Error('Cloudflare KV 请求未成功');
    return json;
  };
  // 已部署的 Worker 继续读取原命名空间，新账号才按新名称创建。
  let found, current;
  for (let page = 1; ; page++) {
    const list = await api(`?per_page=100&page=${page}`);
    found = list.result.find(item => expected ? item.id === expected : item.title === target.previous);
    current ??= list.result.find(item => item.title === target.title);
    if (found || page >= (list.result_info?.total_pages ?? 1)) break;
  }
  if (expected && (!found || ['LUMEN_FILES_PREVIEW', 'SENDSHUTTLE_FILES_PREVIEW'].includes(found.title))) {
    throw new Error('生产 KV 不存在或指向预览环境');
  }
  found ??= current;
  if (!found) {
    found = (await api('', { method: 'POST', body: JSON.stringify({ title: target.title }) })).result;
  }
  if (!validId(found.id) || (!expected && ![target.title, target.previous].includes(found.title))) throw new Error('无法匹配当前环境的 KV');
  return found.id;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const env = process.env;
  const target = deployment(env.DEPLOY_TARGET, env.GITHUB_EVENT_NAME, env.GITHUB_REF);
  const config = await readFile(target.config, 'utf8');
  if (!config.includes(target.placeholder) || config.match(/^name = "([^"]+)"/m)?.[1] !== target.name) {
    throw new Error('Worker 配置与目标环境不匹配');
  }
  const kv = await namespace(target, env);
  await writeFile(target.config, config.replace(target.placeholder, kv));
  await writeFile(env.GITHUB_OUTPUT, `config=${target.config}\nworker=${target.name}\n`, { flag: 'a' });
}
