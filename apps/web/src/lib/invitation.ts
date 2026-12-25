import { normalizeRoom } from '@sendshuttle/shared';

export type RoomTarget = { room: string; origin?: string };

function roomCode(raw: string) {
  const text = raw.trim();
  if (!/^[A-Za-z0-9 _-]+$/.test(text) || text.replace(/[ _-]/g, '').length > 24) return '';
  return normalizeRoom(text);
}

/** 不让损坏的链接、重复参数或过长的编号静默变成另一个房间。 */
export function parseRoomTarget(input: string): RoomTarget | null {
  const value = input.trim();
  const code = roomCode(value);
  if (code) return { room: code };
  if (!/^https?:\/\/[^/?#\\\s@]+\/?\?room=[^&#\s]+$/i.test(value)) return null;
  try {
    const url = new URL(value);
    const room = roomCode(url.searchParams.get('room') || '');
    if (!room || url.username || url.password || url.pathname !== '/') return null;
    return { room, origin: url.origin };
  } catch {
    return null;
  }
}

export function invitationUrl(origin: string, room: string) {
  return origin + '/?room=' + encodeURIComponent(room);
}

// 本机回环地址只指向收件人自己，不能用来邀请另一台设备。
export function isLoopback(host: string) {
  return /^(localhost\.?|.*\.localhost\.?|127\..*|\[::1\]|0\.0\.0\.0|\[::\])$/i.test(host);
}

export function suggestedName(platform: string, suffix: string) {
  const devices: Record<string, string> = {
    windows: 'Windows 电脑', macos: 'Mac', linux: 'Linux 电脑', android: '安卓设备',
    ios: '苹果移动设备', web: '浏览器',
  };
  return (devices[platform] || devices.web) + ' · ' + suffix;
}
