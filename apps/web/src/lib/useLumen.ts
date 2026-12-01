/**
 * useLumen — 连接、消息、传输的核心状态机
 *
 * 传输策略（按优先级）：
 *   1. 图片 ≤ 512 KB      → base64 内嵌，一条消息直达，零握手
 *   2. 房间里有在线对端   → WebRTC DataChannel 点对点，局域网可跑满带宽
 *   3. 无人 / P2P 打不通  → 服务端中转（本地落盘 或 Cloudflare R2）
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  INLINE_LIMIT,
  MAX_TEXT,
  P2P_TIMEOUT,
  colorFromId,
  isImageMime,
  randomId,
  type ChatRecord,
  type ClientMsg,
  type Peer,
  type ServerMsg,
} from '@lumen/shared';
import { detectPlatform, wsUrl } from './env';
import { RtcManager, rtcSupported, type IncomingMeta, type SignalData } from './rtc';
import { uploadFile } from './relay';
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
  mode: 'p2p' | 'relay' | 'inline';
  blobUrl?: string;
  error?: string;
  ts: number;
};

export type LinkState = 'connecting' | 'open' | 'closed';

const P2P_WAIT = Math.min(P2P_TIMEOUT, 6000);
const MAX_FILE_MB = 200;

export function useLumen() {
  const [status, setStatus] = useState<'idle' | 'connecting' | 'online' | 'error'>('idle');
  const [room, setRoom] = useState('');
  const [me, setMe] = useState<Peer | null>(null);
  const [peers, setPeers] = useState<Peer[]>([]);
  const [messages, setMessages] = useState<ChatRecord[]>([]);
  const [typingPeers, setTypingPeers] = useState<string[]>([]);
  const [transfers, setTransfers] = useState<Record<string, TransferState>>({});
  const [links, setLinks] = useState<Record<string, LinkState>>({});
  const [error, setError] = useState<string | null>(null);
  const [reconnectIn, setReconnectIn] = useState(0);

  const wsRef = useRef<WebSocket | null>(null);
  const rtcRef = useRef<RtcManager | null>(null);
  const meRef = useRef<Peer | null>(null);
  const peersRef = useRef<Peer[]>([]);
  const roomRef = useRef('');
  const msgIdsRef = useRef<Set<string>>(new Set());
  const closedByUserRef = useRef(false);
  const retryRef = useRef(0);
  const reconnectTimer = useRef<number | null>(null);
  const heartbeatTimer = useRef<number | null>(null);
  const typingTimers = useRef<Map<string, number>>(new Map());
  const lastTypingSent = useRef(0);
  /** 发送中的原始 File，用于失败后重试中转 */
  const pendingFiles = useRef<Map<string, File>>(new Map());
  const blobUrls = useRef<Set<string>>(new Set());

  /* ───────────── 工具 ───────────── */

  const patchTransfer = useCallback((id: string, patch: Partial<TransferState>) => {
    setTransfers((prev) => {
      const cur = prev[id];
      if (!cur) return prev;
      return { ...prev, [id]: { ...cur, ...patch } };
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

  const handleIncomingStart = useCallback((from: string, meta: IncomingMeta) => {
    addTransfer({
      id: meta.id,
      name: meta.name,
      size: meta.size,
      mime: meta.mime,
      dir: 'in',
      peer: from,
      progress: 0,
      status: 'active',
      mode: 'p2p',
      ts: Date.now(),
    });
  }, [addTransfer]);

  const handleIncomingProgress = useCallback(
    (from: string, id: string, received: number, total: number) => {
      patchTransfer(id, { progress: total > 0 ? received / total : 0, status: 'active' });
      void from;
    },
    [patchTransfer],
  );

  const handleIncomingDone = useCallback(
    (from: string, meta: IncomingMeta, blob: Blob) => {
      const url = URL.createObjectURL(blob);
      blobUrls.current.add(url);
      patchTransfer(meta.id, { progress: 1, status: 'done', blobUrl: url });
      beep('in');
      notify(`收到文件：${meta.name}`, '点对点直传完成 · 点击查看');
      void from;
    },
    [patchTransfer],
  );

  const handleIncomingError = useCallback(
    (from: string, id: string, reason: string) => {
      patchTransfer(id, { status: 'failed', error: reason });
      void from;
    },
    [patchTransfer],
  );

  /* ───────────── WebSocket 生命周期 ───────────── */

  const bindSocket = useCallback(
    (ws: WebSocket, peer: Peer, roomCode: string) => {
      ws.onopen = () => {
        retryRef.current = 0;
        setReconnectIn(0);
        sendRaw({ t: 'join', room: roomCode, peer });
      };

      ws.onmessage = (ev) => {
        let msg: ServerMsg;
        try {
          msg = JSON.parse(ev.data);
        } catch {
          return;
        }

        switch (msg.t) {
          case 'welcome': {
            setStatus('online');
            setError(null);
            if (msg.you?.id && msg.you.id !== meRef.current?.id) {
              meRef.current = msg.you;
              setMe(msg.you);
              rtcRef.current?.setMyId(msg.you.id);
            }
            peersRef.current = msg.peers || [];
            setPeers(msg.peers || []);
            const history = msg.history || [];
            msgIdsRef.current = new Set(history.map((h) => h.id));
            setMessages(history.slice(-400));
            break;
          }

          case 'peers': {
            peersRef.current = msg.peers || [];
            setPeers(msg.peers || []);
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
              if (record.file.mode === 'p2p' && !mine) {
                addTransfer({
                  id: record.file.id,
                  name: record.file.name,
                  size: record.file.size,
                  mime: record.file.mime,
                  dir: 'in',
                  peer: record.from,
                  progress: 0,
                  status: 'pending',
                  mode: 'p2p',
                  ts: record.ts,
                });
              } else if (record.file.mode === 'relay' && !mine) {
                addTransfer({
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
                });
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
            void rtcRef.current?.handleSignal(msg.from, msg.data as SignalData);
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

          case 'pong':
            break;

          case 'error': {
            setError(msg.message || '服务端错误');
            break;
          }
        }
      };

      ws.onclose = (ev) => {
        if (closedByUserRef.current) {
          setStatus('idle');
          return;
        }
        if (ev.code === 4000) {
          setStatus('error');
          setError('加入房间超时，请重试');
          return;
        }
        setStatus('connecting');
        setError('无法连接服务器，正在重试。请检查网络或返回修改连接方式。');
        scheduleReconnect(peer, roomCode);
      };

      ws.onerror = () => {};
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [addTransfer, patchTransfer, pushMessage, sendRaw],
  );

  const linksRef = useRef<Record<string, LinkState>>({});
  useEffect(() => {
    linksRef.current = links;
  }, [links]);

  const scheduleReconnect = useCallback((peer: Peer, roomCode: string) => {
    if (closedByUserRef.current) return;
    const attempt = Math.min(retryRef.current + 1, 8);
    retryRef.current = attempt;
    const delay = Math.min(1000 * Math.pow(1.7, attempt - 1), 15000);
    setReconnectIn(Math.max(1, Math.ceil(delay / 1000)));
    if (reconnectTimer.current) window.clearTimeout(reconnectTimer.current);
    reconnectTimer.current = window.setTimeout(() => {
      setReconnectIn(0);
      openSocket(peer, roomCode);
    }, delay);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const openSocket = useCallback(
    (peer: Peer, roomCode: string) => {
      wsRef.current?.close(1000, 'replace');
      const ws = new WebSocket(wsUrl(roomCode));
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
      closedByUserRef.current = false;
      retryRef.current = 0;
      msgIdsRef.current = new Set();
      const id = getPeerId();
      const peer: Peer = {
        id,
        name: (nickname || '我').slice(0, 32),
        color: colorFromId(id),
        platform: detectPlatform(),
        joinedAt: Date.now(),
      };
      meRef.current = peer;
      peersRef.current = [];
      roomRef.current = roomCode;

      setMe(peer);
      setRoom(roomCode);
      setStatus('connecting');
      setError(null);
      setMessages([]);
      setPeers([]);
      setTransfers({});
      setLinks({});
      setTypingPeers([]);
      pushRoom(roomCode, peer.name);

      rtcRef.current?.destroyAll();
      rtcRef.current = new RtcManager(id, {
        sendSignal: (to, data) => {
          sendRaw({ t: 'signal', to, data });
        },
        onIncomingStart: handleIncomingStart,
        onIncomingProgress: handleIncomingProgress,
        onIncomingDone: handleIncomingDone,
        onIncomingError: handleIncomingError,
        onLinkState: (peerId, state) => {
          setLinks((prev) => ({ ...prev, [peerId]: state }));
        },
      });

      openSocket(peer, roomCode);
    },
    [handleIncomingDone, handleIncomingError, handleIncomingProgress, handleIncomingStart, openSocket, sendRaw],
  );

  const disconnect = useCallback(() => {
    closedByUserRef.current = true;
    if (reconnectTimer.current) window.clearTimeout(reconnectTimer.current);
    if (heartbeatTimer.current) window.clearInterval(heartbeatTimer.current);
    sendRaw({ t: 'leave' });
    wsRef.current?.close(1000, 'bye');
    wsRef.current = null;
    rtcRef.current?.destroyAll();
    rtcRef.current = null;
    for (const url of blobUrls.current) URL.revokeObjectURL(url);
    blobUrls.current.clear();
    pendingFiles.current.clear();
    setStatus('idle');
    setPeers([]);
    setLinks({});
    setMessages([]);
    setTransfers({});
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

  /** 单文件发送：内嵌 → P2P → 中转，逐级回退 */
  const sendOneFile = useCallback(
    async (file: File) => {
      if (file.size > MAX_FILE_MB * 1024 * 1024) {
        setError(`单个文件超过 ${MAX_FILE_MB} MB 上限`);
        return;
      }
      const fileId = randomId(12);
      const mime = file.type || 'application/octet-stream';
      pendingFiles.current.set(fileId, file);

      /* 1. 小图片内嵌 */
      if (file.size <= INLINE_LIMIT && isImageMime(mime)) {
        try {
          const dataUrl = await toDataUrl(file);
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
          return;
        } catch {
          /* 失败则继续走后续通道 */
        }
      }

      /* 2. WebRTC 直连 */
      const targets = peersRef.current.filter((p) => p.id !== meRef.current?.id);
      if (rtcSupported && targets.length > 0) {
        const results = await Promise.all(
          targets.map(async (p) => {
            if (rtcRef.current?.isOpen(p.id)) return p.id;
            const ok = await rtcRef.current!.waitOpen(p.id, P2P_WAIT);
            return ok ? p.id : null;
          }),
        );
        const reachable = results.filter((x): x is string => !!x);

        if (reachable.length > 0) {
          sendRaw({
            t: 'chat',
            kind: 'file',
            text: '',
            file: { id: fileId, name: file.name, size: file.size, mime, mode: 'p2p' },
          });
          addTransfer({
            id: fileId, name: file.name, size: file.size, mime,
            dir: 'out', progress: 0, status: 'active', mode: 'p2p', ts: Date.now(),
          });

          for (const peerId of reachable) {
            rtcRef.current?.enqueue(peerId, fileId, file, (sent, total) => {
              const finished = total > 0 && sent >= total;
              patchTransfer(fileId, {
                progress: total ? sent / total : 0,
                status: finished ? 'done' : 'active',
              });
              if (finished) {
                pendingFiles.current.delete(fileId);
                beep('out');
              }
            });
          }
          return;
        }
      }

      /* 3. 服务端中转 */
      addTransfer({
        id: fileId, name: file.name, size: file.size, mime,
        dir: 'out', progress: 0, status: 'active', mode: 'relay', ts: Date.now(),
      });
      try {
        const res = await uploadFile(file, (sent, total) => {
          patchTransfer(fileId, { progress: total ? sent / total : 0, status: 'active' });
        });
        sendRaw({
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
          },
        });
        patchTransfer(fileId, { progress: 1, status: 'done' });
        pendingFiles.current.delete(fileId);
      } catch (err: any) {
        patchTransfer(fileId, { status: 'failed', error: err?.message || '上传失败' });
        setError(err?.message || '中转上传失败');
      }
    },
    [addTransfer, patchTransfer, sendRaw],
  );

  const sendFiles = useCallback(
    async (files: FileList | File[]) => {
      const list = Array.from(files).filter((f) => f && f.size >= 0);
      for (const f of list) {
        await sendOneFile(f);
      }
    },
    [sendOneFile],
  );

  /** P2P 失败后手动改用中转 */
  const retryViaRelay = useCallback(
    async (fileId: string) => {
      const file = pendingFiles.current.get(fileId);
      if (!file) {
        setError('原始文件已不在内存中，请重新选择文件发送');
        return;
      }
      addTransfer({
        id: fileId, name: file.name, size: file.size, mime: file.type,
        dir: 'out', progress: 0, status: 'active', mode: 'relay', ts: Date.now(),
      });
      try {
        const res = await uploadFile(file, (sent, total) => {
          patchTransfer(fileId, { progress: total ? sent / total : 0 });
        });
        sendRaw({
          t: 'chat', kind: 'file', text: '',
          file: { id: fileId, name: res.name, size: res.size, mime: res.mime, mode: 'relay', url: res.url },
        });
        patchTransfer(fileId, { progress: 1, status: 'done' });
        pendingFiles.current.delete(fileId);
      } catch (err: any) {
        patchTransfer(fileId, { status: 'failed', error: err?.message || '重试失败' });
      }
    },
    [addTransfer, patchTransfer, sendRaw],
  );

  /* ───────────── 卸载清理 ───────────── */

  useEffect(() => {
    return () => {
      closedByUserRef.current = true;
      if (reconnectTimer.current) window.clearTimeout(reconnectTimer.current);
      if (heartbeatTimer.current) window.clearInterval(heartbeatTimer.current);
      wsRef.current?.close();
      rtcRef.current?.destroyAll();
      for (const url of blobUrls.current) URL.revokeObjectURL(url);
      blobUrls.current.clear();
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
    links,
    error,
    reconnectIn,
    connect,
    disconnect,
    sendText,
    sendFiles,
    sendTyping,
    retryViaRelay,
    clearError: () => setError(null),
  };
}

function toDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });
}
