import { useEffect, useMemo, useRef, useState } from 'react';
import { formatBytes } from '@sendshuttle/shared';
import type { useSendShuttle } from '../lib/useSendShuttle';
import { phaseInfo } from '../lib/delivery';
import type { SharedPayload } from '../App';
import type { Theme } from '../lib/theme';
import { IS_DESKTOP_APP, PLATFORM_LABEL, ROOM_MODE, copyText, inviteUrl, useLanInvite } from '../lib/env';
import { fetchInfo } from '../lib/relay';
import { extractDroppedFiles } from '../lib/dropFiles';
import { pickedFile, type SendFile } from '../lib/fileSource';
import MessageList from './MessageList';
import { useRoomFiles } from './RoomFiles';
import Composer from './Composer';
import QrSheet, { inviteHint } from './QrSheet';
import LinkPanel from './LinkPanel';
import ThemeToggle from './ThemeToggle';
import { useConnectionSettings } from '../lib/useConnectionSettings';
import { nativeSelfTest, runNetworkSelfTest, type SelfTestResult } from '../lib/selftest';
import type { LinkDetailInfo } from '../lib/useSendShuttle';
import NativePairSheet from './NativePairSheet';
import TurnSheet from './TurnSheet';
import type { TurnConfig } from '../lib/turn';
import SettingsSheet from './SettingsSheet';
import { IconArrowLeft, IconBolt, IconCheck, IconChevronDown, IconChevronUp, IconCopy, IconQr, IconSearch, IconSettings, IconShield, IconSpinner, IconUsers, IconX, PlatformIcon } from './icons';

type SendShuttle = ReturnType<typeof useSendShuttle>;

function transferLabel(t: SendShuttle['transfers'][string]) {
  if (t.paused) return '已暂停';
  if (t.phase) return phaseInfo(t.phase).text;
  return `${t.dir === 'out' ? '发送' : '接收'} · ${Math.floor(t.progress * 100)}%`;
}

type Props = {
  lumen: SendShuttle;
  pendingShare: SharedPayload | null;
  onShareConsumed: () => void;
  theme: Theme;
  onToggleTheme: () => void;
  onThemeChange: (theme: Theme) => void;
};

function PairPrompt({ pair, name, confirm }: {
  pair: SendShuttle['pair']; name: string; confirm: SendShuttle['confirmPair'];
}) {
  const [remember, setRemember] = useState(false);
  const trusted = pair.trustedName;
  const title = trusted ? '等待对方确认' : '核对安全码';
  return (
    <div className="sheet-mask pair-mask">
      <section className="sheet" role="dialog" aria-modal="true" aria-label={title}>
        <h2>{title}</h2>
        <p className="sheet-sub">正在与「{name}」配对传文件</p>
        {pair.engine === 'room' && <p className="sheet-sub">直连未成功。确认后，将通过房间服务加密转发这台设备在本房间内的文件。双方需在线，服务不暂存文件，离房后失效。</p>}
        {pair.engine === 'akkio' && <p className="sheet-sub">双方已选择 Akkio 洛杉矶公共中转。确认后，本房间内与这台设备的文件将通过该节点端到端加密传输。</p>}
        {pair.engine === 'tailscale' && <p className="sheet-sub">通过已授权的专网传输，可能经 Tailscale 中继。</p>}
        <div className="pair-sas" dir="ltr">{pair.sas}</div>
        <p className="sheet-sub">{trusted
          ? `已验证可信设备「${trusted}」。如果对方需要核对，请当面或通过电话告知上方数字。`
          : '请当面或通过电话核对两端的六位数字。数字不同或不认识对方时，请拒绝。'}</p>
        {!trusted && pair.fingerprint && <>
          <label className="pair-remember">
            <input type="checkbox" checked={remember} onChange={e => setRemember(e.target.checked)} />
            本次运行期间信任此设备
          </label>
          <p className="field-hint">指纹 {pair.fingerprint.slice(0, 16)} · 本次运行内跨房间有效，可在设置中移除。重启后需重新验证。</p>
        </>}
        <div className="sheet-actions">
          <button className="btn ghost" autoFocus onClick={() => confirm(pair.session, false)}>{trusted ? '取消连接' : '拒绝'}</button>
          {!trusted && <button className="btn primary" onClick={() => confirm(pair.session, true, remember ? name : undefined)}>{pair.engine === 'room' ? '安全码一致，同意加密转发' : '安全码一致'}</button>}
        </div>
      </section>
    </div>
  );
}

export default function ChatView({ lumen, pendingShare, onShareConsumed, theme, onToggleTheme, onThemeChange }: Props) {
  const [qrOpen, setQrOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [matchIndex, setMatchIndex] = useState(0);
  const [selfTestBusy, setSelfTestBusy] = useState(false);
  const [selfTestResult, setSelfTestResult] = useState<SelfTestResult | null>(null);
  const [savedNotice, setSavedNotice] = useState('');
  const [nativePairOpen, setNativePairOpen] = useState(false);
  const [turnFileId, setTurnFileId] = useState('');
  const [turnConfig, setTurnConfig] = useState<TurnConfig>();
  const turnFile = lumen.transfers[turnFileId];
  const [nativeDetail, setNativeDetail] = useState<LinkDetailInfo | null>(null);
  const roomSettings = useConnectionSettings();
  const [membersOpen, setMembersOpen] = useState(false);
  const [linkDrawerOpen, setLinkDrawerOpen] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  const [staged, setStaged] = useState<SendFile[]>([]);
  const files = useRoomFiles(lumen, staged.length);
  const [dragFiles, setDragFiles] = useState<Array<{ name: string; size: number }> | null>(null);
  const [linkCopied, setLinkCopied] = useState(false);
  const [serviceMode, setServiceMode] = useState<LumenDesktopMode | 'unknown'>(ROOM_MODE || 'unknown');

  useEffect(() => {
    let active = true;
    void fetchInfo().then(info => {
      if (!active) return;
      useLanInvite(info);
      if (['cloud', 'lan', 'tailnet'].includes(info?.mode)) setServiceMode(info.mode);
    });
    return () => { active = false; };
  }, []);

  /* 拖放和选择器共用同一个待发送列表，所有来源都先确认收件人。 */
  useEffect(() => {
    const bridge = window.lumenDesktop?.transport;
    if (lumen.nativeEnabled && bridge) {
      let active = true;
      const unlisten = bridge.listenFiles(files => {
        if (!active) return;
        if (!Array.isArray(files)) return setSavedNotice(files.error);
        setStaged(previous => [...previous, ...files.map(pickedFile)]);
      });
      return () => {
        active = false;
        void unlisten.then(stop => stop());
      };
    }
    let depth = 0;
    const onEnter = (e: DragEvent) => {
      if (!e.dataTransfer?.types?.includes('Files')) return;
      depth++;
      setDragOver(true);
      const files = Array.from(e.dataTransfer.files || []);
      if (files.length) setDragFiles(files.map((f) => ({ name: f.name, size: f.size })));
    };
    const onLeave = () => {
      depth = Math.max(0, depth - 1);
      if (depth === 0) {
        setDragOver(false);
        setDragFiles(null);
      }
    };
    const onOver = (e: DragEvent) => {
      if (e.dataTransfer?.types?.includes('Files')) e.preventDefault();
    };
    const onDrop = (e: DragEvent) => {
      depth = 0;
      setDragOver(false);
      setDragFiles(null);
      if (!e.dataTransfer?.types?.includes('Files')) return;
      e.preventDefault();
      void extractDroppedFiles(e.dataTransfer).then((files) => {
        if (files.length) setStaged(previous => [...previous, ...files]);
      }).catch(() => setSavedNotice('无法读取拖入的文件，请用回形针重新选择。'));
    };
    window.addEventListener('dragenter', onEnter);
    window.addEventListener('dragleave', onLeave);
    window.addEventListener('dragover', onOver);
    window.addEventListener('drop', onDrop);
    return () => {
      window.removeEventListener('dragenter', onEnter);
      window.removeEventListener('dragleave', onLeave);
      window.removeEventListener('dragover', onOver);
      window.removeEventListener('drop', onDrop);
    };
  }, [lumen.nativeEnabled]);

  const others = useMemo(() => lumen.peers.filter((p) => p.id !== lumen.me?.id), [lumen.peers, lumen.me]);
  const previousCount = useRef(0);
  useEffect(() => {
    if (others.length > previousCount.current) setQrOpen(false);
    previousCount.current = others.length;
  }, [others.length]);
  const handleLeave = () => files.requestLeave(lumen.disconnect);
  const typing = useMemo(
    () => lumen.typingPeers.map((id) => lumen.peers.find((p) => p.id === id)).filter(Boolean) as any[],
    [lumen.typingPeers, lumen.peers],
  );
  const p2pOpen = Object.values(lumen.links).filter((s) => s === 'open').length;
  const hasTailnet = Object.entries(lumen.linkDetails).some(([id, d]) => lumen.links[id] === 'open' && (d.engine === 'tailscale' || d.pairType === 'relay'));
  const p2pConnecting = Object.values(lumen.links).filter((s) => s === 'connecting').length;
  const online = lumen.status === 'online';
  const mode = lumen.tailnet ? 'tailnet' : serviceMode;
  const modeLabel = mode === 'tailnet' ? 'Tailscale' : mode === 'cloud' ? '云端' : mode === 'lan' ? '局域网' : '服务模式未知';

  const matches = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return [] as string[];
    return lumen.messages
      .filter((m) => m.kind !== 'system' && ((m.text || '').toLowerCase().includes(q) || (m.file?.name || '').toLowerCase().includes(q)))
      .map((m) => m.id);
  }, [lumen.messages, query]);
  const currentMatchId = matches.length ? matches[Math.min(matchIndex, matches.length - 1)] : undefined;

  useEffect(() => {
    if (matchIndex > 0 && matchIndex >= matches.length) setMatchIndex(0);
  }, [matches.length, matchIndex]);

  const goMatch = (dir: 1 | -1) => {
    if (!matches.length) return;
    setMatchIndex((i) => (i + dir + matches.length) % matches.length);
  };

  const runSelfTest = async () => {
    if (selfTestBusy) return;
    setSelfTestBusy(true);
    setSelfTestResult(null);
    try {
      const native = await nativeSelfTest().catch(() => null);
      setSelfTestResult(native ?? (await runNetworkSelfTest()));
    } catch {
      setSelfTestResult({ latencyMs: null, srflx: [], hostCount: 0, relayCount: 0, natHint: '自检失败，请检查网络连接后重试' });
    } finally {
      setSelfTestBusy(false);
    }
  };

  const openSaved = async (path: string, kind: 'file' | 'folder') => {
    try {
      await window.lumenDesktop?.openSaved?.(path, kind);
    } catch (err) {
      setSavedNotice(err instanceof Error ? err.message.replace(/^Error invoking remote method '[^']+': (?:Error: )?/, '') : '打开失败');
    }
  };

  const activeTransfers = useMemo(
    () => Object.values(lumen.transfers)
      .filter((t) => t.status === 'pending' || t.status === 'active')
      .sort((a, b) => a.ts - b.ts),
    [lumen.transfers],
  );

  const copyInvite = async () => {
    const url = inviteUrl(lumen.room);
    if (!url) return setQrOpen(true);
    try {
      await copyText(url);
      setLinkCopied(true);
      setTimeout(() => setLinkCopied(false), 1600);
    } catch {
      setQrOpen(true);
    }
  };

  return (
    <div className="chat">
      <div className="chat-aurora" aria-hidden />

      {/* 桌面侧边栏：房间身份 + 成员链路 + 离开；<1000px 时隐藏，改用顶栏浮层 */}
      <aside className="sidebar">
        <div className="side-scroll">
          <div className="side-room">
            <span className="side-label">当前房间</span>
            <div className="side-code-row">
              <span className="side-code">{lumen.room}</span>
              <span className="room-dot" />
            </div>
            <p className="side-hint">{lumen.locked ? '房间已锁定，解锁后才能邀请新成员。' : inviteHint(mode, lumen.room)}</p>
            <div className="side-actions">
              <button type="button" className="btn ghost side-btn" onClick={() => void copyInvite()} disabled={!online || lumen.locked}>
                {linkCopied ? <IconCheck width={16} height={16} /> : <IconCopy width={16} height={16} />}
                {linkCopied ? '已复制' : '复制链接'}
              </button>
              <button type="button" className="btn ghost side-btn" onClick={() => setQrOpen(true)} disabled={!online || lumen.locked}>
                <IconQr width={16} height={16} /> 二维码
              </button>
            </div>
          </div>

          <LinkPanel
            me={lumen.me}
            peers={lumen.peers}
            links={lumen.links}
            turnPeers={lumen.turnPeers}
            linkDetails={lumen.linkDetails}
            metrics={lumen.networkMetrics}
            onReconnect={lumen.reconnectPeer}
            modeLabel={modeLabel}
            online={online}
            onSelfTest={() => void runSelfTest()}
            selfTestBusy={selfTestBusy}
            selfTestResult={selfTestResult}
            onOpenNativePair={IS_DESKTOP_APP ? () => setNativePairOpen(true) : undefined}
            nativeDetail={nativeDetail}
          />

          {activeTransfers.length > 0 && (
            <section className="side-transfers" aria-label="进行中的传输">
              <h2>传输中 · {activeTransfers.length}</h2>
              <ul>
                {activeTransfers.slice(0, 5).map((t) => (
                  <li key={t.id}>
                    <button
                      type="button"
                      className="transfer-jump"
                      onClick={() => document.getElementById(`filecard-${t.id}`)?.scrollIntoView({ behavior: 'smooth', block: 'center' })}
                      title="定位到文件卡片"
                    >
                      <span className="transfer-name" title={t.name}>{t.name}</span>
                      <span className="transfer-meta">
                        {transferLabel(t)}
                        {t.speedBps != null && t.speedBps > 0 ? ` · ${formatBytes(t.speedBps)}/s` : ''}
                      </span>
                      <span className="transfer-mini-progress" aria-hidden>
                        <i style={{ transform: `scaleX(${Math.max(0.02, t.phase ? phaseInfo(t.phase).fraction ?? 0 : t.progress)})` }} />
                      </span>
                    </button>
                    <button
                      type="button"
                      className="round-btn transfer-cancel"
                      onClick={() => lumen.cancelTransfer(t.id)}
                      aria-label={`取消 ${t.name}`}
                      title="取消传输"
                    >
                      <IconX width={14} height={14} />
                    </button>
                  </li>
                ))}
                {activeTransfers.length > 5 && <li className="transfer-more">还有 {activeTransfers.length - 5} 个传输中…</li>}
              </ul>
            </section>
          )}

          <section className="side-tips" aria-label="快捷操作">
            <h2>快捷操作</h2>
            <ul>
              <li><IconBolt width={14} height={14} />拖入文件，或点击回形针选择</li>
              <li><IconCopy width={14} height={14} />粘贴截图后，确认收件人再发送</li>
              <li><IconQr width={14} height={14} />对方加入后可锁定房间</li>
            </ul>
          </section>
        </div>

        <div className="side-foot">
          <button type="button" className="btn ghost leave-btn" onClick={() => setSettingsOpen(true)}>
            <IconSettings width={16} height={16} /> 设置
          </button>
          <button type="button" className="btn ghost leave-btn" onClick={handleLeave}>
            <IconArrowLeft width={16} height={16} /> 离开房间
          </button>
        </div>
      </aside>

      <div className="chat-main">
        <header className="top">
          <button className="round-btn top-leave" onClick={handleLeave} aria-label="离开房间" title="离开房间">
            <IconArrowLeft />
          </button>

          <div className="top-center">
            <div className="top-room">
              <span className="room-dot" />
              {lumen.room}
            </div>
            <div className="top-status">
              {online ? (
                <>
                  <span className="status-pill">
                    <IconUsers width={13} height={13} />
                    {lumen.peers.length}
                  </span>
                  {lumen.turnPeers.length ? (
                    <span className="status-pill accent">TURN 中继</span>
                  ) : p2pOpen > 0 ? (
                    <span className="status-pill accent" title="文件可以直接发到对方设备">
                      <IconBolt width={13} height={13} />
                      {hasTailnet ? '已连接' : '直连'} ×{p2pOpen}
                    </span>
                  ) : p2pConnecting > 0 ? (
                    <span className="status-pill warn">
                      <IconSpinner width={13} height={13} />
                      连接中 ×{p2pConnecting}
                    </span>
                  ) : (
                    <span className="status-pill">{others.length ? '聊天可用' : '等待加入'}</span>
                  )}
                  {IS_DESKTOP_APP ? (
                    <button className={`status-pill ${mode}`} onClick={handleLeave} title="离开房间并切换连接方式" aria-label={`当前${modeLabel}，切换连接方式`}>
                      {modeLabel} ▾
                    </button>
                  ) : (
                    <span className={`status-pill ${mode}`}>{modeLabel}</span>
                  )}
                </>
              ) : (
                lumen.status === 'blocked'
                  ? <button className="status-pill warn" onClick={lumen.reconnectNow}>解锁后重新加入</button>
                  : lumen.reconnectIn > 0
                  ? <button className="status-pill warn" onClick={lumen.reconnectNow}>
                      {lumen.reconnectIn}s 后重连 · 立即重连
                    </button>
                  : <span className="status-pill warn"><IconSpinner width={13} height={13} />连接中…</span>
              )}
            </div>
          </div>

          <button
            className={`round-btn top-members top-links${linkDrawerOpen ? ' active' : ''}`}
            onClick={() => setLinkDrawerOpen((v) => !v)}
            aria-label="链路与传输"
            title="链路与传输"
            aria-expanded={linkDrawerOpen}
          >
            <IconBolt width={18} height={18} />
          </button>

          <button
            className="round-btn top-members"
            onClick={() => setMembersOpen((v) => !v)}
            aria-label="成员"
            title="成员列表"
          >
            <span className="avatar-stack">
              {others.slice(0, 2).map((p) => (
                <i key={p.id} style={{ background: p.color }}>
                  {p.name.slice(0, 1).toUpperCase()}
                </i>
              ))}
              {others.length === 0 && <IconUsers width={18} height={18} />}
            </span>
          </button>

          <button
            className={`round-btn${searchOpen ? ' active' : ''}`}
            onClick={() => setSearchOpen((v) => !v)}
            aria-label="搜索消息"
            title="搜索消息"
            aria-expanded={searchOpen}
          >
            <IconSearch />
          </button>

          <button
            className={`round-btn${lumen.locked ? ' active' : ''}`}
            onClick={lumen.toggleLock}
            disabled={!online}
            aria-label={lumen.locked ? '解锁房间' : '锁定房间'}
            title={lumen.locked ? '房间已锁定（点击解锁）' : '锁定房间，禁止新成员加入'}
            aria-pressed={lumen.locked}
          >
            <IconShield width={18} height={18} />
          </button>

          <button className="round-btn top-qr" onClick={() => setQrOpen(true)} disabled={!online || lumen.locked} aria-label="二维码" title="邀请二维码">
            <IconQr />
          </button>
        </header>

        {searchOpen && (
          <div className="search-bar" role="search">
            <IconSearch width={16} height={16} />
            <input
              autoFocus
              value={query}
              onChange={(e) => {
                setQuery(e.target.value);
                setMatchIndex(0);
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter') goMatch(e.shiftKey ? -1 : 1);
                if (e.key === 'Escape') setSearchOpen(false);
              }}
              placeholder="搜索消息或文件名…"
              aria-label="搜索消息或文件名"
            />
            <span className="search-count" aria-live="polite">
              {query.trim() ? (matches.length ? `${Math.min(matchIndex + 1, matches.length)}/${matches.length}` : '无匹配') : ''}
            </span>
            <button type="button" className="round-btn search-nav" onClick={() => goMatch(-1)} disabled={!matches.length} aria-label="上一个匹配" title="上一个 (Shift+Enter)">
              <IconChevronUp width={16} height={16} />
            </button>
            <button type="button" className="round-btn search-nav" onClick={() => goMatch(1)} disabled={!matches.length} aria-label="下一个匹配" title="下一个 (Enter)">
              <IconChevronDown width={16} height={16} />
            </button>
            <button type="button" className="round-btn search-nav" onClick={() => setSearchOpen(false)} aria-label="关闭搜索" title="关闭 (Esc)">
              <IconX width={16} height={16} />
            </button>
          </div>
        )}

        {membersOpen && (
          <div className="members">
            <div className="members-head">
              <span>房间成员 · {lumen.peers.length}</span>
              <button className="link-btn" onClick={() => setMembersOpen(false)}>
                收起
              </button>
            </div>
            {(lumen.me ? [lumen.me, ...others] : others).map((p) => (
              <div className="member" key={p.id}>
                <span className="avatar" style={{ background: p.color }}>
                  {p.name.slice(0, 1).toUpperCase()}
                </span>
                <span className="member-name">
                  {p.name}
                  {p.id === lumen.me?.id && <em>（我）</em>}
                </span>
                <span className="member-os">
                  <PlatformIcon platform={p.platform} width={15} height={15} />
                  <em>{PLATFORM_LABEL[p.platform || 'web'] || 'Web'}</em>
                </span>
                {lumen.links[p.id] === 'open' && <span className="member-link">{lumen.linkDetails[p.id]?.pairType === 'relay' ? '中继' : lumen.linkDetails[p.id]?.engine === 'tailscale' ? '专网' : '直连'}</span>}
              </div>
            ))}
            <div className="members-foot">
              <button type="button" className="link-btn mobile-network" onClick={() => {
                setMembersOpen(false);
                setLinkDrawerOpen(true);
              }}>连接详情</button>
              <span className="members-foot-theme">
                外观主题
                <ThemeToggle theme={theme} onToggle={onToggleTheme} className="theme-mini" />
              </span>
              <button
                type="button"
                className="link-btn"
                onClick={() => {
                  setMembersOpen(false);
                  setSettingsOpen(true);
                }}
              >
                设置
              </button>
            </div>
          </div>
        )}

        <MessageList
          online={online}
          locked={lumen.locked}
          linkCopied={linkCopied}
          onUnlock={lumen.toggleLock}
          messages={lumen.messages}
          me={lumen.me}
          peers={lumen.peers}
          transfers={lumen.transfers}
          downloads={lumen.downloads}
          typing={typing}
          onRetry={(id) => void lumen.retryFile(id)}
          fallback={{
            live: lumen.liveAvailable ? id => void lumen.retryFile(id, 'live') : undefined,
            managed: lumen.turnAvailable && lumen.managedTurn ? id => void lumen.retryFile(id, 'turn', 'managed') : undefined,
            turn: lumen.turnAvailable ? setTurnFileId : undefined,
            store: online && !lumen.tailnet ? id => void lumen.retryFile(id, 'relay') : undefined,
          }}
          onDownload={(file, token) => void lumen.saveFile(file, token,
            token && lumen.downloads[file.id]?.status === 'failed' ? 'as' : undefined)}
          onCancelTransfer={lumen.cancelTransfer}
          onPause={lumen.pauseTransfer}
          onCopyInvite={() => void copyInvite()}
          onOpenQr={() => setQrOpen(true)}
          onOpenSaved={(path, kind) => void openSaved(path, kind)}
          onBlobSaved={lumen.markBlobSaved}
          highlightQuery={searchOpen ? query : ''}
          highlightId={currentMatchId}
          room={lumen.room}
          mode={mode}
        />

        {lumen.error && (
          <div className="toast danger" onClick={lumen.clearError}>
            <span>{lumen.error}</span>
            <IconX width={16} height={16} />
          </div>
        )}

        {savedNotice && (
          <div className="toast danger" onClick={() => setSavedNotice('')}>
            <span>{savedNotice}</span>
            <IconX width={16} height={16} />
          </div>
        )}

        {files.bar}
        <Composer
          staged={staged}
          setStaged={setStaged}
          recipients={others}
          tailnet={lumen.tailnet}
          locked={lumen.locked}
          onInvite={() => setQrOpen(true)}
          onChatImage={lumen.sendChatImage}
          onSend={lumen.sendText}
          onFiles={lumen.sendFiles}
          nativeEnabled={lumen.nativeEnabled}
          onFileError={setSavedNotice}
          onTyping={lumen.sendTyping}
          online={online}
          room={lumen.room}
          pendingShare={pendingShare}
          onShareConsumed={onShareConsumed}
        />
      </div>

      <QrSheet open={qrOpen && online && !lumen.locked} room={lumen.room} mode={mode} onClose={() => setQrOpen(false)} />
      {turnFile && turnFile.status === 'failed' && (
        <TurnSheet file={turnFile} initial={turnConfig} onClose={() => setTurnFileId('')}
          onSend={(server, remember) => {
            setTurnConfig(remember);
            setTurnFileId('');
            void lumen.retryFile(turnFile.id, 'turn', server);
          }} />
      )}

      {linkDrawerOpen && (
        <div className="sheet-mask" onClick={() => setLinkDrawerOpen(false)}>
          <div className="sheet settings-sheet" onClick={(e) => e.stopPropagation()} role="dialog" aria-label="链路与传输">
            <div className="sheet-grab" />
            <button className="sheet-close" onClick={() => setLinkDrawerOpen(false)} aria-label="关闭">
              <IconX />
            </button>
            <h2>链路与传输</h2>
            <div className="set-body">
              <LinkPanel
                me={lumen.me}
                peers={lumen.peers}
                links={lumen.links}
                turnPeers={lumen.turnPeers}
                linkDetails={lumen.linkDetails}
                metrics={lumen.networkMetrics}
                onReconnect={lumen.reconnectPeer}
                nativeDetail={nativeDetail}
                online={online}
                modeLabel={modeLabel}
                selfTestBusy={selfTestBusy}
                selfTestResult={selfTestResult}
                onSelfTest={() => void runSelfTest()}
                onOpenNativePair={IS_DESKTOP_APP ? () => { setLinkDrawerOpen(false); setNativePairOpen(true); } : undefined}
              />
              {activeTransfers.length > 0 && (
                <section className="side-transfers" aria-label="进行中的传输" style={{ marginTop: 12 }}>
                  <h2>传输中 · {activeTransfers.length}</h2>
                  <ul>
                    {activeTransfers.slice(0, 8).map((t) => (
                      <li key={t.id}>
                        <button
                          type="button"
                          className="transfer-jump"
                          onClick={() => {
                            setLinkDrawerOpen(false);
                            document.getElementById(`filecard-${t.id}`)?.scrollIntoView({ behavior: 'smooth', block: 'center' });
                          }}
                        >
                          <span className="transfer-name" title={t.name}>{t.name}</span>
                          <span className="transfer-meta">
                            {transferLabel(t)}
                            {t.speedBps != null && t.speedBps > 0 ? ` · ${formatBytes(t.speedBps)}/s` : ''}
                          </span>
                        </button>
                        <button
                          type="button"
                          className="round-btn transfer-cancel"
                          onClick={() => lumen.cancelTransfer(t.id)}
                          aria-label={`取消 ${t.name}`}
                          title="取消传输"
                        >
                          <IconX width={14} height={14} />
                        </button>
                      </li>
                    ))}
                  </ul>
                </section>
              )}
            </div>
          </div>
        </div>
      )}

      {nativePairOpen && (
        <NativePairSheet
          peers={others}
          incomingSignal={lumen.nativeSignal}
          onSendSignal={lumen.sendNativeSignal}
          onConsumeSignal={lumen.clearNativeSignal}
          onClose={() => setNativePairOpen(false)}
          onPaired={(result: any) => {
            const parseCand = (s: unknown) => {
              if (typeof s !== 'string') return {} as { type?: string; port?: number };
              const m = s.match(/\s(\S+)\s(\d+)\s+typ\s+(\S+)\s*$/);
              return m ? { type: m[3], port: Number(m[2]) } : ({} as { type?: string; port?: number });
            };
            const local = parseCand(result?.local_candidate);
            const remote = parseCand(result?.remote_candidate);
            setNativeDetail({
              engine: 'native',
              pairType: result?.path === 'relay' ? 'relay' : 'direct',
              candidateType: local.type,
              remoteCandidateType: remote.type,
              protocol: 'udp',
              localPort: local.port,
              remotePort: remote.port,
            });
          }}
        />
      )}

      {settingsOpen && (
        <SettingsSheet
          settings={roomSettings}
          theme={theme}
          onThemeChange={onThemeChange}
          inRoom
          beforeLeave={apply => files.requestLeave(apply, true)}
          onApplied={lumen.disconnect}
          onClose={() => setSettingsOpen(false)}
        />
      )}

      {files.prompt}
      {lumen.pair && (
        <PairPrompt key={lumen.pair.session} pair={lumen.pair} confirm={lumen.confirmPair}
          name={others.find(p => p.id === lumen.pair.peer)?.name || '对方'} />
      )}

      {dragOver && (
        <div className="drop-mask">
          <div className="drop-inner">
            <IconBolt width={40} height={40} />
            <p>松开添加文件</p>
            <span>{lumen.tailnet ? '确认后通过 Tailscale 发送' : '核对文件和收件人后再发送，图片也默认直传'}</span>
            {dragFiles && dragFiles.length > 0 && (
              <ul className="drop-list">
                {dragFiles.slice(0, 5).map((f, i) => (
                  <li key={`${f.name}-${i}`}><span className="drop-list-name">{f.name}</span><span>{formatBytes(f.size)}</span></li>
                ))}
                <li className="drop-list-total">
                  共 {dragFiles.length} 个文件 · {formatBytes(dragFiles.reduce((sum, f) => sum + f.size, 0))}
                </li>
              </ul>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
