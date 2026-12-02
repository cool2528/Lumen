/** A binary WebSocket message carries a peer ID and one file chunk or control message. */
export const LIVE_CHUNK_SIZE = 256 * 1024;
const MAX_CONTROL_SIZE = 4096;
const MAX_PEER_ID_SIZE = 64;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

export function isLivePeerId(id: unknown): id is string {
  return typeof id === 'string' && id.length <= MAX_PEER_ID_SIZE && /^[a-z0-9-]{8,}$/.test(id);
}

export function encodeLiveFrame(peerId: string, data: string | Uint8Array): ArrayBuffer {
  const control = typeof data === 'string';
  const body = control ? encoder.encode(data) : data;
  if (!isLivePeerId(peerId) || !body.length || body.length > (control ? MAX_CONTROL_SIZE : LIVE_CHUNK_SIZE)) {
    throw new Error('无效的文件转发数据');
  }
  const id = encoder.encode(peerId);
  const frame = new Uint8Array(2 + id.length + body.length);
  frame[0] = control ? 0 : 1;
  frame[1] = id.length;
  frame.set(id, 2);
  frame.set(body, 2 + id.length);
  return frame.buffer;
}

export function decodeLiveFrame(raw: ArrayBuffer): { peerId: string; data: string | Uint8Array<ArrayBuffer> } | null {
  const frame = new Uint8Array(raw);
  if (frame.length < 3 || frame[0] > 1 || frame[1] > MAX_PEER_ID_SIZE) return null;
  const dataOffset = 2 + frame[1];
  const length = frame.length - dataOffset;
  const control = frame[0] === 0;
  if (length < 1 || length > (control ? MAX_CONTROL_SIZE : LIVE_CHUNK_SIZE)) return null;
  const peerId = decoder.decode(frame.subarray(2, dataOffset));
  if (!isLivePeerId(peerId)) return null;
  const body = frame.subarray(dataOffset);
  return { peerId, data: control ? decoder.decode(body) : body };
}
