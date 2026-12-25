import type { TurnResult } from '@sendshuttle/shared';

export interface TurnEnv {
  RSTREAM_PROJECT_ID?: string;
  RSTREAM_API_TOKEN?: string;
  TURN_MONTHLY_BYTES?: string;
}

// 凭据由运营方选择的服务签发。以后接入其他服务时复用房间鉴权和额度控制。
type Provider = {
  name: 'rstream';
  budget: number;
  issue: () => Promise<TurnResult>;
};

export function turnProvider(env: TurnEnv): Provider | null {
  const project = env.RSTREAM_PROJECT_ID?.trim();
  const token = env.RSTREAM_API_TOKEN?.trim();
  const budget = Number(env.TURN_MONTHLY_BYTES ?? 5_000_000_000);
  if (!project || !/^[\w-]+$/.test(project) || !token || !Number.isSafeInteger(budget) || budget <= 0) return null;
  return { name: 'rstream', budget, issue: () => issueRstream(project, token) };
}

async function issueRstream(project: string, token: string): Promise<TurnResult> {
  try {
    const url = `https://rstream.io/api/projects/tunnels/${project}/turn-server/credentials`;
    const res = await fetch(url, {
      method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(8000),
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ttlSeconds: 600 }),
    });
    if (res.status === 429) return { error: 'rate' };
    if ([401, 403, 404, 409].includes(res.status)) return { error: 'config' };
    if (!res.ok) return { error: 'unavailable' };
    const { urls, username, credential, ttl } = await res.json<{
      urls: unknown; username: unknown; credential: unknown; ttl: number;
    }>();
    // 只允许 WebRTC 支持的 TURN 地址，不下发 STUN、额外字段或上游错误正文。
    const relays = Array.isArray(urls) ? urls.filter((u): u is string =>
      typeof u === 'string' && u.length <= 300 &&
      /^turns?:(?:\[[a-f\d:.]+\]|[a-z\d.-]+)(?::\d{1,5})?(?:\?transport=(?:udp|tcp))?$/i.test(u) &&
      !/^turns:.*transport=udp$/i.test(u)) : [];
    if (!relays.length || typeof username !== 'string' || !username || typeof credential !== 'string' ||
        !credential || !Number.isFinite(ttl) || ttl < 30) return { error: 'unavailable' };
    return { server: { urls: relays, username, credential }, ttl };
  } catch {
    return { error: 'unavailable' };
  }
}

type Budget = { month: string; reserved: number; minute: number; clients: string[] };
type Reservation = { client: string; bytes: number; recipients: number };

/** 在所有房间共享的一个 DO 中原子预留。文件不经 Worker，实际用量以服务商为准。 */
export async function issueManagedTurn(
  storage: DurableObjectStorage, provider: Provider, request: Reservation, now = Date.now(),
): Promise<TurnResult> {
  const { client, bytes, recipients } = request;
  if (!Number.isSafeInteger(bytes) || bytes < 0 || !Number.isSafeInteger(recipients) || recipients < 1) {
    return { error: 'offline' };
  }
  const month = new Date(now).toISOString().slice(0, 7);
  const minute = Math.floor(now / 60_000);
  // 估算每个接收方的转入和转出，极小文件也占用最低预算。
  const cost = Math.max(bytes, 1024 * 1024) * recipients * 2;
  const error = await storage.transaction(async txn => {
    const previous = await txn.get<Budget>('turn-budget');
    const reserved = previous?.month === month ? previous.reserved : 0;
    const clients = previous?.minute === minute ? previous.clients : [];
    if (clients.length >= 30 || clients.filter(id => id === client).length >= 6) return 'rate' as const;
    if (reserved + cost > provider.budget) return 'quota' as const;
    await txn.put<Budget>('turn-budget', { month, minute, reserved: reserved + cost, clients: [...clients, client] });
  });
  if (error) return { error };
  const result = await provider.issue();
  if ('error' in result) {
    // 未签发成功时退回流量预算，但保留频率限制。
    await storage.transaction(async txn => {
      const current = await txn.get<Budget>('turn-budget');
      if (current?.month === month) await txn.put('turn-budget', { ...current, reserved: current.reserved - cost });
    });
  }
  return result;
}
