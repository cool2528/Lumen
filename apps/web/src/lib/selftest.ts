/** 一键网络自检：服务器延迟 + ICE 收集到的映射端点与候选构成，结果供链路面板展示。 */
import { ORIGIN } from './env';
import { addressScope, diagnostic, failureKind } from './diagnostics';
import { loadNativeConfig, parseServers } from './nativeConfig';

export type SelfTestResult = {
  /** 到当前 SendShuttle 服务的 /api/health 往返毫秒数，失败为 null */
  latencyMs: number | null;
  /** STUN 观察到的映射端点（去重后） */
  srflx: Array<{ address: string; port: number }>;
  hostCount: number;
  relayCount: number;
  natHint: string;
  /** 数据来源：native = NativeP2P 组件实测，browser = 浏览器 ICE 收集 */
  source?: 'native' | 'browser';
  /** native 探测耗时（毫秒） */
  elapsedMs?: number;
};

function selfTestResult(result: Omit<SelfTestResult, 'natHint'>): SelfTestResult {
  const { srflx, source, latencyMs, elapsedMs, hostCount, relayCount } = result;
  const ipv4 = srflx.filter(s => addressScope(s.address) === 'public-v4');
  const v4Ports = new Set(ipv4.map(s => s.port)).size;
  const globalV6 = srflx.filter(s => addressScope(s.address) === 'global-v6').length;
  diagnostic('network.self-test', {
    source, latencyMs: latencyMs ?? undefined, elapsedMs, hostCount, relayCount,
    mappings: srflx.length, v4Ports, globalV6, peerTested: false,
  });
  const natHint = !srflx.length ? '未获取到 STUN 映射，请查看成员的实际链路状态。'
    : v4Ports > 1 ? '检测到多个 IPv4 映射端口，跨网直连可能受限。请查看成员的实际链路状态。'
    : '本机可访问 STUN。自检未测试对端，直连状态以成员列表为准。';
  return { ...result, natHint };
}

async function measureLatency(): Promise<number | null> {
  const started = performance.now();
  try {
    const res = await fetch(`${ORIGIN}/api/health`, { cache: 'no-store' });
    if (!res.ok) return null;
    await res.json().catch(() => undefined);
    return Math.round(performance.now() - started);
  } catch {
    return null;
  }
}

function gatherIce(): Promise<{ srflx: SelfTestResult['srflx']; hostCount: number; relayCount: number }> {
  return new Promise((resolve) => {
    const srflx: SelfTestResult['srflx'] = [];
    let hostCount = 0;
    let relayCount = 0;
    let pc: RTCPeerConnection | null = null;
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      try {
        pc?.close();
      } catch {
        /* ignore */
      }
      const seen = new Set<string>();
      const deduped = srflx.filter((s) => {
        const key = `${s.address}:${s.port}`;
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      });
      resolve({ srflx: deduped, hostCount, relayCount });
    };
    try {
      pc = new RTCPeerConnection({
        iceServers: [{ urls: ['stun:stun.cloudflare.com:3478', 'stun:stun.l.google.com:19302'] }],
      });
    } catch {
      resolve({ srflx, hostCount, relayCount });
      return;
    }
    pc.createDataChannel('lumen-selftest');
    pc.onicecandidate = (event) => {
      const candidate = event.candidate;
      if (!candidate) {
        finish();
        return;
      }
      if (candidate.type === 'srflx' && candidate.address && candidate.port) {
        srflx.push({ address: candidate.address, port: candidate.port });
      }
      else if (candidate.type === 'host') hostCount += 1;
      else if (candidate.type === 'relay') relayCount += 1;
    };
    pc.onicegatheringstatechange = () => {
      if (pc?.iceGatheringState === 'complete') finish();
    };
    pc.createOffer()
      .then((offer) => pc?.setLocalDescription(offer))
      .catch(() => finish());
    setTimeout(finish, 8000);
  });
}

export async function runNetworkSelfTest(): Promise<SelfTestResult> {
  const [latencyMs, ice] = await Promise.all([measureLatency(), gatherIce()]);
  return selfTestResult({ latencyMs, ...ice, source: 'browser' });
}

/** 优先用桌面端打包的 NativeP2P 组件做 STUN 探测（真实 ICE socket），不可用时返回 null 由浏览器路径兜底。 */
export async function nativeSelfTest(): Promise<SelfTestResult | null> {
  const api = window.lumenDesktop;
  if (!api?.nativeP2pStunTest) return null;
  let stunServer: string | undefined;
  try {
    stunServer = parseServers(loadNativeConfig().stunText, 'STUN')[0];
  } catch {
    stunServer = undefined;
  }
  const [latencyMs, native] = await Promise.all([
    measureLatency(),
    api.nativeP2pStunTest(stunServer).catch(error => {
      diagnostic('network.stun-error', { source: 'native', error: failureKind(error) });
      return null;
    }),
  ]);
  if (!native) return null;
  const mappings: any[] = Array.isArray(native.mappings) ? native.mappings : [];
  const srflx = mappings
    .filter((m) => m?.mapped_ip && m?.mapped_port)
    .map((m) => ({ address: String(m.mapped_ip), port: Number(m.mapped_port) }));
  if (native.status !== 'PASS' || !srflx.length) {
    diagnostic('network.stun-error', { source: 'native', error: 'no-mapping' });
    return null;
  }
  return selfTestResult({
    latencyMs,
    srflx,
    hostCount: 0,
    relayCount: 0,
    source: 'native',
    elapsedMs: typeof native.elapsed_ms === 'number' ? native.elapsed_ms : undefined,
  });
}
