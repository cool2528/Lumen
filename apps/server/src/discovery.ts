/**
 * 局域网服务发现（mDNS / Bonjour）
 *
 * 目的：桌面端（Electron）与原生客户端可以自动发现同一网段内运行的
 *       SendShuttle 实例，无需手工输入 http://192.168.x.x:port。
 *
 * bonjour-service 是可选依赖：加载失败时静默降级，不阻塞启动。
 */
import os from 'node:os';

const SERVICE_TYPE = 'lumen';

export type Advertiser = {
  stop: () => void;
  serviceName: string;
};

/** 列出本机所有内网 IPv4 地址 */
export function lanAddresses(): string[] {
  const out: string[] = [];
  const ifaces = os.networkInterfaces();
  for (const [name, list] of Object.entries(ifaces)) {
    for (const info of list || []) {
      if (info.family === 'IPv4' && !info.internal) {
        out.push(info.address);
      }
      void name;
    }
  }
  return [...new Set(out)];
}

export async function advertise(port: number, label: string): Promise<Advertiser | null> {
  try {
    const mod: any = await import('bonjour-service').catch(() => null);
    if (!mod) return null;
    const BonjourCtor = mod.Bonjour ?? mod.default?.Bonjour ?? mod.default;
    if (typeof BonjourCtor !== 'function') return null;

    const bonjour = new BonjourCtor();
    const serviceName = `SendShuttle-${label.slice(0, 16)}`;
    const service = bonjour.publish({
      name: serviceName,
      type: SERVICE_TYPE,
      protocol: 'tcp',
      port,
      txt: { ver: '1', app: 'lumen' },
    });

    return {
      serviceName,
      stop: () => {
        try {
          service.stop?.(() => {});
          bonjour.destroy?.();
        } catch {
          /* ignore */
        }
      },
    };
  } catch {
    return null;
  }
}
