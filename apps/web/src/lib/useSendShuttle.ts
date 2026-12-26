/**
 * useSendShuttle — 连接、消息、传输的核心状态机
 *
 * 传输策略（按优先级）：
 *   1. 所有文件默认直传，用户可明确选择将小图作为聊天消息发送
 *   2. 房间里有在线对端   → 按成员协商 NativeP2P QUIC 或 WebRTC DataChannel
 *   3. 直连失败后手动选 TURN、实时转发或小文件暂存
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  INLINE_LIMIT,
  BROWSER_RECEIVE_LIMIT,
  MAX_TEXT,
  P2P_TIMEOUT,
  colorFromId,
  decodeLiveFrame,
  isImageMime,
  randomId,
  type ChatRecord,
  type ClientMsg,
  type Peer,
  type TurnResult,
} from '@sendshuttle/shared';
import { detectPlatform, endRoomVisit, fileUrl, IS_DESKTOP_APP, visitingRoom, wsUrl } from './env';
import { RoomConnection } from './roomConnection';
import { diagnostic, failureKind } from './diagnostics';
import { RtcManager, rtcSupported, type IncomingMeta, type IncomingWriter, type LinkDetailInfo, type RtcHooks, type SignalData, type StreamMode } from './rtc';
import { NativeTransport, desktopEngineEnabled, type PairRequest } from './nativeTransport';
import { isMesh, type MeshEngine } from './mesh';
import { releaseSource, smallWebFile, type SendFile } from './fileSource';
import { Delivery, describeRoutes, sampleRate, type Rate, type Recipient, type Route, type TransferPhase } from './delivery';
import { NetworkMetrics } from './networkMetrics';
import { nativeTurnServer } from './turn';
import { downloadFile, uploadFile } from './relay';
import { saveBlobInFolder, type SaveOption } from './saveFiles';
import { beep, getPeerId, notify, pushRoom } from './session';

type RoomSignal = SignalData | { kind: 'file-cancel'; fileId: string };
type IncomingCard = {
  peer: string;
  meta: IncomingMeta;
  route?: Route;
  announced?: boolean;
  terminal?: 'cancelled' | 'done';
};

export type TransferState = {
  id: string;
  name: string;
  size: number;
  mime: string;
  dir: 'in' | 'out';
  peer?: string;
  progress: number;
  phase?: TransferPhase;
  waiting?: 'queued' | 'preparing' | 'paused';
  status: 'pending' | 'active' | 'done' | 'failed';
  mode: NonNullable<ChatRecord['file']>['mode'];
  blobUrl?: string;
  diskToken?: string;
  retryable?: boolean;
  paused?: boolean;
  directOnly?: boolean;
  retryingDirect?: boolean;
  connectingVia?: 'quic' | MeshEngine;
  managedTurn?: boolean;
  requestingTurn?: boolean;
  error?: string;
  /** 平滑后的传输速度（bytes/s），由 patchTransfer 按进度采样计算 */
  speedBps?: number;
  rate?: Rate;
  route?: Route;
  recipients?: Recipient[];
  skipped?: Delivery['skipped'];
  /** 用户主动取消（用于抑制待发送卡片与区分失败原因） */
  cancelled?: boolean;
  ts: number;
};

export type { LinkDetailInfo };
export type LinkState = 'connecting' | 'open' | 'closed';
export type DownloadState = {
  status: 'starting' | 'active' | 'done' | 'failed';
  progress: number;
  error?: string;
  savingLocal?: boolean;
  /** 桌面端实际保存路径（用于「打开文件/文件夹」）；浏览器下载无路径 */
  path?: string;
};

const P2P_WAIT = P2P_TIMEOUT;
// 已经在入房时启动了 WebRTC。双方有共同的备用通道时，提早尝试它，
// 原来的 RTC 仍在后台连接，无需先耗尽整段 ICE 超时。
const MESH_AFTER_MS = 4000;
const ROOM_MESSAGE_LIMIT = 400;
const FILE_ID = /^[a-z0-9-]{6,64}$/;
export const MAX_STORAGE_RELAY = 25 * 1024 * 1024;
const turnErrors = {
  offline: '接收方已离线，请在双方在线时重试',
  rate: '申请免费中继过于频繁，请稍后重试',
  quota: '本月免费中继剩余额度不足，请选择其他方式',
  config: '免费中继授权不可用，请联系房间服务管理员',
  unavailable: '免费中继暂不可用，请稍后重试或选择其他方式',
};

export function useSendShuttle() {
  const [status, setStatus] = useState<'idle' | 'connecting' | 'online' | 'blocked'>('idle');
  const [room, setRoom] = useState('');
  const [me, setMe] = useState<Peer | null>(null);
  const [peers, setPeers] = useState<Peer[]>([]);
  const [messages, setMessages] = useState<ChatRecord[]>([]);
  const [typingPeers, setTypingPeers] = useState<string[]>([]);
  const [transfers, setTransfers] = useState<Record<string, TransferState>>({});
  const [downloads, setDownloads] = useState<Record<string, DownloadState>>({});
  const [links, setLinks] = useState<Record<string, LinkState>>({});
  const [turnSessions, setTurnSessions] = useState<Record<string, string>>({});
  const [linkDetails, setLinkDetails] = useState<Record<string, LinkDetailInfo>>({});
  const [error, setError] = useState<string | null>(null);
  const [reconnectIn, setReconnectIn] = useState(0);
  const [liveEnabled, setLiveEnabled] = useState(false);
  const [managedTurn, setManagedTurn] = useState(false);
  const [tailnet, setTailnet] = useState(false);
  const [locked, setLocked] = useState(false);
  const [nativeSignal, setNativeSignal] = useState<{ from: string; kind: 'native-offer' | 'native-answer'; code: string; ts: number } | null>(null);
  const [pairs, setPairs] = useState<PairRequest[]>([]);
  const [nativeEnabled, setNativeEnabled] = useState(false);

  const connectionRef = useRef<RoomConnection | null>(null);
  const nativeRef = useRef<NativeTransport | null>(null);
  const rtcRef = useRef<RtcManager | null>(null);
  const meRef = useRef<Peer | null>(null);
  const peersRef = useRef<Peer[]>([]);
  const liveEnabledRef = useRef(false);
  const tailnetRef = useRef(false);
  const metrics = useRef(new NetworkMetrics());
  const msgIdsRef = useRef<Set<string>>(new Set());
  const typingTimers = useRef<Map<string, number>>(new Map());
  const lastTypingSent = useRef(0);
  /** 发送中的原始 File，用于失败后重试。 */
  const cancelledIds = useRef<Set<string>>(new Set());
  const pendingFiles = useRef(new Map<string, SendFile>());
  const deliveries = useRef(new Map<string, Delivery>());
  const incomingMeta = useRef(new Map<string, IncomingCard>());
  const earlyCancels = useRef(new Set<string>());
  const activeUploads = useRef<Map<string, AbortController>>(new Map());
  const turnRequests = useRef(new Map<string, { requestId: string; finish: (result: TurnResult) => void }>());
  const generation = useRef(0);
  const blobUrls = useRef<Set<string>>(new Set());
  const diskTokens = useRef<Set<string>>(new Set());
  const saving = useRef(new Set<string>());
  const diskTokenById = useRef<Map<string, string>>(new Map());

  const releaseFile = useCallback((id: string) => {
    const file = pendingFiles.current.get(id);
    if (file) releaseSource(file);
    pendingFiles.current.delete(id);
    deliveries.current.delete(id);
  }, []);

  useEffect(() => {
    if (!IS_DESKTOP_APP || !window.lumenDesktop?.onDownloadProgress) return;
    return window.lumenDesktop.onDownloadProgress(({ id, received, total }) => {
      setDownloads((prev) => saving.current.has(id) && prev[id] ? {
        ...prev, [id]: { ...prev[id], status: 'active', progress: total ? Math.min(received / total, 1) : 0 },
      } : prev);
    });
  }, []);

  /* ───────────── 工具 ───────────── */

  const patchTransfer = useCallback((id: string, patch: Partial<TransferState>, from?: string) => {
    setTransfers((prev) => {
      const cur = prev[id];
      if (!cur || cur.cancelled || cur.status === 'done' || (from && cur.peer !== from)) return prev;
      const status = patch.status ?? cur.status;
      const paused = status === 'active' && (patch.paused ?? cur.paused);
      const phase = status !== 'active' ? undefined
        : 'phase' in patch || patch.progress != null ? patch.phase : cur.phase;
      let rate = cur.rate;
      if (status !== 'active' || paused || phase || patch.paused != null) rate = undefined;
      else if (patch.progress != null && cur.size > 0) {
        const count = (patch.recipients ?? cur.recipients)?.length || 1;
        rate = sampleRate(rate, patch.progress * cur.size * count, performance.now());
      }
      return { ...prev, [id]: { ...cur, ...patch, paused, phase, rate, speedBps: rate?.speedBps } };
    });
  }, []);

  const addTransfer = useCallback((t: TransferState) => {
    setTransfers((prev) => ({ ...prev, [t.id]: t }));
  }, []);

  const sendRaw = useCallback((msg: ClientMsg): boolean => {
    const ws = connectionRef.current?.socket;
    if (!ws || ws.readyState !== 1) return false;
    try {
      ws.send(JSON.stringify(msg));
      return true;
    } catch {
      return false;
    }
  }, []);

  const pushMessage = useCallback((record: ChatRecord) => {
    if (!record?.id) return;
    if (msgIdsRef.current.has(record.id)) return;
    msgIdsRef.current.add(record.id);
    setMessages((prev) => {
      const next = [...prev, record];
      return next.length > ROOM_MESSAGE_LIMIT ? next.slice(-ROOM_MESSAGE_LIMIT) : next;
    });
  }, []);

  /* ───────────── 接收文件（P2P 侧） ───────────── */

  // 聊天卡片和文件首包可能乱序。离房前保留归属，避免重复首包覆盖已收文件。
  const trackIncoming = useCallback((peer: string, meta: IncomingMeta) => {
    const existing = incomingMeta.current.get(meta.id);
    if (existing) return existing.peer === peer ? existing : undefined;
    if (deliveries.current.has(meta.id)) return;
    const card: IncomingCard = { peer, meta };
    if (earlyCancels.current.delete(`${peer}/${meta.id}`)) card.terminal = 'cancelled';
    incomingMeta.current.set(meta.id, card);
    return card;
  }, []);

  const markSenderCancelled = useCallback((from: string, id: string) => {
    const card = incomingMeta.current.get(id);
    if (!card) {
      // 重连可能错过实时卡片。提前到达的取消不能替其他发送者占用文件编号。
      const pending = earlyCancels.current;
      pending.add(`${from}/${id}`);
      if (pending.size > ROOM_MESSAGE_LIMIT) pending.delete(pending.values().next().value!);
      return true;
    }
    if (card.peer !== from || card.terminal) return false;
    // 本机拒收只针对本次尝试。双方同时取消时记住发送方的终态，patchTransfer 会保留本机提示。
    card.terminal = 'cancelled';
    cancelledIds.current.delete(id);
    patchTransfer(id, { status: 'failed', error: '对方已取消发送', cancelled: true, waiting: undefined }, from);
    return true;
  }, [patchTransfer]);

  const handleIncomingStart = useCallback(async (from: string, meta: IncomingMeta, flow: boolean, mode: StreamMode, integrity: boolean): Promise<IncomingWriter> => {
    if (!FILE_ID.test(meta.id) || !Number.isSafeInteger(meta.size) || meta.size < 0) {
      throw new Error('无效的接收文件信息');
    }
    const card = trackIncoming(from, meta);
    if (!card) throw new Error('文件编号冲突，请重新发送');
    if (card.terminal === 'done') throw new Error('对方已收到该文件');
    if (card.terminal === 'cancelled') throw new Error('对方已取消发送');
    // 本机拒绝只针对这一次尝试。交给 onIncomingError 清除标记，允许对方重试。
    if (cancelledIds.current.has(meta.id)) throw new Error('对方已取消接收');
    card.route = mode === 'p2p' ? 'webview' : mode;
    addTransfer({
      id: meta.id,
      name: meta.name,
      size: meta.size,
      mime: meta.mime,
      dir: 'in',
      peer: from,
      route: card.route,
      progress: 0,
      status: 'active',
      mode,
      ts: Date.now(),
    });
    if (!flow && meta.size > MAX_STORAGE_RELAY) {
      throw new Error('发送方客户端版本过旧，请双方更新后再传输大文件');
    }
    if (IS_DESKTOP_APP && window.lumenDesktop?.receiveStart) {
      const desktop = window.lumenDesktop;
      const scope = JSON.stringify([generation.current, from, mode, meta.id]);
      const previous = diskTokenById.current.get(scope);
      if (previous) {
        // 释放旧文件句柄但保留 .part，便于同一文件重试时从断点续传
        await desktop.receiveDiscard(previous, true).catch(() => {});
        diskTokens.current.delete(previous);
        diskTokenById.current.delete(scope);
      }
      const started = await desktop.receiveStart({ id: scope, size: meta.size, integrity });
      const token = typeof started === 'string' ? started : started.token;
      const verifies = typeof started !== 'string' && !!started.integrity;
      const resumeOffset = typeof started === 'string' ? 0 : Math.max(0, Number(started.offset) || 0);
      if (resumeOffset > 0 && !verifies) {
        await desktop.receiveDiscard(token);
        throw new Error('旧版客户端的断点无法校验，请重新发送');
      }
      diskTokens.current.add(token);
      diskTokenById.current.set(scope, token);
      if (resumeOffset > 0 && meta.size > 0) {
        patchTransfer(meta.id, { progress: Math.min(resumeOffset / meta.size, 0.99), status: 'active' });
      }
      return {
        resumeOffset, verifies,
        prefixSha256: typeof started !== 'string' ? started.prefixSha256 : undefined,
        restart: () => desktop.receiveRestart(token),
        write: (data) => desktop.receiveWrite(token, data),
        finish: async (expected) => {
          await desktop.receiveFinish(token, verifies ? expected : undefined);
          diskTokenById.current.delete(scope);
          return { onDisk: true, diskToken: token };
        },
        abort: async (discard) => {
          const keepPart = integrity && !discard && !cancelledIds.current.has(meta.id);
          await desktop.receiveDiscard(token, keepPart);
          diskTokens.current.delete(token);
          if (diskTokenById.current.get(scope) === token) diskTokenById.current.delete(scope);
        },
      };
    }
    if (meta.size > BROWSER_RECEIVE_LIMIT) {
      throw new Error('浏览器接收文件上限为 200 MiB，请使用新版桌面端接收更大的文件');
    }
    const chunks: BlobPart[] = [];
    return {
      write: async (data) => { chunks.push(data); },
      finish: async () => ({ blob: new Blob(chunks, { type: meta.mime }), onDisk: false }),
      abort: async () => { chunks.length = 0; },
    };
  }, [addTransfer, patchTransfer, trackIncoming]);

  const handleIncomingProgress = useCallback(
    (from: string, id: string, received: number, total: number) => {
      patchTransfer(id, { progress: total > 0 ? received / total : 0, status: 'active' }, from);
    },
    [patchTransfer],
  );

  const handleIncomingDone = useCallback(
    (from: string, meta: IncomingMeta, result: { blob?: Blob; onDisk: boolean; diskToken?: string }) => {
      const info = incomingMeta.current.get(meta.id);
      if (info?.peer !== from || info.terminal || cancelledIds.current.delete(meta.id)) {
        if (result.diskToken) {
          diskTokens.current.delete(result.diskToken);
          void window.lumenDesktop?.receiveDiscard(result.diskToken).catch(() => {});
        }
        return;
      }
      info.terminal = 'done';
      const url = result.blob ? URL.createObjectURL(result.blob) : undefined;
      if (url) blobUrls.current.add(url);
      if (result.diskToken) diskTokens.current.add(result.diskToken);
      patchTransfer(meta.id, { progress: 1, status: 'done', blobUrl: url, diskToken: result.diskToken }, from);
      beep('in');
      const name = info.meta.name;
      if (result.diskToken) {
        const token = result.diskToken;
        void window.lumenDesktop?.receiveReady?.(token, name).catch(() => {
          if (diskTokens.current.has(token)) setError('无法记录待保存文件，请在退出前保存到本机。');
        });
      }
      notify(`收到文件：${name}`, '接收完成 · 点击查看');
    },
    [patchTransfer],
  );

  const handleIncomingError = useCallback(
    (from: string, id: string, reason: string, senderCancelled = false) => {
      if (senderCancelled) {
        markSenderCancelled(from, id);
        return;
      }
      const card = incomingMeta.current.get(id);
      if (card?.peer !== from || card.terminal) return;
      if (cancelledIds.current.delete(id)) {
        patchTransfer(id, { status: 'failed', error: '已取消', retryable: false, cancelled: true }, from);
      } else {
        patchTransfer(id, { status: 'failed', error: reason }, from);
      }
    },
    [markSenderCancelled, patchTransfer],
  );

  const cancelTransfer = useCallback((fileId: string) => {
    cancelledIds.current.add(fileId);
    // 有序文件通道可能积压大量分片。向尚未收完的收件人另发定向通知，
    // 同时保留原通道的 abort，兼容旧版和房间断线。QUIC 自带独立取消机制。
    const delivery = deliveries.current.get(fileId);
    if (delivery?.announced) {
      const data: RoomSignal = { kind: 'file-cancel', fileId };
      for (const { id, delivered, route } of delivery.snapshot()) {
        if (delivered || route === 'quic') continue;
        const sent = sendRaw({ t: 'signal', to: id, data });
        diagnostic('transfer.cancel', { transfer: fileId, peer: id, direction: 'out', route, sent });
      }
    }
    turnRequests.current.get(fileId)?.finish({ error: 'unavailable' });
    activeUploads.current.get(fileId)?.abort();
    rtcRef.current?.cancelFile(fileId);
    rtcRef.current?.cancelIncoming(fileId);
    nativeRef.current?.cancel(fileId, true);
    releaseFile(fileId);
    patchTransfer(fileId, { status: 'failed', error: '已取消', retryable: false, cancelled: true });
  }, [patchTransfer, releaseFile, sendRaw]);

  const pauseTransfer = useCallback((id: string, paused: boolean) => {
    if (!deliveries.current.has(id)) return;
    rtcRef.current?.pauseFile(id, paused);
    nativeRef.current?.pause(id, paused);
    patchTransfer(id, { paused });
  }, [patchTransfer]);

  /* ───────────── WebSocket 生命周期 ───────────── */

  const connectPeer = useCallback((peerId: string) => {
    nativeRef.current?.announce(peerId);
    if (nativeRef.current?.rtc) nativeRef.current.connect(peerId);
    else rtcRef.current?.connectPeer(peerId);
  }, []);

  const disconnect = useCallback(() => {
    diagnostic('room.leave');
    generation.current++;
    for (const pending of turnRequests.current.values()) pending.finish({ error: 'unavailable' });
    for (const controller of activeUploads.current.values()) controller.abort();
    activeUploads.current.clear();
    sendRaw({ t: 'leave' });
    connectionRef.current?.stop();
    connectionRef.current = null;
    meRef.current = null;
    peersRef.current = [];
    setReconnectIn(0);
    setError(null);
    for (const timer of typingTimers.current.values()) window.clearTimeout(timer);
    typingTimers.current.clear();
    rtcRef.current?.destroyAll();
    rtcRef.current?.dispose();
    rtcRef.current = null;
    nativeRef.current?.dispose();
    nativeRef.current = null;
    setNativeEnabled(false);
    setPairs([]);
    cancelledIds.current.clear();
    for (const url of blobUrls.current) URL.revokeObjectURL(url);
    blobUrls.current.clear();
    for (const token of diskTokens.current) void window.lumenDesktop?.receiveDiscard(token).catch(() => {});
    diskTokens.current.clear();
    saving.current.clear();
    diskTokenById.current.clear();
    pendingFiles.current.forEach(releaseSource);
    pendingFiles.current.clear();
    incomingMeta.current.clear();
    earlyCancels.current.clear();
    deliveries.current.clear();
    setStatus('idle');
    setPeers([]);
    setLinks({});
    setLinkDetails({});
    setMessages([]);
    setTransfers({});
    setDownloads({});
    setMe(null);
    setRoom('');
    endRoomVisit();
  }, [sendRaw]);

  const updatePeers = useCallback((incoming: Peer[]) => {
    const live = new Set(incoming.filter(p => p.liveFiles).map(p => p.id));
    for (const old of peersRef.current) {
      if (!live.has(old.id)) {
        rtcRef.current?.closeLivePeer(old.id, '接收方已离开房间，请重试');
        nativeRef.current?.closeRoomPeer(old.id);
      }
      if (!incoming.some(p => p.id === old.id)) {
        rtcRef.current?.destroy(old.id);
        nativeRef.current?.destroy(old.id);
      }
    }
    peersRef.current = incoming;
    setPeers(incoming);
    for (const p of incoming) {
      if (!tailnetRef.current && p.id !== meRef.current?.id) connectPeer(p.id);
    }
  }, [connectPeer]);

  const openSocket = useCallback((peer: Peer, roomCode: string) => {
    let entered = false;
    const connection = new RoomConnection(wsUrl(roomCode), {
      join(retry) {
        const current = meRef.current || peer;
        diagnostic('socket.connect', { self: current.id, retry, supported: rtcSupported });
        const sent = sendRaw({ t: 'join', room: roomCode, peer: current });
        diagnostic('socket.open', { self: current.id, sent });
      },
      message(ws, msg) {
        if (msg instanceof ArrayBuffer) {
          if (!liveEnabledRef.current) return;
          const frame = decodeLiveFrame(msg);
          if (frame && peersRef.current.some(p => p.id === frame.peerId && p.liveFiles)) {
            if (typeof frame.data !== 'string' && nativeRef.current?.receiveTunnel(frame.peerId, frame.data)) return;
            rtcRef.current?.handleLiveFrame(frame.peerId, frame.data, ws);
          }
          return;
        }

        switch (msg.t) {
          case 'welcome': {
            if (!entered && !visitingRoom()) pushRoom(roomCode, peer.name);
            entered = true;
            diagnostic('room.welcome', { self: msg.you?.id ?? peer.id, peers: msg.peers?.length, liveFiles: msg.liveFiles === true,
              nativeFiles: msg.you?.nativeFiles === 1 });
            setStatus('online');
            setError(null);
            setLocked(Boolean(msg.locked));
            liveEnabledRef.current = msg.liveFiles === true;
            setLiveEnabled(liveEnabledRef.current);
            setManagedTurn(msg.managedTurn === 'rstream');
            tailnetRef.current = msg.tailnet === true;
            setTailnet(tailnetRef.current);
            if (msg.you?.id && msg.you.id !== meRef.current?.id) {
              meRef.current = msg.you;
              setMe(msg.you);
              rtcRef.current?.setMyId(msg.you.id);
              nativeRef.current?.setMyId(msg.you.id);
            }
            updatePeers(msg.peers || []);
            const history = msg.history || [];
            for (const record of history) msgIdsRef.current.add(record.id);
            setMessages((prev) => {
              const combined = new Map<string, ChatRecord>();
              for (const record of [...history, ...prev]) combined.set(record.id, record);
              return [...combined.values()].sort((a, b) => a.ts - b.ts || (a.seq || 0) - (b.seq || 0)).slice(-ROOM_MESSAGE_LIMIT);
            });
            setTransfers((prev) => {
              const next = { ...prev };
              for (const record of history) {
                const file = record.file;
                if (!file || (file.mode !== 'p2p' && file.mode !== 'live' && file.mode !== 'turn') || next[file.id]) continue;
                next[file.id] = {
                  id: file.id, name: file.name, size: file.size, mime: file.mime,
                  dir: record.from === meRef.current?.id ? 'out' : 'in',
                  progress: 0, status: 'failed', mode: file.mode, retryable: false,
                  error: file.mode === 'p2p'
                    ? '直连文件不保存在云端，请发送方重新发送'
                    : '流式传输文件需由发送方重新发送',
                  ts: record.ts,
                };
              }
              return next;
            });
            break;
          }

          case 'peers': {
            const incoming = msg.peers || [];
            diagnostic('room.peers', { peers: incoming.length });
            updatePeers(incoming);
            break;
          }

          case 'chat': {
            const record = msg.record;
            if (!record) break;
            const mine = record.from === meRef.current?.id;
            if (record.kind === 'file' && record.file) {
              if ((record.file.mode === 'p2p' || record.file.mode === 'live' || record.file.mode === 'turn') && !mine) {
                const card = trackIncoming(record.from, record.file);
                if (!card || card.announced) break;
                card.announced = true;
                card.meta = record.file;
                const incoming: TransferState = {
                  id: record.file.id,
                  name: record.file.name,
                  size: record.file.size,
                  mime: record.file.mime,
                  dir: 'in',
                  peer: record.from,
                  progress: 0,
                  status: card.terminal === 'cancelled' ? 'failed' : 'pending',
                  cancelled: card.terminal === 'cancelled',
                  error: card.terminal === 'cancelled' ? '对方已取消发送' : undefined,
                  mode: record.file.mode,
                  ts: record.ts,
                };
                setTransfers(prev => {
                  const existing = prev[incoming.id];
                  if (existing && existing.peer !== record.from) return prev;
                  return { ...prev, [incoming.id]: existing
                    ? { ...existing, name: incoming.name, mime: incoming.mime } : incoming };
                });
              } else if (record.file.mode === 'relay' && !mine) {
                const incoming: TransferState = {
                  id: record.file.id,
                  name: record.file.name,
                  size: record.file.size,
                  mime: record.file.mime,
                  dir: 'in',
                  peer: record.from,
                  progress: 1,
                  status: 'done',
                  mode: 'relay',
                  ts: record.ts,
                };
                setTransfers((prev) => prev[incoming.id] ? prev : { ...prev, [incoming.id]: incoming });
              }
            }

            pushMessage(record);
            if (!mine && record.kind !== 'system') {
              beep('in');
              notify('SendShuttle 新消息', record.kind === 'text' ? record.text : `[${record.kind}] ${record.file?.name || ''}`);
              // 收到消息即停止对方 typing 指示
              setTypingPeers((prev) => prev.filter((x) => x !== record.from));
            }
            break;
          }

          case 'signal': {
            const sig = msg.data as RoomSignal | undefined;
            if (!sig || msg.from === meRef.current?.id) break;
            const sender = peersRef.current.find(p => p.id === msg.from);
            if (!sender) break;
            if ((sig.kind === 'native-offer' || sig.kind === 'native-answer') && typeof sig.code === 'string') {
              setNativeSignal({ from: msg.from, kind: sig.kind, code: sig.code, ts: Date.now() });
              break;
            }
            const native = nativeRef.current;
            if (sig.kind === 'file-cancel') {
              const { fileId } = sig;
              if (typeof fileId !== 'string' || !FILE_ID.test(fileId)) break;
              if (native?.isReceivingQuic(msg.from, fileId) || !markSenderCancelled(msg.from, fileId)) break;
              rtcRef.current?.cancelIncoming(fileId, msg.from);
              native?.cancelIncoming(msg.from, fileId);
              diagnostic('transfer.cancel', { transfer: fileId, peer: msg.from, direction: 'in' });
              break;
            }
            if (tailnetRef.current) break;
            if (sig.kind === 'native-file') {
              if (sig.v === 2 || sender.nativeFiles === 1 || native?.advertisedQuic(msg.from)) native?.receive(msg.from, sig);
            } else if (sig.kind === 'turn' && native?.rtc && native.turnSignal(msg.from, sig)) {
              break;
            } else if (sig.kind === 'turn' || !native?.rtc) {
              void rtcRef.current?.handleSignal(msg.from, sig);
            } else if (sig.kind !== 'native-offer' && sig.kind !== 'native-answer') {
              native.rtcSignal(msg.from, sig);
            }
            break;
          }

          case 'typing': {
            setTypingPeers((prev) => {
              const set = new Set(prev);
              if (msg.on) set.add(msg.from);
              else set.delete(msg.from);
              return [...set];
            });
            const timers = typingTimers.current;
            const old = timers.get(msg.from);
            if (old) window.clearTimeout(old);
            if (msg.on) {
              timers.set(
                msg.from,
                window.setTimeout(() => {
                  setTypingPeers((prev) => prev.filter((x) => x !== msg.from));
                  timers.delete(msg.from);
                }, 5000),
              );
            }
            break;
          }

          case 'turn-result': {
            for (const pending of turnRequests.current.values()) {
              if (pending.requestId === msg.requestId) {
                pending.finish(msg.result);
                break;
              }
            }
            break;
          }

          case 'pong':
            break;

          case 'locked': {
            setLocked(Boolean(msg.locked));
            break;
          }

          case 'live-unavailable':
            diagnostic('transfer.unavailable', { mode: 'live', peer: msg.peerId, stage: 'forward', reason: 'peer-unavailable' });
            nativeRef.current?.closeRoomPeer(msg.peerId);
            rtcRef.current?.closeLivePeer(msg.peerId, '对方无法接收文件，请确认双方在线并使用新版');
            break;

          case 'error': {
            diagnostic('room.error');
            setError(msg.message || '服务端错误');
            break;
          }
        }
      },
      countdown: setReconnectIn,
      interrupted(code, stage) {
        nativeRef.current?.resetAnnouncements();
        setManagedTurn(false);
        for (const pending of turnRequests.current.values()) pending.finish({ error: 'unavailable' });
        rtcRef.current?.closeLivePeers();
        liveEnabledRef.current = false;
        setLiveEnabled(false);
        if (code === 4003) {
          if (entered) setStatus('blocked');
          else disconnect();
          setError('房间已锁定，请让房间内的成员解锁后再加入。');
          return;
        }
        setStatus('connecting');
        setError(navigator.onLine === false
          ? '网络已断开，恢复后会自动重连。'
          : stage === 'connect' ? '暂时连不上房间服务，正在自动重试。已选文件和聊天草稿会保留。'
          : stage === 'join' ? '房间服务还没确认加入，正在自动重试。'
          : '房间连接中断，正在自动重连。已选文件和聊天草稿会保留。');
      },
    });
    connectionRef.current = connection;
    connection.start();
  }, [addTransfer, disconnect, markSenderCancelled, pushMessage, sendRaw, trackIncoming, updatePeers]);

  const reconnectNow = useCallback(() => {
    if (!connectionRef.current?.reconnect()) return;
    setStatus('connecting');
    setError(null);
  }, []);

  const reconnectPeer = useCallback((peerId: string) => {
    if (nativeRef.current?.rtc) void nativeRef.current.waitRtc(peerId, 8000, true);
    else if (rtcSupported) void rtcRef.current?.retryOpen(peerId, 'manual');
  }, []);

  const connect = useCallback(
    (roomCode: string, nickname: string) => {
      generation.current++;
      msgIdsRef.current = new Set();
      const id = getPeerId();
      const peer: Peer = {
        id,
        name: (nickname || '我').slice(0, 32),
        color: colorFromId(id),
        platform: detectPlatform(),
        receiveLimit: IS_DESKTOP_APP && window.lumenDesktop?.receiveStart ? undefined : BROWSER_RECEIVE_LIMIT,
        liveFiles: true,
        joinedAt: Date.now(),
      };
      meRef.current = peer;
      peersRef.current = [];
      liveEnabledRef.current = false;
      setLiveEnabled(false);
      tailnetRef.current = false;
      setTailnet(false);
      metrics.current = new NetworkMetrics();

      setMe(peer);
      setRoom(roomCode);
      setStatus('connecting');
      setError(null);
      setMessages([]);
      setPeers([]);
      setTransfers({});
      setLinks({});
      setLinkDetails({});
      cancelledIds.current.clear();
      incomingMeta.current.clear();
      earlyCancels.current.clear();
      setTypingPeers([]);

      rtcRef.current?.destroyAll();
      rtcRef.current?.dispose();
      nativeRef.current?.dispose();
      nativeRef.current = null;
      setPairs([]);
      setNativeEnabled(false);
      const hooks: RtcHooks = {
        sendSignal: (to, data) => sendRaw({ t: 'signal', to, data }),
        onIncomingStart: handleIncomingStart,
        onIncomingProgress: handleIncomingProgress,
        onIncomingPause: (from, id, paused) => patchTransfer(id, { paused }, from),
        onIncomingDone: handleIncomingDone,
        onIncomingError: handleIncomingError,
        onTurnState: (session, peerId, open) => {
          setTurnSessions(prev => {
            const next = { ...prev };
            if (open) next[session] = peerId;
            else delete next[session];
            return next;
          });
        },
        onLinkState: (peerId, state) => {
          if (state !== 'open' && nativeRef.current?.paired(peerId)) return;
          if (state === 'closed' && !nativeRef.current?.rtc && rtcRef.current?.isOpen(peerId)) {
            // A lazy QUIC attempt ended while the WebView channel stayed open.
            setLinks(prev => ({ ...prev, [peerId]: 'open' }));
            setLinkDetails(prev => ({ ...prev, [peerId]: { engine: 'webrtc' } }));
            return;
          }
          setLinks((prev) => ({ ...prev, [peerId]: state }));
          if (state === 'closed') {
            setLinkDetails((prev) => {
              if (!prev[peerId]) return prev;
              const next = { ...prev };
              delete next[peerId];
              return next;
            });
          }
        },
        onLinkDetail: (peerId, detail) => {
          if (detail.engine !== 'native-quic' && !isMesh(detail.engine) && nativeRef.current?.paired(peerId)) return;
          setLinkDetails((prev) => ({ ...prev, [peerId]: detail }));
        },
      };
      rtcRef.current = new RtcManager(id, hooks);

      if (!desktopEngineEnabled()) return openSocket(peer, roomCode);
      const native = new NativeTransport(id, {
        ...hooks,
        roomSocket: peer => {
          const socket = connectionRef.current?.socket;
          if (socket?.readyState === WebSocket.OPEN && liveEnabledRef.current
              && peersRef.current.some(p => p.id === peer && p.liveFiles)) return socket;
        },
        onPair: pair => setPairs(previous => {
          const others = previous.filter(p => p.session !== pair.session);
          return pair.sas ? [...others, pair] : others;
        }),
        onNativeWaiting: (from, id, state) => {
          if (state === 'cancelled') return markSenderCancelled(from, id);
          const card = incomingMeta.current.get(id);
          if (card?.peer !== from || card.terminal || cancelledIds.current.has(id)) return false;
          setTransfers(prev => {
            const t = prev[id];
            if (t?.peer !== from || t.cancelled || t.status === 'active' || t.status === 'done') return prev;
            const patch: Partial<TransferState> = state === 'failed'
              ? { status: 'failed', waiting: undefined, error: '传输中断，请等对方重新发送' }
              : { status: 'pending', waiting: state, error: undefined };
            return { ...prev, [id]: { ...t, ...patch } };
          });
          return true;
        },
        onNativePhase: (from, id, phase, route) => {
          const card = incomingMeta.current.get(id);
          if ((card && (card.peer !== from || card.terminal)) || cancelledIds.current.has(id)) {
            if (phase.stage === 'resuming' && phase.bytes === 0) native.cancelIncoming(from, id, route);
            return;
          }
          patchTransfer(id, { status: 'active', waiting: undefined, phase }, from);
        },
        onNativeStart: (from, meta, offset, mode, route) => {
          const card = trackIncoming(from, meta);
          if (!card || card.terminal || cancelledIds.current.has(meta.id)) return native.cancelIncoming(from, meta.id, route);
          card.route = route;
          const display = card.meta;
          addTransfer({
            id: meta.id, peer: from, name: display.name, mime: display.mime, size: meta.size,
            status: 'active', dir: 'in', mode, route, ts: Date.now(),
            progress: meta.size ? offset / meta.size : 0,
          });
        },
      });
      nativeRef.current = native;
      // Publish capabilities only after the IPC listener and native host are ready.
      void native.init().then(() => {
        if (nativeRef.current !== native) return;
        if (native.quic) peer.nativeFiles = 1;
        setNativeEnabled(true);
        openSocket(peer, roomCode);
      }).catch(() => {
        if (nativeRef.current !== native) return;
        diagnostic('native.unavailable', { stage: 'init' });
        native.dispose();
        nativeRef.current = null;
        openSocket(peer, roomCode);
      });
    },
    [addTransfer, handleIncomingDone, handleIncomingError, handleIncomingProgress, handleIncomingStart, markSenderCancelled, openSocket, patchTransfer, sendRaw, trackIncoming],
  );

  const sendText = useCallback(
    (text: string) => {
      const body = text.trim();
      if (!body) return false;
      if (body.length > MAX_TEXT) {
        setError(`消息超过 ${MAX_TEXT} 字，请分段发送。`);
        return false;
      }
      if (sendRaw({ t: 'chat', kind: 'text', text: body })) return true;
      setError('消息尚未发出，连接恢复后请重试。');
      return false;
    },
    [sendRaw],
  );

  const sendTyping = useCallback(() => {
    const now = Date.now();
    if (now - lastTypingSent.current < 2200) return;
    lastTypingSent.current = now;
    sendRaw({ t: 'typing', on: true });
  }, [sendRaw]);

  const sendChatImage = useCallback(async (file: SendFile) => {
    if (file.size > INLINE_LIMIT || !isImageMime(file.type)) return false;
    const socket = connectionRef.current?.socket;
    try {
      const dataUrl = await toDataUrl(await smallWebFile(file));
      if (socket !== connectionRef.current?.socket) return false;
      const sent = sendRaw({
        t: 'chat', kind: 'image', text: '',
        file: { id: randomId(12), name: file.name, size: file.size, mime: file.type, mode: 'inline', dataUrl },
      });
      if (!sent) setError('图片尚未发出，连接恢复后请重试。');
      if (sent) releaseSource(file);
      return sent;
    } catch {
      if (socket === connectionRef.current?.socket) setError('无法读取图片，请重新选择。');
      return false;
    }
  }, [sendRaw]);

  /** 只有用户明确选择时才会使用中继、实时转发或上传暂存。 */
  const sendOneFile = useCallback(
    async (file: SendFile, retryId?: string, requestedMode: StreamMode | 'relay' = 'p2p',
      server?: RTCIceServer | 'managed', selected?: Peer[], deniedPeers?: Map<string, Route>) => {
      const mode = tailnetRef.current ? 'live' : requestedMode;
      const currentGeneration = generation.current;
      if (!Number.isSafeInteger(file.size) || file.size < 0) {
        setError('无法读取文件大小');
        return;
      }
      const fileId = retryId || randomId(12);
      if (turnRequests.current.has(fileId)) return;
      cancelledIds.current.delete(fileId);
      const mime = file.type || 'application/octet-stream';
      pendingFiles.current.set(fileId, file);
      const delivery = deliveries.current.get(fileId) ?? new Delivery(selected, file.size);
      deliveries.current.set(fileId, delivery);
      if (mode !== 'p2p' && delivery.directOnly) {
        patchTransfer(fileId, { error: '请通过已确认的原通道重试', directOnly: true });
        return;
      }
      const attempt = ++delivery.attempt;
      const active = () => currentGeneration === generation.current && !cancelledIds.current.has(fileId)
        && delivery.attempt === attempt && deliveries.current.get(fileId) === delivery;
      diagnostic('transfer.request', { transfer: fileId, direction: 'out', mode, retry: Boolean(retryId), bytes: file.size });

      // 直传时只公布文件信息，避免将小图或视频预览发到房间服务。
      const targets = delivery.pending(peersRef.current.filter(p => p.id !== meRef.current?.id));
      addTransfer({
        id: fileId, name: file.name, size: file.size, mime,
        dir: 'out', progress: delivery.fraction, recipients: delivery.snapshot(), status: 'pending', mode, ts: Date.now(),
        skipped: delivery.skipped, managedTurn: server === 'managed', requestingTurn: server === 'managed',
      });
      if (deniedPeers?.size) {
        for (const [id, route] of deniedPeers) {
          delivery.routes.set(id, route);
          delivery.fail(id, '配对未完成');
        }
        patchTransfer(fileId, { status: 'failed', directOnly: true, recipients: delivery.snapshot(),
          error: '配对未完成，这批文件已停止发送。请确认对方准备好后重试' });
        return;
      }
      if (!targets) {
        patchTransfer(fileId, { status: 'failed', error: '原接收方已离线，请等对方重新入房后重试', directOnly: delivery.directOnly });
        return;
      }
      const native = nativeRef.current;
      const routes = new Map<string, Route>();
      const closeTurn = () => {
        native?.closeTurn(fileId);
        rtcRef.current?.closeTurn(fileId);
      };
      let reachable: string[] = [];
      if (mode === 'live') {
        const socket = connectionRef.current?.socket;
        if (!liveEnabledRef.current || !socket || !targets.length || targets.some((p) => !p.liveFiles)) {
          diagnostic('transfer.unavailable', { transfer: fileId, mode, stage: 'connect', peers: targets.length, liveFiles: liveEnabledRef.current });
          patchTransfer(fileId, { status: 'failed', error: '文件传输需双方在线并使用支持该功能的客户端' });
          return;
        }
        reachable = targets.filter((p) => rtcRef.current?.openLivePeer(p.id, socket)).map((p) => p.id);
      } else if (mode === 'turn' && (rtcSupported || native?.rtc) && rtcRef.current && server) {
        const rtc = rtcRef.current;
        if (server === 'managed') {
          const requestId = randomId(16);
          const result = await new Promise<TurnResult>(resolve => {
            const finish = (response: TurnResult) => {
              window.clearTimeout(timer);
              turnRequests.current.delete(fileId);
              resolve(response);
            };
            const timer = window.setTimeout(() => finish({ error: 'unavailable' }), 12_000);
            turnRequests.current.set(fileId, { requestId, finish });
            if (!targets.length) finish({ error: 'offline' });
            else if (!sendRaw({ t: 'turn-request', requestId, bytes: file.size })) finish({ error: 'unavailable' });
          });
          if (generation.current !== currentGeneration || cancelledIds.current.has(fileId)) return;
          if (!result || typeof result !== 'object' || !('server' in result) || !result.server?.urls?.length) {
            const reason = result && typeof result === 'object' && 'error' in result &&
              Object.prototype.hasOwnProperty.call(turnErrors, result.error) ? result.error : 'unavailable';
            diagnostic('transfer.turn-grant', { transfer: fileId, provider: 'rstream', outcome: reason });
            patchTransfer(fileId, { status: 'failed', requestingTurn: false, error: turnErrors[reason] });
            return;
          }
          diagnostic('transfer.turn-grant', { transfer: fileId, provider: 'rstream', outcome: 'issued' });
          if (targets.some(p => !peersRef.current.some(q => q.id === p.id))) {
            patchTransfer(fileId, { status: 'failed', requestingTurn: false, error: turnErrors.offline });
            return;
          }
          patchTransfer(fileId, { requestingTurn: false });
          server = result.server;
        }
        const iceServer = server;
        const udp = native?.rtc ? nativeTurnServer(iceServer) : undefined;
        if (!udp && !rtcSupported) {
          patchTransfer(fileId, { status: 'failed', error: '此客户端支持 TURN/UDP，请选择 UDP 地址或实时转发' });
          return;
        }
        const results = await Promise.all(targets.map(async p => {
          if (udp && native) {
            routes.set(p.id, 'native-turn');
            return native.waitTurnOpen(p.id, fileId, udp);
          }
          return rtc.waitTurnOpen(p.id, fileId, iceServer);
        }));
        if (generation.current !== currentGeneration || cancelledIds.current.has(fileId)) return;
        reachable = targets.filter((_, i) => results[i]).map(p => p.id);
      } else if (mode === 'p2p' && rtcRef.current && targets.length > 0) {
        const rtc = rtcRef.current;
        const selfCapable = native?.quic && peersRef.current.some(p => p.id === meRef.current?.id && p.nativeFiles === 1);
        const connect = async (p: Peer) => {
          const started = performance.now();
          const previous = delivery.routes.get(p.id);
          const plan = native?.plan(p.id) ?? { backups: [] };
          const canQuic = (selfCapable && p.nativeFiles === 1) || native?.advertisedQuic(p.id);
          const canContinue = () => active() && peersRef.current.some(peer => peer.id === p.id)
            && connectionRef.current?.socket?.readyState === WebSocket.OPEN;
          const paired = async (engine: 'quic' | MeshEngine) => {
            if (!native || !canContinue()) return 'unavailable';
            if (targets.length === 1) patchTransfer(fileId, { connectingVia: engine });
            const result = await native.waitPaired(p.id, fileId, engine);
            if (!active()) return 'unavailable';
            if (targets.length === 1) patchTransfer(fileId, { connectingVia: undefined });
            if (result === 'open' || result === 'denied') {
              routes.set(p.id, engine);
              delivery.routes.set(p.id, engine);
            }
            return result;
          };
          // Retrying a previously paired file never switches its trust boundary.
          if (previous === 'quic' || isMesh(previous)) {
            if (previous === 'quic' ? !canQuic : previous !== plan.first && !plan.backups.includes(previous)) return 'denied';
            return await paired(previous) === 'open' ? 'open' : 'denied';
          }
          const first = !previous && (native?.paired(p.id) ?? plan.first);
          if (first && isMesh(first)) {
            const result = await paired(first);
            if (result === 'open' || result === 'denied') return result;
          }
          const direct = native?.rtc ? native : null;
          const backups = async (requirePairing = false) => {
            for (const route of plan.backups) {
              if (route === first || !canContinue()) continue;
              // A prewarmed direct path may finish while EasyTier is trying.
              // After QUIC confirmation only a newly paired path is eligible.
              if (!requirePairing && (direct ? direct.isOpen(p.id, 'rtc') : rtc.isOpen(p.id))) return 'open' as const;
              const result = await paired(route);
              if (result === 'open' || result === 'denied') return result;
            }
            return 'unavailable' as const;
          };
          if (canQuic && !previous) {
            const result = await paired('quic');
            if (result === 'open' || result === 'denied') return result;
            if (result === 'ice-failed') {
              const fallback = await backups(true);
              if (fallback !== 'unavailable') return fallback;
              delivery.routes.set(p.id, 'quic');
              return 'unavailable';
            }
          }
          routes.set(p.id, direct ? 'rtc' : 'webview');
          // RTC 已在入房时预热。QUIC 预协商与首次 ICE 等待共用一段时间。
          const canUseBackup = !previous && plan.backups.length > 0;
          const elapsed = Math.round(performance.now() - started);
          const wait = canUseBackup ? Math.max(0, MESH_AFTER_MS - elapsed) : Math.max(2000, P2P_WAIT - elapsed);
          if (direct) {
            if (await direct.waitRtc(p.id, wait, !!retryId)) return 'open';
          } else {
            if (!rtcSupported) return previous ? 'unavailable' : backups();
            if (retryId && !rtc.isOpen(p.id)) rtc.restart(p.id);
            if (rtc.isOpen(p.id) || await rtc.waitOpen(p.id, wait, fileId)) return 'open';
          }
          if (canUseBackup && canContinue()) {
            patchTransfer(fileId, { retryingDirect: true });
            const result = await backups();
            if (result !== 'unavailable') return result;
          }
          if (retryId || !canContinue()) return 'unavailable';
          diagnostic('rtc.auto-retry', { transfer: fileId, peer: p.id, retry: 1 });
          patchTransfer(fileId, { retryingDirect: true });
          const ready = direct ? await direct.waitRtc(p.id, 8000, true) : await rtc.retryOpen(p.id, fileId);
          return ready ? 'open' : 'unavailable';
        };
        const results = await Promise.all(targets.map(async p => {
          const started = performance.now();
          const outcome = await connect(p);
          if (active()) {
            metrics.current.connection(outcome, Math.round(performance.now() - started));
            if (outcome === 'denied') deniedPeers?.set(p.id, delivery.routes.get(p.id) ?? 'quic');
            if (outcome !== 'open') delivery.fail(p.id, outcome === 'denied' ? '配对未完成' : '直连未建立');
          }
          return outcome;
        }));
        if (!active()) return;
        if (results.includes('denied')) {
          patchTransfer(fileId, { status: 'failed', directOnly: true, recipients: delivery.snapshot(),
            error: '配对未完成，已停止发送。请重新核对安全码后重试' });
          return;
        }
        reachable = targets.filter((_, i) => results[i] === 'open').map(p => p.id);
      }
      if (!active()) return;
      const currentIds = new Set(peersRef.current.filter(p => p.id !== meRef.current?.id).map(p => p.id));
      reachable = reachable.filter(id => currentIds.has(id));
      if (mode !== 'relay' && targets.length > 0 && reachable.length === targets.length) {
        const selected = reachable.map((id): Route => routes.get(id) ?? (mode === 'turn' ? 'turn' : 'live'));
        diagnostic('transfer.route', { transfer: fileId, requestedMode: mode, ...describeRoutes(selected),
          peers: targets.length, reachable: reachable.length });
        if (!delivery.announced) {
          const sent = sendRaw({
            t: 'chat', kind: 'file', text: '', to: reachable,
            file: { id: fileId, name: file.name, size: file.size, mime, mode },
          });
          if (!sent) {
            if (mode === 'turn') closeTurn();
            diagnostic('transfer.failed', { transfer: fileId, mode, stage: 'announce', reason: 'socket-closed' });
            patchTransfer(fileId, { status: 'failed', error: '房间连接已断开，请重试', directOnly: delivery.directOnly });
            return;
          }
          delivery.announced = true;
        }
        reachable.forEach((id, i) => delivery.routes.set(id, selected[i]));
        patchTransfer(fileId, { progress: delivery.fraction, recipients: delivery.snapshot(), status: 'active', mode });
        const remaining = new Set(reachable);
        let failure = '';
        let lastUpdate = 0;
        const settle = (peer: string, error?: string) => {
          remaining.delete(peer);
          if (error) {
            failure ||= error;
            delivery.fail(peer, error);
          }
          patchTransfer(fileId, { progress: delivery.fraction, recipients: delivery.snapshot(), phase: delivery.phase });
          if (remaining.size) return;
          if (mode === 'turn') closeTurn();
          if (failure) {
            patchTransfer(fileId, { status: 'failed', error: failure, directOnly: delivery.directOnly });
          } else {
            patchTransfer(fileId, { status: 'done', progress: 1 });
            releaseFile(fileId);
            beep('out');
          }
        };

        for (const peerId of reachable) {
          const route = delivery.routes.get(peerId)!;
          const progress = (sent: number, total: number) => {
            if (!active() || !remaining.has(peerId)) return;
            const update = delivery.update(peerId, sent, total);
            const now = Date.now();
            if (sent !== total && now - lastUpdate >= 100) {
              patchTransfer(fileId, { progress: update.progress, recipients: delivery.snapshot(), phase: delivery.phase });
              lastUpdate = now;
            }
            if (sent === total) {
              metrics.current.complete(route);
              settle(peerId);
            }
          };
          const error = (reason: string) => {
            if (active() && remaining.has(peerId)) settle(peerId, reason);
          };
          const phase = (event: TransferPhase) => {
            if (!active() || !remaining.has(peerId)) return;
            delivery.setPhase(peerId, event);
            patchTransfer(fileId, { phase: delivery.phase, recipients: delivery.snapshot() });
          };
          if (route === 'rtc' || route === 'quic' || isMesh(route) || route === 'native-turn') native!.enqueue(peerId, route, fileId, file, progress, error, phase);
          else rtcRef.current?.enqueue(peerId, mode, fileId, file, progress, error);
        }
        return;
      }

      if (mode !== 'relay' || file.size > MAX_STORAGE_RELAY || delivery.announced) {
        if (mode === 'turn') closeTurn();
        diagnostic('transfer.unavailable', { transfer: fileId, mode, stage: 'connect', peers: targets.length, reachable: reachable.length });
        patchTransfer(fileId, {
          status: 'failed', directOnly: delivery.directOnly, recipients: delivery.snapshot(),
          error: mode === 'live' ? '房间中缺少可接收的成员，请重试'
            : mode === 'relay' ? '此文件无法使用暂存，请选择其他传输方式'
            : targets.length === 0 ? '没有接收方在线，文件未上传云端'
            : mode === 'turn' ? 'TURN 中继未建立，请检查服务器、凭据和双方版本'
            : connectionRef.current?.socket?.readyState !== WebSocket.OPEN
              ? '房间连接已中断，文件仍在本机。重连后可以重试。'
              : delivery.directOnly ? '加密连接未建立，文件仍在本机。请换个网络后重试。'
              : '当前网络无法建立直连，文件仍在本机。可以重试或选择其他发送方式。',
        });
        return;
      }

      /* 3. 服务端中转 */
      diagnostic('transfer.route', { transfer: fileId, requestedMode: 'relay', ...describeRoutes(['relay']) });
      addTransfer({
        id: fileId, name: file.name, size: file.size, mime,
        dir: 'out', progress: 0, status: 'active', mode: 'relay', ts: Date.now(),
      });
      const controller = new AbortController();
      activeUploads.current.set(fileId, controller);
      try {
        const thumb = !('token' in file) && (isImageMime(mime) || mime.startsWith('video/'))
          ? await makeThumbnail(file).catch(() => undefined)
          : undefined;
        if (!active()) return;
        const res = await uploadFile(await smallWebFile(file), (sent, total) => {
          if (generation.current !== currentGeneration || cancelledIds.current.has(fileId)) return;
          patchTransfer(fileId, { progress: total ? sent / total : 0, status: 'active' });
        }, controller.signal);
        if (!active()) return;
        if (!sendRaw({
          t: 'chat',
          kind: 'file',
          text: '',
          file: {
            id: fileId,
            name: res.name || file.name,
            size: res.size || file.size,
            mime: res.mime || mime,
            mode: 'relay',
            url: res.url,
            thumb,
          },
        })) throw new Error('文件上传完成，但房间连接已断开，请重试');
        patchTransfer(fileId, { progress: 1, status: 'done' });
        diagnostic('transfer.complete', { transfer: fileId, direction: 'out', mode: 'relay', bytes: file.size });
        releaseFile(fileId);
      } catch (err: any) {
        if (generation.current !== currentGeneration) return;
        if (cancelledIds.current.has(fileId)) {
          patchTransfer(fileId, { status: 'failed', error: '已取消', retryable: false, cancelled: true });
          return;
        }
        diagnostic('transfer.failed', { transfer: fileId, direction: 'out', mode: 'relay', stage: 'upload', error: failureKind(err) });
        patchTransfer(fileId, { status: 'failed', error: err?.message || '上传失败' });
        setError(err?.message || '中转上传失败');
      } finally {
        if (activeUploads.current.get(fileId) === controller) activeUploads.current.delete(fileId);
      }
    },
    [addTransfer, patchTransfer, releaseFile, sendRaw],
  );

  const sendFiles = useCallback(
    async (files: SendFile[], selected: Peer[], mode: 'p2p' | 'relay') => {
      const list = Array.from(files).filter((f) => f && f.size >= 0);
      const currentGeneration = generation.current;
      // 整批共用点击发送时确认的收件人，排队期间加入的人不会收到文件。
      // 任一方拒绝配对时，队列里的后续文件也停下，不再反复弹出确认框。
      const deniedPeers = new Map<string, Route>();
      let next = 0;
      const workers = Array.from({ length: Math.min(3, list.length) }, async () => {
        while (next < list.length) {
          if (generation.current !== currentGeneration) return;
          const file = list[next++];
          await sendOneFile(file, undefined, mode, undefined, mode === 'relay' ? undefined : selected, deniedPeers);
        }
      });
      await Promise.all(workers);
    },
    [sendOneFile],
  );

  /** 手动重试，TURN 配置仅交给本次传输。 */
  const retryFile = useCallback(
    async (fileId: string, mode: StreamMode | 'relay' = 'p2p', server?: RTCIceServer | 'managed') => {
      const file = pendingFiles.current.get(fileId);
      if (!file) {
        setError('原始文件已不在内存中，请重新选择文件发送');
        return;
      }
      await sendOneFile(file, fileId, mode, server);
    },
    [sendOneFile],
  );

  const saveFile = useCallback(async (file: NonNullable<ChatRecord['file']>, diskToken?: string, option?: SaveOption) => {
    const current = generation.current;
    if (saving.current.has(file.id) || (diskToken && !diskTokens.current.has(diskToken))) return false;
    saving.current.add(file.id);
    const savingLocal = !!diskToken || typeof option === 'object';
    const update = (state: DownloadState) => {
      if (generation.current === current) setDownloads(prev => ({ ...prev, [file.id]: { ...state, savingLocal } }));
    };
    update({ status: option === 'quick' || typeof option === 'object' ? 'active' : 'starting', progress: 0 });
    try {
      let cancelled = false;
      let savedPath: string | undefined;
      if (typeof option === 'object') {
        await saveBlobInFolder(option.folder, file.name, option.blobUrl);
      } else if (diskToken && window.lumenDesktop?.receiveSave) {
        const result = await window.lumenDesktop.receiveSave(file.id, diskToken, file.name, option);
        cancelled = result.cancelled;
        savedPath = result.path;
        if (!cancelled) diskTokens.current.delete(diskToken);
      } else if (file.mode === 'relay' && file.url) {
        if (IS_DESKTOP_APP && window.lumenDesktop?.download) {
          const result = await window.lumenDesktop.download({ id: file.id, url: fileUrl(file.url), name: file.name, size: file.size });
          cancelled = result.cancelled;
          savedPath = result.path;
        } else {
          await downloadFile(file.url, file.name, file.size, (received, total) => {
            update({ status: 'active', progress: total ? received / total : 0 });
          });
        }
      } else {
        throw new Error('文件不可用，请让发送方重新发送');
      }
      if (current !== generation.current) return false;
      if (cancelled) {
        setDownloads((prev) => { const next = { ...prev }; delete next[file.id]; return next; });
        return false;
      } else {
        update({ status: 'done', progress: 1, path: savedPath });
        const engine = incomingMeta.current.get(file.id)?.route ?? (file.mode === 'relay' ? 'relay' : undefined);
        diagnostic('transfer.saved', { transfer: file.id, requestedMode: file.mode,
          ...(engine && describeRoutes([engine])), bytes: file.size });
        return true;
      }
    } catch (err) {
      diagnostic('transfer.failed', { transfer: file.id, mode: file.mode, stage: 'save', error: failureKind(err) });
      const message = typeof err === 'string' ? err : err instanceof DOMException ? '无法写入文件夹，请检查权限或选择其他位置'
        : err instanceof Error ? err.message.replace(/^Error invoking remote method '[^']+': (?:Error: )?/, '') : '保存失败';
      update({ status: 'failed', progress: 0, error: message });
      return false;
    } finally {
      if (current === generation.current) saving.current.delete(file.id);
    }
  }, []);

  /* ───────────── 卸载清理 ───────────── */

  useEffect(() => {
    return () => {
      generation.current++;
      for (const pending of turnRequests.current.values()) pending.finish({ error: 'unavailable' });
      for (const controller of activeUploads.current.values()) controller.abort();
      activeUploads.current.clear();
      connectionRef.current?.stop();
      connectionRef.current = null;
      rtcRef.current?.dispose();
      rtcRef.current?.destroyAll();
      pendingFiles.current.forEach(releaseSource);
      pendingFiles.current.clear();
      nativeRef.current?.dispose();
      nativeRef.current = null;
      for (const url of blobUrls.current) URL.revokeObjectURL(url);
      blobUrls.current.clear();
      for (const token of diskTokens.current) void window.lumenDesktop?.receiveDiscard(token).catch(() => {});
      diskTokens.current.clear();
      diskTokenById.current.clear();
    };
  }, []);

  return {
    status,
    nativeEnabled,
    pair: pairs[0],
    confirmPair: (session: string, accept: boolean, remember?: string) =>
      nativeRef.current?.confirm(session, accept, remember),
    room,
    me,
    peers,
    messages,
    typingPeers,
    transfers,
    downloads,
    markBlobSaved: (id: string) => setDownloads(prev => ({ ...prev, [id]: { status: 'done', progress: 1 } })),
    links,
    linkDetails,
    error,
    tailnet,
    locked,
    nativeSignal,
    clearNativeSignal: () => setNativeSignal(null),
    sendNativeSignal: (to: string, kind: 'native-offer' | 'native-answer', code: string) => {
      const ws = connectionRef.current?.socket;
      if (!ws || ws.readyState !== 1) return false;
      ws.send(JSON.stringify({ t: 'signal', to, data: { kind, code } } satisfies ClientMsg));
      return true;
    },
    toggleLock: () => {
      const ws = connectionRef.current?.socket;
      if (!ws || ws.readyState !== 1) return;
      ws.send(JSON.stringify({ t: 'lock', locked: !locked } satisfies ClientMsg));
    },
    turnPeers: Object.values(turnSessions),
    managedTurn,
    networkMetrics: metrics.current.snapshot(),
    turnAvailable: !tailnet && status === 'online' && (rtcSupported || !!nativeRef.current?.rtc) && peers.some(p => p.id !== me?.id),
    liveAvailable: !tailnet && status === 'online' && liveEnabled && peers.some((p) => p.id !== me?.id)
      && peers.every((p) => p.id === me?.id || p.liveFiles),
    reconnectIn,
    reconnectNow,
    reconnectPeer: !tailnet && (nativeRef.current?.rtc || rtcSupported) ? reconnectPeer : undefined,
    connect,
    disconnect,
    sendText,
    sendFiles,
    sendChatImage,
    sendTyping,
    retryFile,
    pauseTransfer,
    cancelTransfer,
    saveFile,
    clearError: () => setError(null),
  };
}

/** 为图片/视频生成 ≤240px 的 JPEG 缩略图 data URL（协议 thumb 上限 256KB，此处自律在 200KB 内）。 */
async function makeThumbnail(file: File): Promise<string | undefined> {
  const drawScaled = (source: CanvasImageSource, width: number, height: number) => {
    const scale = Math.min(1, 240 / Math.max(width, height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(width * scale));
    canvas.height = Math.max(1, Math.round(height * scale));
    const ctx = canvas.getContext('2d');
    if (!ctx) return undefined;
    ctx.drawImage(source, 0, 0, canvas.width, canvas.height);
    const url = canvas.toDataURL('image/jpeg', 0.72);
    return url.length < 200 * 1024 ? url : undefined;
  };

  if (isImageMime(file.type)) {
    const bitmap = await createImageBitmap(file);
    try {
      return drawScaled(bitmap, bitmap.width, bitmap.height);
    } finally {
      bitmap.close();
    }
  }

  if (file.type.startsWith('video/')) {
    const url = URL.createObjectURL(file);
    try {
      const video = document.createElement('video');
      video.muted = true;
      video.playsInline = true;
      video.preload = 'metadata';
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('视频缩略图超时')), 4000);
        video.onloadeddata = () => {
          clearTimeout(timer);
          resolve();
        };
        video.onerror = () => {
          clearTimeout(timer);
          reject(new Error('视频不可读'));
        };
        video.src = url;
      });
      const target = Math.min(0.5, Math.max(0, (video.duration || 1) / 4));
      if (target > 0) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 2000);
          video.onseeked = () => {
            clearTimeout(timer);
            resolve();
          };
          video.currentTime = target;
        });
      }
      if (!video.videoWidth) return undefined;
      return drawScaled(video, video.videoWidth, video.videoHeight);
    } finally {
      URL.revokeObjectURL(url);
    }
  }
  return undefined;
}

function toDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });
}
