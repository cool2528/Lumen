/**
 * useLumen — 连接、消息、传输的核心状态机
 *
 * 传输策略（按优先级）：
 *   1. 图片 ≤ 512 KB      → base64 内嵌，一条消息直达，零握手
 *   2. 房间里有在线对端   → WebRTC DataChannel 点对点，局域网可跑满带宽
 *   3. 直连失败后手动选 TURN、实时转发或小文件暂存
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  INLINE_LIMIT,
  MAX_TEXT,
  P2P_TIMEOUT,
  colorFromId,
  decodeLiveFrame,
  isImageMime,
  randomId,
  type ChatRecord,
  type ClientMsg,
  type Peer,
  type ServerMsg,
  type TurnResult,
} from '@lumen/shared';
import { detectPlatform, fileUrl, IS_DESKTOP_APP, wsUrl } from './env';
import { diagnostic, failureKind } from './diagnostics';
import { RtcManager, rtcSupported, type IncomingMeta, type IncomingWriter, type LinkDetailInfo, type SignalData, type StreamMode } from './rtc';
import { downloadFile, uploadFile } from './relay';
import { beep, getPeerId, notify, pushRoom } from './session';

export type TransferState = {
  id: string;
  name: string;
  size: number;
  mime: string;
  dir: 'in' | 'out';
  peer?: string;
  progress: number;
  status: 'pending' | 'active' | 'done' | 'failed';
  mode: NonNullable<ChatRecord['file']>['mode'];
  blobUrl?: string;
  diskToken?: string;
  retryable?: boolean;
  retryingDirect?: boolean;
  managedTurn?: boolean;
  requestingTurn?: boolean;
  error?: string;
  /** 平滑后的传输速度（bytes/s），由 patchTransfer 按进度采样计算 */
  speedBps?: number;
  progressAt?: number;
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
  /** 桌面端实际保存路径（用于「打开文件/文件夹」）；浏览器下载无路径 */
  path?: string;
};

const P2P_WAIT = P2P_TIMEOUT;
export const MAX_STORAGE_RELAY = 25 * 1024 * 1024;
const turnErrors = {
  offline: '接收方已离线，请在双方在线时重试',
  rate: '申请免费中继过于频繁，请稍后重试',
  quota: '本月免费中继剩余额度不足，请选择其他方式',
  config: '免费中继授权不可用，请联系房间服务管理员',
  unavailable: '免费中继暂不可用，请稍后重试或选择其他方式',
};

export function useLumen() {
  const [status, setStatus] = useState<'idle' | 'connecting' | 'online' | 'error'>('idle');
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

  const wsRef = useRef<WebSocket | null>(null);
  const rtcRef = useRef<RtcManager | null>(null);
  const meRef = useRef<Peer | null>(null);
  const peersRef = useRef<Peer[]>([]);
  const liveEnabledRef = useRef(false);
  const tailnetRef = useRef(false);
  const roomRef = useRef('');
  const msgIdsRef = useRef<Set<string>>(new Set());
  const closedByUserRef = useRef(false);
  const retryRef = useRef(0);
  const reconnectTimer = useRef<number | null>(null);
  const heartbeatTimer = useRef<number | null>(null);
  const typingTimers = useRef<Map<string, number>>(new Map());
  const lastTypingSent = useRef(0);
  /** 发送中的原始 File，用于失败后重试。 */
  const cancelledIds = useRef<Set<string>>(new Set());
  const pendingFiles = useRef<Map<string, File>>(new Map());
  const announcedFiles = useRef<Set<string>>(new Set());
  const activeUploads = useRef<Map<string, AbortController>>(new Map());
  const turnRequests = useRef(new Map<string, { requestId: string; finish: (result: TurnResult) => void }>());
  const generation = useRef(0);
  const blobUrls = useRef<Set<string>>(new Set());
  const diskTokens = useRef<Set<string>>(new Set());
  const diskTokenById = useRef<Map<string, string>>(new Map());

  useEffect(() => {
    if (!IS_DESKTOP_APP || !window.lumenDesktop?.onDownloadProgress) return;
    return window.lumenDesktop.onDownloadProgress(({ id, received, total }) => {
      setDownloads((prev) => prev[id] ? {
        ...prev, [id]: { status: 'active', progress: total ? Math.min(received / total, 1) : 0 },
      } : prev);
    });
  }, []);

  /* ───────────── 工具 ───────────── */

  const patchTransfer = useCallback((id: string, patch: Partial<TransferState>) => {
    setTransfers((prev) => {
      const cur = prev[id];
      if (!cur) return prev;
      // 按进度增量采样速度（EMA 平滑），供卡片展示速率与剩余时间
      let speedBps = cur.speedBps;
      if (patch.status === 'done' || patch.status === 'failed') {
        speedBps = undefined;
      } else if (patch.progress != null && cur.size > 0) {
        const now = Date.now();
        const dt = (now - (cur.progressAt ?? cur.ts)) / 1000;
        const delta = patch.progress - cur.progress;
        if (dt >= 0.12 && delta > 0) {
          const instant = (delta * cur.size) / dt;
          speedBps = cur.speedBps != null ? cur.speedBps * 0.65 + instant * 0.35 : instant;
        }
      }
      return {
        ...prev,
        [id]: {
          ...cur,
          ...patch,
          speedBps,
          progressAt: patch.progress != null ? Date.now() : cur.progressAt,
        },
      };
    });
  }, []);

  const addTransfer = useCallback((t: TransferState) => {
    setTransfers((prev) => ({ ...prev, [t.id]: t }));
  }, []);

  const sendRaw = useCallback((msg: ClientMsg): boolean => {
    const ws = wsRef.current;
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
      return next.length > 400 ? next.slice(next.length - 400) : next;
    });
  }, []);

  /* ───────────── 接收文件（P2P 侧） ───────────── */

  const handleIncomingStart = useCallback(async (from: string, meta: IncomingMeta, flow: boolean, mode: StreamMode): Promise<IncomingWriter> => {
    if (!/^[a-z0-9-]{6,64}$/.test(meta.id) || !Number.isSafeInteger(meta.size) || meta.size < 0) {
      throw new Error('无效的接收文件信息');
    }
    addTransfer({
      id: meta.id,
      name: meta.name,
      size: meta.size,
      mime: meta.mime,
      dir: 'in',
      peer: from,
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
      const previous = diskTokenById.current.get(meta.id);
      if (previous) {
        // 释放旧文件句柄但保留 .part，便于同一文件重试时从断点续传
        await desktop.receiveDiscard(previous, true).catch(() => {});
        diskTokens.current.delete(previous);
        diskTokenById.current.delete(meta.id);
      }
      const started = await desktop.receiveStart({ id: meta.id, size: meta.size });
      const token = typeof started === 'string' ? started : started.token;
      const resumeOffset = typeof started === 'string' ? 0 : Math.max(0, Number(started.offset) || 0);
      diskTokens.current.add(token);
      diskTokenById.current.set(meta.id, token);
      if (resumeOffset > 0 && meta.size > 0) {
        patchTransfer(meta.id, { progress: Math.min(resumeOffset / meta.size, 0.99), status: 'active' });
      }
      return {
        resumeOffset,
        write: (data) => desktop.receiveWrite(token, data),
        finish: async () => {
          await desktop.receiveFinish(token);
          return { onDisk: true, diskToken: token };
        },
        abort: async () => {
          const keepPart = !cancelledIds.current.has(meta.id);
          await desktop.receiveDiscard(token, keepPart);
          diskTokens.current.delete(token);
          if (diskTokenById.current.get(meta.id) === token) diskTokenById.current.delete(meta.id);
        },
      };
    }
    if (meta.size > 200 * 1024 * 1024) {
      throw new Error('浏览器接收文件上限为 200 MiB，请使用新版桌面端接收更大的文件');
    }
    const chunks: BlobPart[] = [];
    return {
      write: async (data) => { chunks.push(data); },
      finish: async () => ({ blob: new Blob(chunks, { type: meta.mime }), onDisk: false }),
      abort: async () => { chunks.length = 0; },
    };
  }, [addTransfer]);

  const handleIncomingProgress = useCallback(
    (from: string, id: string, received: number, total: number) => {
      patchTransfer(id, { progress: total > 0 ? received / total : 0, status: 'active' });
      void from;
    },
    [patchTransfer],
  );

  const handleIncomingDone = useCallback(
    (from: string, meta: IncomingMeta, result: { blob?: Blob; onDisk: boolean; diskToken?: string }) => {
      const url = result.blob ? URL.createObjectURL(result.blob) : undefined;
      if (url) blobUrls.current.add(url);
      patchTransfer(meta.id, { progress: 1, status: 'done', blobUrl: url, diskToken: result.diskToken });
      beep('in');
      notify(`收到文件：${meta.name}`, '接收完成 · 点击查看');
      void from;
    },
    [patchTransfer],
  );

  const handleIncomingError = useCallback(
    (from: string, id: string, reason: string) => {
      if (cancelledIds.current.has(id)) {
        patchTransfer(id, { status: 'failed', error: '已取消', retryable: false, cancelled: true });
        cancelledIds.current.delete(id);
      } else {
        patchTransfer(id, { status: 'failed', error: reason });
      }
      void from;
    },
    [patchTransfer],
  );

  /** 用户主动取消一笔传输：发送端中止队列/上传，接收端走既有 abort 通道丢弃半成品并通知对方。 */
  const cancelTransfer = useCallback((fileId: string) => {
    cancelledIds.current.add(fileId);
    turnRequests.current.get(fileId)?.finish({ error: 'unavailable' });
    activeUploads.current.get(fileId)?.abort();
    rtcRef.current?.cancelFile(fileId);
    rtcRef.current?.cancelIncoming(fileId);
    pendingFiles.current.delete(fileId);
    patchTransfer(fileId, { status: 'failed', error: '已取消', retryable: false, cancelled: true });
  }, [patchTransfer]);

  /* ───────────── WebSocket 生命周期 ───────────── */

  const bindSocket = useCallback(
    (ws: WebSocket, peer: Peer, roomCode: string) => {
      ws.onopen = () => {
        if (wsRef.current !== ws) return;
        retryRef.current = 0;
        setReconnectIn(0);
        const sent = sendRaw({ t: 'join', room: roomCode, peer });
        diagnostic('socket.open', { self: peer.id, sent });
      };

      ws.onmessage = (ev) => {
        if (wsRef.current !== ws) return;
        if (ev.data instanceof ArrayBuffer) {
          if (!liveEnabledRef.current) return;
          const frame = decodeLiveFrame(ev.data);
          if (frame && peersRef.current.some((p) => p.id === frame.peerId && p.liveFiles)) {
            rtcRef.current?.handleLiveFrame(frame.peerId, frame.data, ws);
          }
          return;
        }
        let msg: ServerMsg;
        try {
          msg = JSON.parse(ev.data);
        } catch {
          return;
        }

        switch (msg.t) {
          case 'welcome': {
            diagnostic('room.welcome', { self: msg.you?.id ?? peer.id, peers: msg.peers?.length, liveFiles: msg.liveFiles === true });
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
            }
            peersRef.current = msg.peers || [];
            setPeers(msg.peers || []);
            for (const p of msg.peers || []) {
              if (!tailnetRef.current && p.id !== meRef.current?.id) rtcRef.current?.connectPeer(p.id);
            }
            const history = msg.history || [];
            for (const record of history) msgIdsRef.current.add(record.id);
            setMessages((prev) => {
              const combined = new Map<string, ChatRecord>();
              for (const record of [...history, ...prev]) combined.set(record.id, record);
              return [...combined.values()].sort((a, b) => a.ts - b.ts || (a.seq || 0) - (b.seq || 0)).slice(-400);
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
            const livePeers = new Set(incoming.filter((p) => p.liveFiles).map((p) => p.id));
            for (const old of peersRef.current) {
              if (!livePeers.has(old.id)) rtcRef.current?.closeLivePeer(old.id, '接收方已离开房间，请重试');
            }
            peersRef.current = msg.peers || [];
            setPeers(msg.peers || []);
            for (const p of msg.peers || []) {
              if (!tailnetRef.current && p.id !== meRef.current?.id) rtcRef.current?.connectPeer(p.id);
            }
            // 对端离线时主动回收链路
            const alive = new Set((msg.peers || []).map((p) => p.id));
            for (const id of Object.keys(linksRef.current)) {
              if (!alive.has(id)) rtcRef.current?.destroy(id);
            }
            break;
          }

          case 'chat': {
            const record = msg.record;
            if (!record) break;
            const mine = record.from === meRef.current?.id;
            pushMessage(record);

            if (record.kind === 'file' && record.file) {
              if ((record.file.mode === 'p2p' || record.file.mode === 'live' || record.file.mode === 'turn') && !mine) {
                const incoming: TransferState = {
                  id: record.file.id,
                  name: record.file.name,
                  size: record.file.size,
                  mime: record.file.mime,
                  dir: 'in',
                  peer: record.from,
                  progress: 0,
                  status: 'pending',
                  mode: record.file.mode,
                  ts: record.ts,
                };
                setTransfers((prev) => prev[incoming.id] ? prev : { ...prev, [incoming.id]: incoming });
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

            if (!mine && record.kind !== 'system') {
              beep('in');
              notify('Lumen 新消息', record.kind === 'text' ? record.text : `[${record.kind}] ${record.file?.name || ''}`);
              // 收到消息即停止对方 typing 指示
              setTypingPeers((prev) => prev.filter((x) => x !== record.from));
            }
            break;
          }

          case 'signal': {
            const sig = msg.data as SignalData | undefined;
            if (sig && (sig.kind === 'native-offer' || sig.kind === 'native-answer') && typeof sig.code === 'string') {
              setNativeSignal({ from: msg.from, kind: sig.kind, code: sig.code, ts: Date.now() });
              break;
            }
            if (!tailnetRef.current && (sig?.kind !== 'turn' || peersRef.current.some(p => p.id === msg.from))) {
              void rtcRef.current?.handleSignal(msg.from, msg.data as SignalData);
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
            rtcRef.current?.closeLivePeer(msg.peerId, '对方无法接收文件，请确认双方在线并使用新版');
            break;

          case 'error': {
            diagnostic('room.error');
            setError(msg.message || '服务端错误');
            break;
          }
        }
      };

      ws.onclose = (ev) => {
        if (wsRef.current !== ws) return;
        diagnostic('socket.close', { code: ev.code, clean: ev.wasClean });
        setManagedTurn(false);
        for (const pending of turnRequests.current.values()) pending.finish({ error: 'unavailable' });
        rtcRef.current?.closeLivePeers();
        liveEnabledRef.current = false;
        setLiveEnabled(false);
        if (closedByUserRef.current) {
          setStatus('idle');
          return;
        }
        if (ev.code === 4000) {
          setStatus('error');
          setError('加入房间超时，请重试');
          return;
        }
        if (ev.code === 4003) {
          setStatus('idle');
          setError('该房间已被锁定，暂不允许新成员加入');
          return;
        }
        setStatus('connecting');
        setError('无法连接服务器，正在重试。请检查网络或返回修改连接方式。');
        scheduleReconnect(peer, roomCode);
      };

      ws.onerror = () => { if (wsRef.current === ws) diagnostic('socket.error'); };
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [addTransfer, patchTransfer, pushMessage, sendRaw],
  );

  const linksRef = useRef<Record<string, LinkState>>({});
  useEffect(() => {
    linksRef.current = links;
  }, [links]);

  const reconnectTickTimer = useRef<number | null>(null);
  const scheduleReconnect = useCallback((peer: Peer, roomCode: string) => {
    if (closedByUserRef.current) return;
    const attempt = Math.min(retryRef.current + 1, 8);
    retryRef.current = attempt;
    const delay = Math.min(1000 * Math.pow(1.7, attempt - 1), 15000);
    diagnostic('socket.reconnect', { retry: attempt, delayMs: delay });
    const deadline = Date.now() + delay;
    setReconnectIn(Math.max(1, Math.ceil(delay / 1000)));
    if (reconnectTickTimer.current) window.clearInterval(reconnectTickTimer.current);
    reconnectTickTimer.current = window.setInterval(() => {
      const left = Math.max(0, Math.ceil((deadline - Date.now()) / 1000));
      setReconnectIn(left);
      if (left <= 0 && reconnectTickTimer.current) {
        window.clearInterval(reconnectTickTimer.current);
        reconnectTickTimer.current = null;
      }
    }, 500);
    if (reconnectTimer.current) window.clearTimeout(reconnectTimer.current);
    reconnectTimer.current = window.setTimeout(() => {
      if (reconnectTickTimer.current) {
        window.clearInterval(reconnectTickTimer.current);
        reconnectTickTimer.current = null;
      }
      setReconnectIn(0);
      openSocket(meRef.current || peer, roomCode);
    }, delay);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const openSocket = useCallback(
    (peer: Peer, roomCode: string) => {
      setManagedTurn(false);
      for (const pending of turnRequests.current.values()) pending.finish({ error: 'unavailable' });
      wsRef.current?.close(1000, 'replace');
      diagnostic('socket.connect', { self: peer.id, retry: retryRef.current, supported: rtcSupported });
      const ws = new WebSocket(wsUrl(roomCode));
      ws.binaryType = 'arraybuffer';
      wsRef.current = ws;
      bindSocket(ws, peer, roomCode);

      if (heartbeatTimer.current) window.clearInterval(heartbeatTimer.current);
      heartbeatTimer.current = window.setInterval(() => {
        if (ws.readyState === 1) ws.send(JSON.stringify({ t: 'ping', ts: Date.now() }));
      }, 20_000);
    },
    [bindSocket],
  );

  /* ───────────── 对外动作 ───────────── */

  const connect = useCallback(
    (roomCode: string, nickname: string) => {
      generation.current++;
      closedByUserRef.current = false;
      retryRef.current = 0;
      msgIdsRef.current = new Set();
      const id = getPeerId();
      const peer: Peer = {
        id,
        name: (nickname || '我').slice(0, 32),
        color: colorFromId(id),
        platform: detectPlatform(),
        liveFiles: true,
        joinedAt: Date.now(),
      };
      meRef.current = peer;
      peersRef.current = [];
      liveEnabledRef.current = false;
      setLiveEnabled(false);
      tailnetRef.current = false;
      setTailnet(false);
      roomRef.current = roomCode;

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
      setTypingPeers([]);
      pushRoom(roomCode, peer.name);

      rtcRef.current?.destroyAll();
      rtcRef.current?.dispose();
      rtcRef.current = new RtcManager(id, {
        sendSignal: (to, data) => sendRaw({ t: 'signal', to, data }),
        onIncomingStart: handleIncomingStart,
        onIncomingProgress: handleIncomingProgress,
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
          setLinkDetails((prev) => ({ ...prev, [peerId]: detail }));
        },
      });

      openSocket(peer, roomCode);
    },
    [handleIncomingDone, handleIncomingError, handleIncomingProgress, handleIncomingStart, openSocket, sendRaw],
  );

  const disconnect = useCallback(() => {
    diagnostic('room.leave');
    generation.current++;
    for (const pending of turnRequests.current.values()) pending.finish({ error: 'unavailable' });
    for (const controller of activeUploads.current.values()) controller.abort();
    activeUploads.current.clear();
    closedByUserRef.current = true;
    if (reconnectTimer.current) window.clearTimeout(reconnectTimer.current);
    if (heartbeatTimer.current) window.clearInterval(heartbeatTimer.current);
    sendRaw({ t: 'leave' });
    wsRef.current?.close(1000, 'bye');
    wsRef.current = null;
    rtcRef.current?.destroyAll();
    rtcRef.current?.dispose();
    rtcRef.current = null;
    cancelledIds.current.clear();
    for (const url of blobUrls.current) URL.revokeObjectURL(url);
    blobUrls.current.clear();
    for (const token of diskTokens.current) void window.lumenDesktop?.receiveDiscard(token).catch(() => {});
    diskTokens.current.clear();
    diskTokenById.current.clear();
    pendingFiles.current.clear();
    announcedFiles.current.clear();
    setStatus('idle');
    setPeers([]);
    setLinks({});
    setLinkDetails({});
    setMessages([]);
    setTransfers({});
    setDownloads({});
    setMe(null);
    setRoom('');
  }, [sendRaw]);

  const sendText = useCallback(
    (text: string) => {
      const body = text.trim();
      if (!body) return;
      sendRaw({ t: 'chat', kind: 'text', text: body.slice(0, MAX_TEXT) });
    },
    [sendRaw],
  );

  const sendTyping = useCallback(() => {
    const now = Date.now();
    if (now - lastTypingSent.current < 2200) return;
    lastTypingSent.current = now;
    sendRaw({ t: 'typing', on: true });
  }, [sendRaw]);

  /** 默认内嵌或直连，其他方式只由用户主动选择。 */
  const sendOneFile = useCallback(
    async (file: File, retryId?: string, requestedMode: StreamMode | 'relay' = 'p2p', server?: RTCIceServer | 'managed') => {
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
      diagnostic('transfer.request', { transfer: fileId, direction: 'out', mode, retry: Boolean(retryId), bytes: file.size });

      /* 1. 小图片内嵌 */
      if (mode === 'p2p' && file.size <= INLINE_LIMIT && isImageMime(mime)) {
        try {
          const dataUrl = await toDataUrl(file);
          if (generation.current !== currentGeneration) return;
          sendRaw({
            t: 'chat',
            kind: 'image',
            text: '',
            file: { id: fileId, name: file.name, size: file.size, mime, mode: 'inline', dataUrl },
          });
          addTransfer({
            id: fileId, name: file.name, size: file.size, mime,
            dir: 'out', progress: 1, status: 'done', mode: 'inline', ts: Date.now(),
          });
          pendingFiles.current.delete(fileId);
          diagnostic('transfer.route', { transfer: fileId, mode: 'inline' });
          return;
        } catch {
          /* 失败则继续走后续通道 */
        }
      }

      /* 缩略图：图片/视频在发送前生成小图随消息发出，接收端卡片立刻有预览（协议 thumb 字段） */
      const thumb = (isImageMime(mime) || mime.startsWith('video/'))
        ? await makeThumbnail(file).catch(() => undefined)
        : undefined;
      /* 2. Tailnet 房间直接使用私有连接。普通房间优先尝试 WebRTC。 */
      if (generation.current !== currentGeneration || cancelledIds.current.has(fileId) || turnRequests.current.has(fileId)) return;
      addTransfer({
        id: fileId, name: file.name, size: file.size, mime,
        dir: 'out', progress: 0, status: 'pending', mode, ts: Date.now(),
        managedTurn: server === 'managed', requestingTurn: server === 'managed',
      });
      const targets = peersRef.current.filter((p) => p.id !== meRef.current?.id);
      let reachable: string[] = [];
      if (mode === 'live') {
        const socket = wsRef.current;
        if (!liveEnabledRef.current || !socket || !targets.length || targets.some((p) => !p.liveFiles)) {
          diagnostic('transfer.unavailable', { transfer: fileId, mode, stage: 'connect', peers: targets.length, liveFiles: liveEnabledRef.current });
          patchTransfer(fileId, { status: 'failed', error: '文件传输需双方在线并使用支持该功能的客户端' });
          return;
        }
        reachable = targets.filter((p) => rtcRef.current?.openLivePeer(p.id, socket)).map((p) => p.id);
      } else if (mode === 'turn' && rtcSupported && rtcRef.current && server) {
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
        const results = await Promise.all(targets.map(p => rtc.waitTurnOpen(p.id, fileId, iceServer)));
        if (generation.current !== currentGeneration || cancelledIds.current.has(fileId)) return;
        reachable = targets.filter((_, i) => results[i]).map(p => p.id);
      } else if (mode === 'p2p' && rtcSupported && rtcRef.current && targets.length > 0) {
        const rtc = rtcRef.current;
        if (retryId) {
          for (const peer of targets) {
            if (!rtc.isOpen(peer.id)) rtc.restart(peer.id);
          }
        }
        const results = await Promise.all(targets.map(async (p) => {
          if (rtc.isOpen(p.id) || await rtc.waitOpen(p.id, P2P_WAIT, fileId)) return true;
          if (retryId || generation.current !== currentGeneration || cancelledIds.current.has(fileId) ||
              !peersRef.current.some(peer => peer.id === p.id) || wsRef.current?.readyState !== WebSocket.OPEN) return false;
          diagnostic('rtc.auto-retry', { transfer: fileId, peer: p.id, retry: 1 });
          patchTransfer(fileId, { retryingDirect: true });
          return rtc.retryOpen(p.id, fileId);
        }));
        if (generation.current !== currentGeneration || cancelledIds.current.has(fileId)) return;
        reachable = targets.filter((_, i) => results[i]).map((p) => p.id);
      }
      const currentTargets = peersRef.current.filter((p) => p.id !== meRef.current?.id);
      const currentIds = new Set(currentTargets.map((p) => p.id));
      reachable = reachable.filter((id) => currentIds.has(id));

      if (mode !== 'relay' && currentTargets.length > 0 && reachable.length === currentTargets.length) {
        diagnostic('transfer.route', { transfer: fileId, mode, peers: currentTargets.length, reachable: reachable.length });
        if (!announcedFiles.current.has(fileId)) {
          const sent = sendRaw({
            t: 'chat',
            kind: 'file',
            text: '',
            file: { id: fileId, name: file.name, size: file.size, mime, mode, thumb },
          });
          if (!sent) {
            if (mode === 'turn') rtcRef.current?.closeTurn(fileId);
            diagnostic('transfer.failed', { transfer: fileId, mode, stage: 'announce', reason: 'socket-closed' });
            patchTransfer(fileId, { status: 'failed', error: '房间连接已断开，请重试' });
            return;
          }
          announcedFiles.current.add(fileId);
        }
        patchTransfer(fileId, { progress: 0, status: 'active', mode });
        const sentByPeer = new Map(reachable.map((id) => [id, 0]));
        const completed = new Set<string>();
        let failed = false;
        let lastUpdate = 0;

        for (const peerId of reachable) {
          if (failed) break;
          rtcRef.current?.enqueue(peerId, mode, fileId, file, (sent, total) => {
            if (failed || cancelledIds.current.has(fileId)) return;
            sentByPeer.set(peerId, sent);
            if (sent >= total) completed.add(peerId);
            const finished = completed.size === reachable.length;
            const now = Date.now();
            if (finished || now - lastUpdate >= 100) {
              const sum = [...sentByPeer.values()].reduce((a, b) => a + b, 0);
              patchTransfer(fileId, {
                progress: total ? sum / (total * reachable.length) : completed.size / reachable.length,
                status: finished ? 'done' : 'active',
              });
              lastUpdate = now;
            }
            if (finished) {
              pendingFiles.current.delete(fileId);
              if (mode === 'turn') rtcRef.current?.closeTurn(fileId);
              beep('out');
            }
          }, (reason) => {
            if (failed) return;
            failed = true;
            rtcRef.current?.cancelFile(fileId);
            if (cancelledIds.current.has(fileId)) {
              patchTransfer(fileId, { status: 'failed', error: '已取消', retryable: false, cancelled: true });
            } else {
              patchTransfer(fileId, { status: 'failed', error: reason });
            }
          });
        }
        return;
      }

      if (mode !== 'relay' || file.size > MAX_STORAGE_RELAY || announcedFiles.current.has(fileId)) {
        if (mode === 'turn') rtcRef.current?.closeTurn(fileId);
        diagnostic('transfer.unavailable', { transfer: fileId, mode, stage: 'connect', peers: currentTargets.length, reachable: reachable.length });
        patchTransfer(fileId, {
          status: 'failed',
          error: mode === 'live' ? '房间中缺少可接收的成员，请重试'
            : mode === 'relay' ? '此文件无法使用暂存，请选择其他传输方式'
            : currentTargets.length === 0 ? '没有接收方在线，文件未上传云端'
            : mode === 'turn' ? 'TURN 中继未建立，请检查服务器、凭据和双方版本'
            : '与接收方的直连未建立，文件未上传云端',
        });
        return;
      }

      /* 3. 服务端中转 */
      diagnostic('transfer.route', { transfer: fileId, mode: 'relay' });
      addTransfer({
        id: fileId, name: file.name, size: file.size, mime,
        dir: 'out', progress: 0, status: 'active', mode: 'relay', ts: Date.now(),
      });
      const controller = new AbortController();
      activeUploads.current.set(fileId, controller);
      try {
        const res = await uploadFile(file, (sent, total) => {
          if (generation.current !== currentGeneration || cancelledIds.current.has(fileId)) return;
          patchTransfer(fileId, { progress: total ? sent / total : 0, status: 'active' });
        }, controller.signal);
        if (generation.current !== currentGeneration) return;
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
        pendingFiles.current.delete(fileId);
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
    [addTransfer, patchTransfer, sendRaw],
  );

  const sendFiles = useCallback(
    async (files: FileList | File[]) => {
      const list = Array.from(files).filter((f) => f && f.size >= 0);
      const currentGeneration = generation.current;
      // 最多 3 并发：多文件不再逐个串行等待（内嵌小图本身很快，大文件受益明显）
      let next = 0;
      const workers = Array.from({ length: Math.min(3, list.length) }, async () => {
        while (next < list.length) {
          if (generation.current !== currentGeneration) return;
          const file = list[next++];
          await sendOneFile(file);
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

  const saveFile = useCallback(async (file: NonNullable<ChatRecord['file']>, diskToken?: string) => {
    setDownloads((prev) => ({ ...prev, [file.id]: { status: 'starting', progress: 0 } }));
    try {
      let cancelled = false;
      let savedPath: string | undefined;
      if (diskToken && window.lumenDesktop?.receiveSave) {
        const result = await window.lumenDesktop.receiveSave(file.id, diskToken, file.name);
        cancelled = result.cancelled;
        savedPath = result.path;
      } else if (file.mode === 'relay' && file.url) {
        if (IS_DESKTOP_APP && window.lumenDesktop?.download) {
          const result = await window.lumenDesktop.download({ id: file.id, url: fileUrl(file.url), name: file.name, size: file.size });
          cancelled = result.cancelled;
          savedPath = result.path;
        } else {
          await downloadFile(file.url, file.name, file.size, (received, total) => {
            setDownloads((prev) => ({ ...prev, [file.id]: { status: 'active', progress: total ? received / total : 0 } }));
          });
        }
      } else {
        throw new Error('文件不可用，请让发送方重新发送');
      }
      if (cancelled) {
        setDownloads((prev) => { const next = { ...prev }; delete next[file.id]; return next; });
      } else {
        setDownloads((prev) => ({ ...prev, [file.id]: { status: 'done', progress: 1, path: savedPath } }));
        diagnostic('transfer.saved', { transfer: file.id, mode: file.mode, bytes: file.size });
      }
    } catch (err) {
      diagnostic('transfer.failed', { transfer: file.id, mode: file.mode, stage: 'save', error: failureKind(err) });
      const message = err instanceof Error ? err.message.replace(/^Error invoking remote method '[^']+': (?:Error: )?/, '') : '下载失败';
      setDownloads((prev) => ({ ...prev, [file.id]: { status: 'failed', progress: 0, error: message } }));
    }
  }, []);

  /* ───────────── 卸载清理 ───────────── */

  useEffect(() => {
    return () => {
      generation.current++;
      for (const pending of turnRequests.current.values()) pending.finish({ error: 'unavailable' });
      for (const controller of activeUploads.current.values()) controller.abort();
      activeUploads.current.clear();
      closedByUserRef.current = true;
      if (reconnectTimer.current) window.clearTimeout(reconnectTimer.current);
      if (reconnectTickTimer.current) window.clearInterval(reconnectTickTimer.current);
      if (heartbeatTimer.current) window.clearInterval(heartbeatTimer.current);
      wsRef.current?.close();
      rtcRef.current?.dispose();
      rtcRef.current?.destroyAll();
      for (const url of blobUrls.current) URL.revokeObjectURL(url);
      blobUrls.current.clear();
      for (const token of diskTokens.current) void window.lumenDesktop?.receiveDiscard(token).catch(() => {});
      diskTokens.current.clear();
      diskTokenById.current.clear();
    };
  }, []);

  return {
    status,
    room,
    me,
    peers,
    messages,
    typingPeers,
    transfers,
    downloads,
    links,
    linkDetails,
    error,
    tailnet,
    locked,
    nativeSignal,
    clearNativeSignal: () => setNativeSignal(null),
    sendNativeSignal: (to: string, kind: 'native-offer' | 'native-answer', code: string) => {
      const ws = wsRef.current;
      if (!ws || ws.readyState !== 1) return false;
      ws.send(JSON.stringify({ t: 'signal', to, data: { kind, code } } satisfies ClientMsg));
      return true;
    },
    toggleLock: () => {
      const ws = wsRef.current;
      if (!ws || ws.readyState !== 1) return;
      ws.send(JSON.stringify({ t: 'lock', locked: !locked } satisfies ClientMsg));
    },
    turnPeers: Object.values(turnSessions),
    managedTurn,
    turnAvailable: !tailnet && status === 'online' && rtcSupported && peers.some(p => p.id !== me?.id),
    liveAvailable: !tailnet && status === 'online' && liveEnabled && peers.some((p) => p.id !== me?.id)
      && peers.every((p) => p.id === me?.id || p.liveFiles),
    reconnectIn,
    connect,
    disconnect,
    sendText,
    sendFiles,
    sendTyping,
    retryFile,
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
