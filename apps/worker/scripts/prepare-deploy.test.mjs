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
    assert.deepEqual(JSON.parse(options.body), { title: preview.title });
    return Response.json({ success: true, result: preview });
  });
  assert.equal(created, preview.id);
});
