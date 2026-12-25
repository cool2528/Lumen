/**
 * SendShuttle 端到端冒烟测试
 *
 * 启动内置服务端 → 验证健康接口 / 信息接口 / 中转上传下载 /
 * WebSocket 双客户端聊天与信令转发 → 输出结果 → 自动关闭。
 *
 * 用法：node scripts/smoke.mjs [port] [--bundled]
 */
import { spawn } from 'node:child_process';
import { checkRoomProtocol } from './room-protocol.mjs';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.argv.slice(2).find((arg) => /^\d+$/.test(arg)) || 18991);
const BASE = `http://127.0.0.1:${PORT}`;
const bundled = process.argv.includes('--bundled');
const dataDir = await mkdtemp(path.join(os.tmpdir(), 'lumen-smoke-'));

let child = null;
const results = [];

function check(name, ok, detail = '') {
  results.push({ name, ok, detail });
  console.log(`${ok ? '  ✓' : '  ✗'} ${name}${detail ? ` — ${detail}` : ''}`);
}

function httpReq(method, pathname, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      `${BASE}${pathname}`,
      { method, headers },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
      },
    );
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

function waitHealth(tries = 80) {
  return new Promise((resolve, reject) => {
    const tick = (n) => {
      httpReq('GET', '/api/health')
        .then((r) => (r.status === 200 ? resolve() : retry(n)))
        .catch(() => retry(n));
    };
    const retry = (n) => (n <= 0 ? reject(new Error('健康检查超时')) : setTimeout(() => tick(n - 1), 200));
    tick(tries);
  });
}

async function main() {
  console.log(`\n  SendShuttle 冒烟测试 · ${BASE}\n`);

  // 1. 启动服务端
  const serverArgs = bundled
    ? [path.join(ROOT, 'apps/server/dist/index.mjs')]
    : [path.join(ROOT, 'node_modules/tsx/dist/cli.mjs'), path.join(ROOT, 'apps/server/src/index.ts')];
  child = spawn(process.execPath, serverArgs, {
    cwd: ROOT,
    env: { ...process.env, PORT: String(PORT), SENDSHUTTLE_HOST: '127.0.0.1', SENDSHUTTLE_DATA: dataDir },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stderr.on('data', (d) => process.stderr.write(`[server] ${d}`));

  await waitHealth();
  check('服务端启动 + /api/health', true);

  // 2. /api/info
  const info = await httpReq('GET', '/api/info');
  const infoJson = JSON.parse(info.body.toString());
  check('/api/info 返回模式与端口', info.status === 200 && infoJson.mode === 'lan' && infoJson.port === PORT);

  // 3. 中转上传
  const payload = Buffer.from('lumen-relay-smoke-' + Date.now());
  const up = await httpReq('POST', `/api/upload?name=${encodeURIComponent('smoke.txt')}&mime=text/plain`, payload, {
    'content-type': 'text/plain',
  });
  const upJson = JSON.parse(up.body.toString());
  check('中转上传', up.status === 200 && !!upJson.url && upJson.size === payload.length, upJson.url);

  // 4. 中转下载
  const down = await httpReq('GET', upJson.url);
  check('中转下载内容一致', down.status === 200 && down.body.equals(payload));

  // 5. Range 请求
  const range = await httpReq('GET', upJson.url, null, { range: 'bytes=0-3' });
  check('HTTP Range 分片', range.status === 206 && range.body.length === 4);

  // 6. WebSocket 双端聊天 + 信令
  const WebSocket = (await import('ws')).default;
  const a = new WebSocket(`ws://127.0.0.1:${PORT}/ws`);
  const b = new WebSocket(`ws://127.0.0.1:${PORT}/ws`);
  const got = { welcomeA: false, welcomeB: false, peersA: false, chatB: false, signalB: false };
  let capabilities = false;
  let idA = '';
  let idB = '';

  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('WebSocket 测试超时')), 8000);
    const maybeDone = () => {
      if (Object.values(got).every(Boolean)) {
        clearTimeout(timer);
        resolve();
      }
    };
    const wire = (ws, label) => {
      ws.on('message', (raw) => {
        const m = JSON.parse(raw.toString());
        if (m.t === 'welcome') {
          // 服务端在 join 时为无 id 的 peer 自动分配，welcome 中返回最终身份
          if (label === 'a') {
            got.welcomeA = true;
            idA = m.you.id;
          } else {
            got.welcomeB = true;
            idB = m.you.id;
          }
        }
        if (m.t === 'peers' && label === 'a' && m.peers.length === 2) {
          got.peersA = true;
          capabilities = m.peers.find(p => p.name === '甲')?.nativeFiles === 1
            && !('nativeFiles' in m.peers.find(p => p.name === '乙'));
        }
        if (m.t === 'chat' && label === 'b' && m.record?.text === 'hello-lumen') got.chatB = true;
        if (m.t === 'signal' && label === 'b' && m.data?.kind === 'offer') got.signalB = true;
        maybeDone();
      });
    };
    wire(a, 'a');
    wire(b, 'b');
    a.on('open', () => a.send(JSON.stringify({ t: 'join', room: 'SMOKE', peer: { name: '甲', nativeFiles: 1 } })));
    b.on('open', () => setTimeout(() => b.send(JSON.stringify({ t: 'join', room: 'SMOKE', peer: { name: '乙', nativeFiles: 2 } })), 80));
    a.on('error', reject);
    b.on('error', reject);

    // 等两边进房后发消息和信令（用 b 在 welcome 中拿到的真实 id）
    setTimeout(() => {
      a.send(JSON.stringify({ t: 'chat', kind: 'text', text: 'hello-lumen' }));
      a.send(JSON.stringify({ t: 'signal', to: idB, data: { kind: 'offer', sdp: 'v=0' } }));
    }, 350);
  });

  check('WebSocket 双人入房', got.welcomeA && got.welcomeB && got.peersA);
  check('仅转发已支持的 NativeP2P 文件协议版本', capabilities);
  check('聊天广播', got.chatB);
  check('WebRTC 信令定向转发', got.signalB);

  // 6.5 房间锁定：锁定时禁止第三人加入，解锁后允许加入
  const lockOk = await new Promise((resolve) => {
    let lockedBroadcast = false;
    let rejectedCode = 0;
    let unlockedJoin = false;
    const onMsgB = (raw) => {
      const m = JSON.parse(raw.toString());
      if (m.t === 'locked' && m.locked === true) {
        lockedBroadcast = true;
        const c = new WebSocket(`ws://127.0.0.1:${PORT}/ws?room=SMOKE`);
        c.on('open', () => c.send(JSON.stringify({ t: 'join', room: 'SMOKE', peer: { name: '丙' } })));
        c.on('close', (code) => {
          rejectedCode = code;
          a.send(JSON.stringify({ t: 'lock', locked: false }));
          setTimeout(() => {
            const d = new WebSocket(`ws://127.0.0.1:${PORT}/ws?room=SMOKE`);
            d.on('open', () => d.send(JSON.stringify({ t: 'join', room: 'SMOKE', peer: { name: '丁' } })));
            d.on('message', (dRaw) => {
              const dm = JSON.parse(dRaw.toString());
              if (dm.t === 'welcome') {
                unlockedJoin = true;
                d.close();
                b.off('message', onMsgB);
                resolve(lockedBroadcast && rejectedCode === 4003 && unlockedJoin);
              }
            });
            d.on('error', () => resolve(false));
          }, 80);
        });
        c.on('error', () => {});
      }
    };
    b.on('message', onMsgB);
    a.send(JSON.stringify({ t: 'lock', locked: true }));
    setTimeout(() => resolve(false), 4000);
  });
  check('房间锁定与解锁权限控制', lockOk);
  await checkRoomProtocol(BASE);

  a.close();
  b.close();

  // 6.6 安全头与 Range 后缀范围校验
  const xssUp = await httpReq('POST', '/api/upload?name=evil.html&mime=text/html', Buffer.from('<script>alert(1)</script>'));
  const xssMeta = JSON.parse(xssUp.body.toString());
  const xssDl = await httpReq('GET', `${xssMeta.url}?inline=1`);
  check(
    'inline=1 阻断 HTML/SVG 同源 XSS',
    xssDl.status === 200
      && String(xssDl.headers['content-disposition'] || '').startsWith('attachment;')
      && xssDl.headers['x-content-type-options'] === 'nosniff'
      && String(xssDl.headers['content-security-policy'] || '').includes('sandbox'),
  );

  const suffixRange = await httpReq('GET', xssMeta.url, null, { range: 'bytes=-9' });
  const badRange = await httpReq('GET', xssMeta.url, null, { range: 'bytes=-' });
  check(
    'HTTP Range 后缀与非法范围校验',
    suffixRange.status === 206 && suffixRange.body.toString() === '</script>' && badRange.status === 416,
  );

  // 7. 静态资源（如果已构建）
  try {
    const html = await httpReq('GET', '/');
    check('静态前端可访问', html.status === 200 && html.body.length > 0);
  } catch {
    check('静态前端可访问', false, '前端未构建，跳过');
  }

  const failed = results.filter((r) => !r.ok);
  console.log(`\n  结果：${results.length - failed.length}/${results.length} 通过\n`);
  if (failed.length) process.exitCode = 1;
}

main()
  .catch((err) => {
    console.error('\n  冒烟测试异常:', err);
    process.exitCode = 1;
  })
  .finally(async () => {
    if (child?.pid && child.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit');
      child.kill('SIGTERM');
      await exited;
    }
    await rm(dataDir, { recursive: true, force: true });
  });
