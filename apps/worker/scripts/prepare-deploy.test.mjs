import test from 'node:test';
import assert from 'node:assert/strict';
import { deployment, namespace } from './prepare-deploy.mjs';

const ref = 'refs/heads/main';
const env = { CLOUDFLARE_ACCOUNT_ID: 'a'.repeat(32), CLOUDFLARE_API_TOKEN: 'unit-test' };
const prod = { id: '1'.repeat(32), title: 'LUMEN_FILES' };
const preview = { id: '2'.repeat(32), title: 'LUMEN_FILES_PREVIEW' };
const list = async () => Response.json({ success: true, result: [prod, preview] });

test('推送只能预览，生产仅限手动从 main 发布', () => {
  assert.throws(() => deployment('production', 'push', ref));
  assert.throws(() => deployment('production', 'workflow_dispatch', 'refs/heads/other'));
  assert.throws(() => deployment('preview', 'pull_request', ref));
  assert.equal(deployment('production', 'workflow_dispatch', ref).name, 'lumen');
  assert.equal(deployment('preview', 'push', ref).config, 'wrangler.preview.toml');
});

test('隔离生产和预览命名空间，失败时不创建其他资源', async () => {
  const production = deployment('production', 'workflow_dispatch', ref);
  const stage = deployment('preview', 'push', ref);
  assert.equal(await namespace(stage, { ...env, CLOUDFLARE_KV_NAMESPACE_ID: prod.id }, list), preview.id);
  assert.equal(await namespace(production, env, list), prod.id);
  await assert.rejects(namespace(production, { ...env, CLOUDFLARE_KV_NAMESPACE_ID: preview.id }, list), /预览/);
  let requests = 0;
  await assert.rejects(namespace(stage, env, async () => {
    requests++;
    return new Response(null, { status: 403 });
  }), /403/);
  assert.equal(requests, 1);
  const created = await namespace(stage, env, async (_, options) => {
    if (!options.method) return Response.json({ success: true, result: [prod] });
    assert.deepEqual(JSON.parse(options.body), { title: 'SENDSHUTTLE_FILES_PREVIEW' });
    return Response.json({ success: true, result: { ...preview, title: stage.title } });
  });
  assert.equal(created, preview.id);
});

test('改名后复用原有空间，新旧预览 ID 都不能作为生产空间', async () => {
  const production = deployment('production', 'workflow_dispatch', ref);
  const stage = deployment('preview', 'push', ref);
  const next = { id: '3'.repeat(32), title: production.title };
  const nextPreview = { id: '4'.repeat(32), title: stage.title };
  const pages = async url => Response.json({ success: true, result_info: { total_pages: 2 },
    result: url.endsWith('page=1') ? [next, nextPreview] : [prod, preview] });
  assert.equal(await namespace(production, env, pages), prod.id);
  assert.equal(await namespace(stage, env, pages), preview.id);
  assert.equal(await namespace(production, { ...env, CLOUDFLARE_KV_NAMESPACE_ID: next.id }, pages), next.id);
  await assert.rejects(namespace(production, { ...env, CLOUDFLARE_KV_NAMESPACE_ID: nextPreview.id }, pages), /预览/);
  const fresh = async () => Response.json({ success: true, result: [next, nextPreview] });
  assert.equal(await namespace(production, env, fresh), next.id);
  assert.equal(await namespace(stage, env, fresh), nextPreview.id);
});
