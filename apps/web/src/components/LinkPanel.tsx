import { useState } from 'react';
import { formatBytes, type Peer } from '@lumen/shared';
import { PLATFORM_LABEL } from '../lib/env';
import type { LinkDetailInfo, LinkState } from '../lib/useLumen';
import { PlatformIcon, IconShield, IconBolt, IconLink } from './icons';
import type { SelfTestResult } from '../lib/selftest';

type Props = {
  me: Peer | null;
  peers: Peer[];
  links: Record<string, LinkState>;
  turnPeers: string[];
  /** 每位对端选中的 ICE 候选对详情（WebRTC 统计数据；native-p2p 接入后同形状替换） */
  linkDetails: Record<string, LinkDetailInfo>;
  /** 当前房间的服务端模式：云端 / 局域网 / Tailscale */
  modeLabel: string;
  online: boolean;
  onSelfTest?: () => void;
  selfTestBusy?: boolean;
  selfTestResult?: SelfTestResult | null;
  onOpenNativePair?: () => void;
  nativeDetail?: LinkDetailInfo | null;
};

/**
 * 「成员与链路」面板（桌面侧边栏）。
 * 每位成员一行：平台、链路 chip（直连/中继/预测直连/建链中）、候选类型与 RTT；
 * 点击展开看候选对详情。native-p2p 的端口预测、手动配对、中继状态将通过
 * LinkDetailInfo 的 pairType/engine/natProfile 字段填入同一界面。
 */
export default function LinkPanel({ me, peers, links, turnPeers, linkDetails, modeLabel, online, onSelfTest, selfTestBusy, selfTestResult, onOpenNativePair, nativeDetail }: Props) {
  const [expanded, setExpanded] = useState<string | null>(null);
  const everyone = (me ? [me, ...peers.filter((p) => p.id !== me.id)] : peers);
  const directCount = peers.filter((p) => p.id !== me?.id && links[p.id] === 'open').length;

  return (
    <section className="link-panel" aria-label="成员与链路">
      <header className="link-head">
        <h2>成员与链路</h2>
        <span>{everyone.length} 人{directCount > 0 ? ` · 直连 ${directCount}` : ''}</span>
      </header>

      <ul className="link-rows">
        {everyone.map((p) => {
          const isMe = !!me && p.id === me.id;
          const detail = linkDetails[p.id];
          const isOpen = expanded === p.id && !isMe;
          return (
            <li className="link-row-wrap" key={p.id}>
              <div className="link-row">
                {isMe ? (
                  <span className="link-row-main static">
                    <span className="avatar" style={{ background: p.color }} aria-hidden>
                      {p.name.slice(0, 1).toUpperCase()}
                    </span>
                    <span className="link-who">
                      <span className="link-name">{p.name}<em>（我）</em></span>
                      <span className="link-sub">
                        <PlatformIcon platform={p.platform} width={13} height={13} />
                        {PLATFORM_LABEL[p.platform || 'web'] || 'Web'}
                      </span>
                    </span>
                  </span>
                ) : (
                  <button
                    type="button"
                    className="link-row-main"
                    onClick={() => setExpanded(isOpen ? null : p.id)}
                    aria-expanded={isOpen}
                    title="查看链路详情"
                  >
                    <span className="avatar" style={{ background: p.color }} aria-hidden>
                      {p.name.slice(0, 1).toUpperCase()}
                    </span>
                    <span className="link-who">
                      <span className="link-name">{p.name}</span>
                      <span className="link-sub">
                        <PlatformIcon platform={p.platform} width={13} height={13} />
                        {PLATFORM_LABEL[p.platform || 'web'] || 'Web'}
                        {detail?.candidateType && <span className="link-sub-sep">·</span>}
                        {detail?.candidateType}
                        {detail?.rttMs != null && ` · ${detail.rttMs}ms`}
                      </span>
                    </span>
                    <span className={`link-expand-caret${isOpen ? ' open' : ''}`} aria-hidden>›</span>
                  </button>
                )}
                {turnPeers.includes(p.id) ? <span className="link-chip relay">TURN 中继</span> : linkChip(p, me, links[p.id], detail, online)}
              </div>
              {isOpen && (turnPeers.includes(p.id)
                ? <p className="link-detail-note">正在通过发送方选择的 TURN 服务器传输文件。</p>
                : <LinkDetailRows detail={detail} state={links[p.id]} online={online} />)}
            </li>
          );
        })}
        {everyone.length === 0 && <li className="link-empty">暂无成员</li>}
      </ul>

      {(onSelfTest || onOpenNativePair) && (
        <div className="link-actions">
          {onSelfTest && (
            <button type="button" className="selftest-btn" onClick={onSelfTest} disabled={selfTestBusy || !online}>
              <IconBolt width={14} height={14} />
              {selfTestBusy ? '检测中…' : '一键网络自检'}
            </button>
          )}
          {onOpenNativePair && (
            <button type="button" className="selftest-btn" onClick={onOpenNativePair} disabled={!online}>
              <IconLink width={14} height={14} />
              NativeP2P 配对
            </button>
          )}
        </div>
      )}
      {selfTestResult && (
        <dl className="link-detail selftest-box">
          <div className="link-detail-row">
            <dt>服务器连通</dt>
            <dd>{selfTestResult.latencyMs != null ? `${selfTestResult.latencyMs} ms` : '失败'}</dd>
          </div>
          <div className="link-detail-row">
            <dt>公网映射</dt>
            <dd>{selfTestResult.srflx[0] ? `${selfTestResult.srflx[0].address}:${selfTestResult.srflx[0].port}` : '无'}</dd>
          </div>
          {selfTestResult.source === 'native' ? (
            <div className="link-detail-row">
              <dt>探测方式</dt>
              <dd>NativeP2P{selfTestResult.elapsedMs != null ? ` · ${selfTestResult.elapsedMs}ms` : ''}</dd>
            </div>
          ) : (
            <div className="link-detail-row">
              <dt>候选构成</dt>
              <dd>本机 {selfTestResult.hostCount} · 中继 {selfTestResult.relayCount}</dd>
            </div>
          )}
          <p className="link-detail-note">{selfTestResult.natHint}</p>
        </dl>
      )}

      <footer className="engine-row" title="当前传输引擎">
        <IconShield width={15} height={15} />
        <span>{nativeDetail?.engine === 'native' ? 'NativeP2P 连通性已验证' : '浏览器 WebRTC'}</span>
        <span className="engine-mode">{online ? modeLabel : '连接中…'}</span>
      </footer>
    </section>
  );
}

function LinkDetailRows({ detail, state, online }: { detail?: LinkDetailInfo; state?: LinkState; online: boolean }) {
  const engineLabel = detail?.engine === 'native' ? 'NativeP2P 原生引擎' : '浏览器 WebRTC';
  const rows: Array<[string, string]> = [
    ['链路引擎', engineLabel],
    ['本地候选', detail ? candidateText(detail.candidateType, detail.protocol, detail.localPort) : '—'],
    ['远端候选', detail ? candidateText(detail.remoteCandidateType, detail.protocol, detail.remotePort) : '—'],
    ['往返时延 RTT', detail?.rttMs != null ? `${detail.rttMs} ms` : '—'],
    ['已发送', detail?.bytesSent != null ? formatBytes(detail.bytesSent) : '—'],
    ['已接收', detail?.bytesReceived != null ? formatBytes(detail.bytesReceived) : '—'],
  ];
  if (detail?.natProfile) rows.push(['NAT 画像', detail.natProfile]);
  if (detail?.pairType === 'predicted') rows.push(['配对方式', '端口预测命中']);
  if (detail?.pairType === 'manual') rows.push(['配对方式', '手动配对码']);
  return (
    <dl className="link-detail">
      {rows.map(([k, v]) => (
        <div className="link-detail-row" key={k}>
          <dt>{k}</dt>
          <dd>{v}</dd>
        </div>
      ))}
      {!online && <p className="link-detail-note">连接中断，详情为最后一次采样</p>}
      {online && state === 'open' && !detail && <p className="link-detail-note">统计采集中…</p>}
      {online && state !== 'open' && <p className="link-detail-note">直连尚未建立，当前经服务端通道传输</p>}
    </dl>
  );
}

function candidateText(type?: string, protocol?: string, port?: number): string {
  if (!type) return '—';
  return [type, protocol, port ? `端口 ${port}` : undefined].filter(Boolean).join(' · ');
}

function linkChip(peer: Peer, me: Peer | null, state: LinkState | undefined, detail: LinkDetailInfo | undefined, online: boolean) {
  if (me && peer.id === me.id) return <span className="link-chip self">本机</span>;
  if (!online) return <span className="link-chip idle">等待连接</span>;
  if (state === 'open') {
    if (detail?.pairType === 'predicted') return <span className="link-chip predicted">预测直连</span>;
    if (detail?.pairType === 'manual') return <span className="link-chip predicted">手动配对直连</span>;
    if (detail?.pairType === 'relay' || detail?.candidateType === 'relay') return <span className="link-chip relay">中继</span>;
    return <span className="link-chip direct">直连</span>;
  }
  if (state === 'connecting') return <span className="link-chip connecting">建链中</span>;
  return <span className="link-chip server">服务端通道</span>;
}
