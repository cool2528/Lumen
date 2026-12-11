/** NativeP2P 打洞/中继配置（配对面板与自检共用同一份，持久化在本机）。 */

export type NativeConfig = {
  preset: string;
  stunText: string;
  turnText: string;
  turnUser: string;
  turnPass: string;
  relayOnly: boolean;
  mode: 'lite' | 'full';
  linearBudget: string;
  randomBudget: string;
  bind: string;
  pairingTimeout: string;
  gatherTimeout: string;
  timeout: string;
  rounds: string;
};

export const DEFAULT_NATIVE_CONFIG: NativeConfig = {
  preset: 'custom',
  stunText: 'stun.cloudflare.com:3478',
  turnText: '',
  turnUser: '',
  turnPass: '',
  relayOnly: false,
  mode: 'lite',
  linearBudget: '',
  randomBudget: '',
  bind: '',
  pairingTimeout: '600',
  gatherTimeout: '30',
  timeout: '60',
  rounds: '5',
};

const KEY = 'lumen.native-config';

export function loadNativeConfig(): NativeConfig {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return { ...DEFAULT_NATIVE_CONFIG };
    return { ...DEFAULT_NATIVE_CONFIG, ...JSON.parse(raw) };
  } catch {
    return { ...DEFAULT_NATIVE_CONFIG };
  }
}

export function saveNativeConfig(config: NativeConfig): void {
  try {
    // TURN 密码不落盘：只在本机进程内存与本次子进程环境变量中传递
    localStorage.setItem(KEY, JSON.stringify({ ...config, turnPass: '' }));
  } catch {
    /* ignore */
  }
}

/** 每行一个 host:port，校验端口范围后返回数组。 */
export function parseServers(text: string, label: string): string[] {
  const lines = text.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  lines.forEach((line, i) => {
    const m = line.match(/^(.+):(\d{1,5})$/);
    const port = m ? Number(m[2]) : NaN;
    if (!m || /\s/.test(m[1]) || !(port >= 1 && port <= 65535)) {
      throw new Error(`${label}第 ${i + 1} 行格式不正确（应为 host:port）`);
    }
  });
  return lines;
}

function numOr(text: string, fallback: number): number {
  const n = Number.parseInt(text.trim(), 10);
  return Number.isFinite(n) ? n : fallback;
}

function numOrNull(text: string): number | null {
  if (!text.trim()) return null;
  const n = Number.parseInt(text.trim(), 10);
  return Number.isFinite(n) ? n : null;
}

/** 转成 Tauri 命令的 config 参数（useNativeConfig loadNativeConfig 时已校验的字段在此做数值兜底）。 */
export function toManualPayload(config: NativeConfig) {
  const preset = config.preset === 'custom' ? '' : config.preset;
  const usePreset = preset === 'manual-noserver';
  return {
    preset,
    stunServers: usePreset ? [] : parseServers(config.stunText, 'STUN'),
    turnServers: usePreset ? [] : parseServers(config.turnText, 'TURN'),
    turnUsername: usePreset ? '' : config.turnUser.trim(),
    turnPassword: usePreset ? '' : config.turnPass,
    relayOnly: usePreset ? false : config.relayOnly,
    mode: config.mode,
    linearBudget: numOrNull(config.linearBudget),
    randomBudget: numOrNull(config.randomBudget),
    bind: config.bind.trim(),
    pairingTimeout: numOr(config.pairingTimeout, 600),
    gatherTimeout: numOr(config.gatherTimeout, 30),
    timeout: numOr(config.timeout, 60),
    rounds: numOr(config.rounds, 5),
  };
}
