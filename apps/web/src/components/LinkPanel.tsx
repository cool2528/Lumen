import { useState } from 'react';
import { formatBytes, type Peer } from '@sendshuttle/shared';
import { PLATFORM_LABEL } from '../lib/env';
import type { LinkDetailInfo, LinkState } from '../lib/useSendShuttle';
import { PlatformIcon, IconShield, IconBolt, IconLink } from './icons';
import type { SelfTestResult } from '../lib/selftest';
import type { NetworkMetrics } from '../lib/networkMetrics';

type Props = {
  me: Peer | null;
  peers: Peer[];
  links: Record<string, LinkState>;
  turnPeers: string[];
  /** 当前优先文件通道，浏览器还可显示所选 ICE 候选对的统计数据。 */
  linkDetails: Record<string, LinkDetailInfo>;
  metrics: ReturnType<NetworkMetrics['snapshot']>;
  onReconnect?: (id: string) => void;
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
 * 默认展示成员和直传状态，点击成员查看协议和诊断信息。
 */
export default function LinkPanel({ me, peers, links, turnPeers, linkDetails, metrics, onReconnect, modeLabel, online, onSelfTest, selfTestBusy, selfTestResult, onOpenNativePair, nativeDetail }: Props) {
  const [expanded, setExpanded] = useState<string | null>(null);
  const everyone = (me ? [me, ...peers.filter((p) => p.id !== me.id)] : peers);
  const directCount = peers.filter((p) => p.id !== me?.id && links[p.id] === 'open').length;
  const hasTailnet = peers.some(p => links[p.id] === 'open' && (linkDetails[p.id]?.engine === 'tailscale' || linkDetails[p.id]?.pairType === 'relay'));
  const engines = [...new Set(everyone.filter(p => p.id !== me?.id && links[p.id] === 'open')
    .map(p => engineName(linkDetails[p.id])))];

  return (
    <section className="link-panel" aria-label="房间成员">
      <header className="link-head">
        <h2>房间成员</h2>
        <span>{everyone.length} 人{directCount > 0 ? ` · ${hasTailnet ? '已连接' : '直连'} ${directCount}` : ''}</span>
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
                    title="查看连接详情"
                  >
                    <span className="avatar" style={{ background: p.color }} aria-hidden>
                      {p.name.slice(0, 1).toUpperCase()}
                    </span>
                    <span className="link-who">
                      <span className="link-name">{p.name}</span>
                      <span className="link-sub">
                        <PlatformIcon platform={p.platform} width={13} height={13} />
                        {PLATFORM_LABEL[p.platform || 'web'] || 'Web'}
                      </span>
                    </span>
                    <span className={`link-expand-caret${isOpen ? ' open' : ''}`} aria-hidden>›</span>
                  </button>
                )}
                {turnPeers.includes(p.id) ? <span className="link-chip relay" title="TURN 中继">中继中</span> : linkChip(p, me, links[p.id], detail, online)}
              </div>
              {isOpen && (turnPeers.includes(p.id)
                ? <p className="link-detail-note">正在通过发送方选择的 TURN 服务器传输文件。</p>
                : <LinkDetailRows detail={detail} state={links[p.id]} online={online} receiveLimit={p.receiveLimit} />)}
              {isOpen && online && onReconnect && links[p.id] === 'closed' && !turnPeers.includes(p.id) &&
                <button className="link-btn" type="button" onClick={() => onReconnect(p.id)}>重新建立直连</button>}
            </li>
          );
        })}
        {everyone.length === 0 && <li className="link-empty">暂无成员</li>}
      </ul>

      {(metrics.attempts > 0 || metrics.relayPercent != null) && (
        <details className="network-metrics">
          <summary>本次发送{metrics.successPercent != null && ` · ${hasTailnet || metrics.tailnet || metrics.relayed ? '连接' : '直连'}成功率 ${metrics.successPercent}%`}</summary>
          <dl className="link-detail">
            <div className="link-detail-row"><dt>连接成功 / 尝试</dt><dd>{metrics.opened} / {metrics.attempts}</dd></div>
            {!!metrics.tailnet && <div className="link-detail-row"><dt>专网送达 · 单独统计</dt><dd>{metrics.tailnet}</dd></div>}
            {metrics.meanWaitMs != null && <div className="link-detail-row"><dt>平均连接等待</dt><dd>{metrics.meanWaitMs} ms</dd></div>}
            {!!metrics.failures.unavailable && <div className="link-detail-row"><dt>直连不可用</dt><dd>{metrics.failures.unavailable} 次</dd></div>}
            {!!metrics.failures.denied && <div className="link-detail-row"><dt>配对未完成</dt><dd>{metrics.failures.denied} 次</dd></div>}
            {metrics.relayPercent != null && <>
              <div className="link-detail-row"><dt>直连 / 转发送达</dt><dd>{metrics.direct} / {metrics.relayed}</dd></div>
              <div className="link-detail-row"><dt>转发占比{metrics.tailnet ? '（不含专网）' : ''}</dt><dd>{metrics.relayPercent}%</dd></div>
            </>}
            <p className="link-detail-note">按本次入房后每次发送的收件人计数。转发包括 TURN 和实时转发，只统计已确认送达的文件。</p>
          </dl>
        </details>
      )}

      {(onSelfTest || onOpenNativePair) && (
        <details className="settings-more">
          <summary>连接工具</summary>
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
                手动配对
              </button>
            )}
          </div>
        </details>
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

      <footer className="engine-row" title={engines.join(' · ')}>
        <IconShield width={15} height={15} />
        <span>{nativeDetail?.engine === 'native' ? '手动配对已验证' : modeLabel === 'Tailscale' ? '通过专网发送' : '文件优先直传'}</span>
        <span className="engine-mode">{online ? modeLabel : '连接中…'}</span>
      </footer>
    </section>
  );
}

function engineName(detail?: LinkDetailInfo): string {
  if (detail?.engine === 'room') return '房间加密转发';
  if (detail?.engine === 'akkio') return 'EasyTier · Akkio 公共中转';
  if (detail?.engine === 'easytier') return detail.assisted ? 'EasyTier · 辅助打洞直连' : 'EasyTier';
  if (detail?.engine === 'tailscale') return 'Tailscale（可能经中继）';
  if (detail?.engine === 'native-quic') return 'NativeP2P QUIC';
  if (detail?.engine === 'native-rtc') return '原生 WebRTC';
  if (detail?.engine === 'native') return 'NativeP2P 手动配对';
  return '浏览器 WebRTC';
}

function LinkDetailRows({ detail, state, online, receiveLimit }: { detail?: LinkDetailInfo; state?: LinkState; online: boolean; receiveLimit?: number }) {
  const engineLabel = engineName(detail);
  const rows: Array<[string, string]> = [
    ['链路引擎', engineLabel],
    ['本地候选', detail ? candidateText(detail.candidateType, detail.protocol, detail.localPort) : '—'],
    ['远端候选', detail ? candidateText(detail.remoteCandidateType, detail.protocol, detail.remotePort) : '—'],
    ['往返时延 RTT', detail?.rttMs != null ? `${detail.rttMs} ms` : '—'],
    ['已发送', detail?.bytesSent != null ? formatBytes(detail.bytesSent) : '—'],
    ['已接收', detail?.bytesReceived != null ? formatBytes(detail.bytesReceived) : '—'],
  ];
  if (detail?.protocol) rows.splice(1, 0, ['传输协议', detail.protocol]);
  if (receiveLimit != null) rows.unshift(['单个文件接收上限', formatBytes(receiveLimit)]);
  if (detail?.family) rows.splice(2, 0, ['连接地址族', `IPv${detail.family}`]);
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
      {online && state !== 'open' && <p className="link-detail-note">直连尚未建立，聊天仍可使用。文件转发需手动选择。</p>}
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
    if (detail?.engine === 'tailscale') return <span className="link-chip direct" title={engineName(detail)}>专网</span>;
    if (detail?.pairType === 'relay' || detail?.candidateType === 'relay') return <span className="link-chip relay">中继</span>;
    return <span className="link-chip direct" title={engineName(detail)}>可直传</span>;
  }
  if (state === 'connecting') return <span className="link-chip connecting">连接中</span>;
  return <span className="link-chip server">在线</span>;
}
