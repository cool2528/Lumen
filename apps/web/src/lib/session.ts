/** 本地会话：昵称、历史房间、设备指纹（peerId 持久化让重连后仍是同一个人） */
import { randomId } from '@sendshuttle/shared';
import { roomScope } from './env';

const K = {
  peerId: 'lumen.peerId',
  name: 'lumen.name',
  rooms: 'lumen.rooms',
  lastRoom: 'lumen.lastRoom',
  sound: 'lumen.sound',
};

function read(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function write(key: string, val: string): void {
  try {
    localStorage.setItem(key, val);
  } catch {
    /* 隐私模式下静默失败 */
  }
}

function scoped(key: string, scope = roomScope()) {
  return scope ? `${key}@${scope}` : key;
}

export function getPeerId(): string {
  const key = scoped(K.peerId);
  let id = read(key);
  if (!id || id.length < 8) {
    id = randomId(14);
    write(key, id);
  }
  return id;
}

export function getName(): string {
  return read(K.name) || '';
}

export function setName(name: string): void {
  write(K.name, name.slice(0, 32));
}

export function getRooms(scope?: string): { room: string; ts: number; name: string }[] {
  try {
    const raw = read(scoped(K.rooms, scope));
    if (!raw) return [];
    const arr = JSON.parse(raw);
    return Array.isArray(arr) ? arr.slice(0, 8) : [];
  } catch {
    return [];
  }
}

export function pushRoom(room: string, name: string): void {
  const list = getRooms().filter((r) => r.room !== room);
  list.unshift({ room, name, ts: Date.now() });
  write(scoped(K.rooms), JSON.stringify(list.slice(0, 8)));
  write(scoped(K.lastRoom), room);
}

export function getLastRoom(): string {
  return read(scoped(K.lastRoom)) || '';
}

/* ───────── 按房间草稿（切换房间/断线重连不丢失未发送的输入） ───────── */

export function getDraft(room: string): string {
  return room ? read(scoped(`lumen.draft.${room}`)) || '' : '';
}

export function setDraft(room: string, text: string): void {
  if (!room) return;
  const key = scoped(`lumen.draft.${room}`);
  if (text) write(key, text);
  else {
    try {
      localStorage.removeItem(key);
    } catch {
      /* ignore */
    }
  }
}

export function getSoundOn(): boolean {
  return read(K.sound) !== '0';
}

export function setSoundOn(on: boolean): void {
  write(K.sound, on ? '1' : '0');
}

/* ───────── 提示音（无资源依赖，用 WebAudio 合成） ───────── */

let audioCtx: AudioContext | null = null;

export function beep(kind: 'in' | 'out' = 'in'): void {
  if (!getSoundOn()) return;
  try {
    const Ctor = window.AudioContext || (window as any).webkitAudioContext;
    if (!Ctor) return;
    audioCtx ||= new Ctor();
    if (audioCtx.state === 'suspended') audioCtx.resume().catch(() => {});

    const now = audioCtx.currentTime;
    const osc = audioCtx.createOscillator();
    const gain = audioCtx.createGain();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(kind === 'in' ? 880 : 660, now);
    osc.frequency.exponentialRampToValueAtTime(kind === 'in' ? 1180 : 520, now + 0.08);
    gain.gain.setValueAtTime(0.0001, now);
    gain.gain.exponentialRampToValueAtTime(0.06, now + 0.012);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.18);
    osc.connect(gain).connect(audioCtx.destination);
    osc.start(now);
    osc.stop(now + 0.2);
  } catch {
    /* 静默 */
  }
}

/** 请求通知权限（移动端后台提醒用，可选） */
export async function ensureNotifyPermission(): Promise<boolean> {
  if (!('Notification' in window)) return false;
  if (Notification.permission === 'granted') return true;
  if (Notification.permission === 'denied') return false;
  try {
    const res = await Notification.requestPermission();
    return res === 'granted';
  } catch {
    return false;
  }
}

export function notify(title: string, body: string): void {
  try {
    // Tauri 壳走系统通知插件（WKWebView 无 Notification API）；Electron/网页走原生 API
    const desktopNotify = window.lumenDesktop?.notify;
    if (desktopNotify) {
      if (!document.hidden && document.hasFocus()) return;
      void desktopNotify(title, body);
      return;
    }
    if (!('Notification' in window) || Notification.permission !== 'granted') return;
    // 隐藏到托盘或窗口失焦时提醒；桌面端点击通知聚焦主窗口
    if (!document.hidden && document.hasFocus()) return;
    const notification = new Notification(title, { body, icon: '/icon.svg', tag: 'lumen' });
    notification.onclick = () => {
      try {
        window.lumenDesktop?.focusWindow?.();
      } catch {
        /* ignore */
      }
    };
  } catch {
    /* ignore */
  }
}
