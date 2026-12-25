import { useEffect, useRef, useState } from 'react';
import type { Peer } from '@sendshuttle/shared';
import { copyText } from '../lib/env';
import { loadNativeConfig, saveNativeConfig, toManualPayload, type NativeConfig } from '../lib/nativeConfig';
import { IconCheck, IconCopy, IconX } from './icons';

const PRESET_HINTS: Record<string, string> = {
  custom: 'STUN 负责打洞探测与映射，TURN 在直连失败时中继兜底（需先有可达的 TURN 服务端）。',
  'manual-noserver': 'Cloudflare 单点 STUN、无预测、无中继——与手动码模式的默认行为一致，下方字段已锁定。',
};

type Props = {
  peers?: Peer[];
  incomingSignal?: { from: string; kind: 'native-offer' | 'native-answer'; code: string; ts: number } | null;
  onSendSignal?: (to: string, kind: 'native-offer' | 'native-answer', code: string) => boolean;
  onConsumeSignal?: () => void;
  onClose: () => void;
  /** 配对成功后把原生链路详情回填给侧边栏（result 为 p2p_peer 的结果 JSON） */
  onPaired: (result: any) => void;
};

type Phase = 'idle' | 'waiting-code' | 'waiting-paste' | 'waiting-peer' | 'done' | 'failed';

/**
 * NativeP2P 手动配对（无信令服务器）：本机生成 OFFER 码 -> 私下发给对方 ->
 * 对方导入生成 ANSWER 回发 -> 本机导入后建立原生加密通道并完成回显验证。
 * 配对码是 bearer 邀请（内含临时 PSK 与 ICE 凭据），只能通过可信私下通道交换。
 */
export default function NativePairSheet({ peers = [], incomingSignal, onSendSignal, onConsumeSignal, onClose, onPaired }: Props) {
  const [status, setStatus] = useState<{ available: boolean; version?: string; path?: string } | null>(null);
  const [role, setRole] = useState<'offer' | 'answer'>('offer');
  const [targetPeerId, setTargetPeerId] = useState(() => peers[0]?.id || '');
  const [sentToPeer, setSentToPeer] = useState('');
  const [phase, setPhase] = useState<Phase>('idle');
  const [codeOut, setCodeOut] = useState('');
  const [paste, setPaste] = useState('');
  const [logLines, setLogLines] = useState<string[]>([]);
  const [result, setResult] = useState<any>(null);
  const [error, setError] = useState('');
  const [copied, setCopied] = useState(false);
  const [config, setConfig] = useState<NativeConfig>(() => loadNativeConfig());
  const startedRef = useRef(false);
  const setCfg = (patch: Partial<NativeConfig>) => setConfig((c) => ({ ...c, ...patch }));

  useEffect(() => {
    if (!targetPeerId && peers.length > 0) setTargetPeerId(peers[0].id);
  }, [peers, targetPeerId]);

  useEffect(() => {
    if (!incomingSignal) return;
    if (incomingSignal.kind === 'native-offer' && role === 'answer') {
      setPaste(incomingSignal.code);
      setTargetPeerId(incomingSignal.from);
      onConsumeSignal?.();
    } else if (incomingSignal.kind === 'native-answer' && role === 'offer') {
      setPaste(incomingSignal.code);
      onConsumeSignal?.();
    }
  }, [incomingSignal, role, onConsumeSignal]);

  useEffect(() => {
    const api = window.lumenDesktop;
    void api?.nativeP2pStatus?.()
      .then((s) => setStatus(s))
      .catch(() => setStatus({ available: false }));

    const off = api?.onNativeEvent?.((payload: any) => {
      if (!payload) return;
      if (payload.type === 'code') {
        setCodeOut(String(payload.code || ''));
        setPhase(payload.role === 'offer' ? 'waiting-paste' : 'waiting-peer');
      } else if (payload.type === 'line') {
        const text = String(payload.text || '');
        if (text.trim()) setLogLines((prev) => [...prev.slice(-5), text.slice(0, 160)]);
      } else if (payload.type === 'done') {
        startedRef.current = false;
        const res = payload.result;
        setResult(res || null);
        if (res?.status === 'PASS') {
          setPhase('done');
          onPaired(res);
        } else {
          setPhase('failed');
          setError(res?.failure_reason || '配对未成功，请检查两端网络与 STUN 可达性后重试');
        }
      }
    });
    return () => {
      off?.();
      if (startedRef.current) void api?.nativeManualCancel?.().catch(() => undefined);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const active = phase === 'waiting-code' || phase === 'waiting-paste' || phase === 'waiting-peer';

  const start = async () => {
    const api = window.lumenDesktop;
    if (!api?.nativeManualStart) {
      setError('当前环境不支持 NativeP2P');
      return;
    }
    setError('');
    setResult(null);
    setCodeOut('');
    setPaste('');
    setLogLines([]);
    setPhase(role === 'offer' ? 'waiting-code' : 'waiting-paste');
    try {
      const payload = toManualPayload(config);
      saveNativeConfig(config);
      startedRef.current = true;
      await api.nativeManualStart(role, payload);
    } catch (err) {
      startedRef.current = false;
      setPhase('failed');
      setError(err instanceof Error ? err.message : '启动配对失败');
    }
  };

  const submit = async () => {
    const api = window.lumenDesktop;
    if (!api?.nativeManualSubmit || !paste.trim()) return;
    setError('');
    try {
      await api.nativeManualSubmit(paste);
      setPaste('');
      setPhase('waiting-peer');
    } catch (err) {
      setError(err instanceof Error ? err.message : '提交配对码失败');
    }
  };

  const cancel = async () => {
    try {
      await window.lumenDesktop?.nativeManualCancel?.();
    } catch { /* ignore */ }
    startedRef.current = false;
    setPhase('idle');
    setCodeOut('');
    setPaste('');
    setLogLines([]);
  };

  const copyCode = async () => {
    try {
      await copyText(codeOut);
      setCopied(true);
      setTimeout(() => setCopied(false), 1600);
    } catch (err) {
      setError(err instanceof Error ? err.message : '复制失败，请手动全选复制');
    }
  };

  return (
    <div className="sheet-mask" onClick={onClose}>
      <div className="sheet settings-sheet" onClick={(e) => e.stopPropagation()} role="dialog" aria-label="NativeP2P 手动配对">
        <div className="sheet-grab" />
        <button className="sheet-close" onClick={onClose} aria-label="关闭">
          <IconX />
        </button>

        <h2>NativeP2P 手动配对</h2>
        <p className="sheet-sub">无需信令服务器：双方交换一次性连接码后建立原生加密通道并验证连通性</p>

        <div className="set-body">
          <section className="set-section">
            <h3>组件状态</h3>
            {status === null ? (
              <p className="field-hint">正在检测…</p>
            ) : status.available ? (
              <p className="native-status ok">已就绪 · {status.version || 'NativeP2P'}</p>
            ) : (
              <p className="native-status">未找到 NativeP2P 组件（打包版应随附；开发版可用环境变量 SENDSHUTTLE_NATIVE_P2P_BIN 指定 p2p_peer 路径）</p>
            )}
          </section>

          <section className="set-section">
            <h3>我的角色</h3>
            <div className="seg-control" role="group" aria-label="配对角色">
              <button type="button" className={role === 'offer' ? 'active' : ''} onClick={() => setRole('offer')} disabled={active} aria-pressed={role === 'offer'}>
                生成连接码
              </button>
              <button type="button" className={role === 'answer' ? 'active' : ''} onClick={() => setRole('answer')} disabled={active} aria-pressed={role === 'answer'}>
                导入连接码
              </button>
            </div>
            <p className="field-hint" style={{ marginTop: 8 }}>
              {role === 'offer' ? '先生成连接码私下发给对方，等对方回发回应码后再粘贴回来。' : '把对方发来的完整连接码粘贴到下方，生成回应码再发回去。'}
            </p>
          </section>

          <section className="set-section">
            <h3>打洞与中继配置</h3>
            <label className="field">
              <span className="field-label">预置方案</span>
              <select className="input" value={config.preset} disabled={active} onChange={(e) => setCfg({ preset: e.target.value })}>
                <option value="custom">自定义（手动配置下方参数）</option>
                <option value="manual-noserver">manual-noserver · 手动码 + Cloudflare STUN</option>
                <option value="free-direct" disabled>free-direct · 信令模式专用</option>
                <option value="free-direct-norelay" disabled>free-direct-norelay · 信令模式专用</option>
                <option value="privacy-own" disabled>privacy-own · 信令模式专用</option>
                <option value="relay-required" disabled>relay-required · 信令模式专用</option>
                <option value="aggressive-punch" disabled>aggressive-punch · 信令模式专用</option>
                <option value="public-beta" disabled>public-beta · 信令模式专用</option>
                <option value="lan-only" disabled>lan-only · 信令模式专用</option>
              </select>
              <span className="field-hint">{PRESET_HINTS[config.preset] || '预置参数由所选方案决定；手动配对包含的方案外，其余预置要在信令模式下使用。'}</span>
            </label>

            <details style={{ marginTop: 12 }}>
              <summary className="field-label" style={{ cursor: 'pointer', userSelect: 'none' }}>
                高级打洞配置（STUN / TURN / 预测与超时）
              </summary>
              <fieldset className="set-fieldset" disabled={active || config.preset === 'manual-noserver'} style={{ marginTop: 12 }}>
              <label className="field">
                <span className="field-label">STUN 服务器（每行一个，最多 8 个）</span>
                <textarea
                  className="input native-code"
                  value={config.stunText}
                  onChange={(e) => setCfg({ stunText: e.target.value })}
                  placeholder={'stun.cloudflare.com:3478\nstun.l.google.com:19302'}
                  rows={3}
                  autoCorrect="off"
                  autoCapitalize="none"
                  spellCheck={false}
                />
                <span className="field-hint">用于获取公网映射地址（打洞探测）。自检时取第一行。</span>
              </label>

              <label className="field">
                <span className="field-label">TURN 中继服务器（可选，每行一个）</span>
                <textarea
                  className="input native-code"
                  value={config.turnText}
                  onChange={(e) => setCfg({ turnText: e.target.value })}
                  placeholder="turn.example.com:3478"
                  rows={2}
                  autoCorrect="off"
                  autoCapitalize="none"
                  spellCheck={false}
                />
                <span className="field-hint">此处仅测试 NativeP2P 配对。传文件时，请在直连失败的文件卡片上选择「使用 TURN 中继」。</span>
              </label>

              <div className="native-grid">
                <label className="field">
                  <span className="field-label">TURN 用户名</span>
                  <input className="input" value={config.turnUser} onChange={(e) => setCfg({ turnUser: e.target.value })} placeholder="可选" autoCapitalize="none" autoCorrect="off" spellCheck={false} />
                </label>
                <label className="field">
                  <span className="field-label">TURN 密码</span>
                  <input className="input" type="password" value={config.turnPass} onChange={(e) => setCfg({ turnPass: e.target.value })} placeholder="可选" autoComplete="off" />
                </label>
              </div>

              <label className="set-switch-row">
                <span>强制中继（relay-only）<small>只允许中继候选配对，禁用直连与预测</small></span>
                <span className="switch">
                  <input type="checkbox" checked={config.relayOnly} onChange={(e) => setCfg({ relayOnly: e.target.checked })} />
                </span>
              </label>

              <label className="field">
                <span className="field-label">ICE 模式</span>
                <span className="seg-control" role="group" aria-label="ICE 模式">
                  <button type="button" className={config.mode === 'lite' ? 'active' : ''} onClick={() => setCfg({ mode: 'lite' })} aria-pressed={config.mode === 'lite'}>lite（普通 ICE）</button>
                  <button type="button" className={config.mode === 'full' ? 'active' : ''} onClick={() => setCfg({ mode: 'full' })} aria-pressed={config.mode === 'full'}>full（采样 + 预测）</button>
                </span>
                <span className="field-hint">full 会用同 socket 向多个 STUN 采样并做受限端口预测，至少需要 3 个 STUN 端点；手动配对通常用 lite。</span>
              </label>

              {config.mode === 'full' && (
                <div className="native-grid">
                  <label className="field">
                    <span className="field-label">线性预测预算（1-50）</span>
                    <input className="input" type="number" min={1} max={50} value={config.linearBudget} onChange={(e) => setCfg({ linearBudget: e.target.value })} placeholder="默认" />
                  </label>
                  <label className="field">
                    <span className="field-label">随机预测预算（1-100）</span>
                    <input className="input" type="number" min={1} max={100} value={config.randomBudget} onChange={(e) => setCfg({ randomBudget: e.target.value })} placeholder="默认" />
                  </label>
                </div>
              )}

              <label className="field">
                <span className="field-label">绑定地址（可选）</span>
                <input className="input" value={config.bind} onChange={(e) => setCfg({ bind: e.target.value })} placeholder="留空自动（0.0.0.0）；双栈填 ::" autoCapitalize="none" autoCorrect="off" spellCheck={false} />
              </label>

              <div className="native-grid">
                <label className="field">
                  <span className="field-label">配对等待（秒）</span>
                  <input className="input" type="number" min={15} max={1800} value={config.pairingTimeout} onChange={(e) => setCfg({ pairingTimeout: e.target.value })} />
                </label>
                <label className="field">
                  <span className="field-label">候选收集（秒）</span>
                  <input className="input" type="number" min={1} max={60} value={config.gatherTimeout} onChange={(e) => setCfg({ gatherTimeout: e.target.value })} />
                </label>
                <label className="field">
                  <span className="field-label">连接窗口（秒）</span>
                  <input className="input" type="number" min={3} max={300} value={config.timeout} onChange={(e) => setCfg({ timeout: e.target.value })} />
                </label>
                <label className="field">
                  <span className="field-label">加密回显轮数（仅发起方）</span>
                  <input className="input" type="number" min={1} max={1000} value={config.rounds} onChange={(e) => setCfg({ rounds: e.target.value })} />
                </label>
              </div>
              </fieldset>
            </details>
          </section>

          {!active && phase !== 'done' && (
            <button type="button" className="btn primary" onClick={() => void start()} disabled={!status?.available}>
              {role === 'offer' ? '开始生成连接码' : '开始导入连接码'}
            </button>
          )}

          {codeOut && (
            <section className="set-section">
              <h3>{role === 'offer' ? '你的连接码（发给对方）' : '你的回应码（发回给对方）'}</h3>
              <textarea className="input native-code" readOnly value={codeOut} rows={6} aria-label="配对码" />
              <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 10 }}>
                <button type="button" className="link-btn" onClick={() => void copyCode()}>
                  {copied ? <><IconCheck width={13} height={13} /> 已复制</> : <><IconCopy width={13} height={13} /> 复制配对码</>}
                </button>
                {peers.length > 0 && onSendSignal && (
                  <>
                    {peers.length > 1 && (
                      <select
                        className="input"
                        style={{ width: 'auto', padding: '4px 8px', fontSize: 12 }}
                        value={targetPeerId}
                        onChange={(e) => setTargetPeerId(e.target.value)}
                      >
                        {peers.map((p) => (
                          <option key={p.id} value={p.id}>{p.name}</option>
                        ))}
                      </select>
                    )}
                    <button
                      type="button"
                      className="link-btn"
                      onClick={() => {
                        const peer = peers.find((p) => p.id === targetPeerId) || peers[0];
                        if (!peer) return;
                        const ok = onSendSignal(peer.id, role === 'offer' ? 'native-offer' : 'native-answer', codeOut);
                        if (ok) {
                          setSentToPeer(peer.name);
                          window.setTimeout(() => setSentToPeer(''), 2500);
                        }
                      }}
                    >
                      {sentToPeer ? `已发送给 ${sentToPeer}` : `通过房间发送给 ${peers.find((p) => p.id === targetPeerId)?.name || peers[0].name}`}
                    </button>
                  </>
                )}
              </div>
            </section>
          )}

          {phase === 'waiting-paste' && (
            <section className="set-section">
              <h3>{role === 'offer' ? '粘贴对方的回应码' : '粘贴对方的连接码'}</h3>
              <textarea
                className="input native-code"
                value={paste}
                onChange={(e) => setPaste(e.target.value)}
                autoCorrect="off"
                autoCapitalize="none"
                spellCheck={false}
                placeholder={role === 'offer' ? '粘贴完整的 ANSWER 块…' : '粘贴完整的 OFFER 块…'}
                rows={6}
                aria-label="对方配对码"
              />
              <button type="button" className="btn primary" onClick={() => void submit()} disabled={!paste.trim()}>
                提交配对码
              </button>
            </section>
          )}

          {phase === 'waiting-code' && <p className="field-hint">正在收集 ICE 候选，连接码生成后会显示在这里…</p>}
          {phase === 'waiting-peer' && (
            <p className="field-hint">
              {role === 'answer' && codeOut
                ? '已生成你的回应码：请先复制上方回应码发回给发起方，再保持窗口打开等待完成加密握手…'
                : '已提交，正在等待对方上线并完成加密握手（双方程序都需保持运行）…'}
            </p>
          )}

          {phase === 'done' && result && (
            <section className="set-section">
              <h3>配对结果</h3>
              <dl className="link-detail selftest-box" style={{ margin: 0 }}>
                <div className="link-detail-row"><dt>状态</dt><dd>PASS · 路径 {String(result.path || 'direct')}</dd></div>
                <div className="link-detail-row"><dt>加密回显</dt><dd>{String(result.echo_verified ?? '-')} / {String(result.peer_ping_unique ?? '-')} 轮</dd></div>
                <div className="link-detail-row"><dt>收尾握手</dt><dd>{result.completion_handshake ? '完成' : '-'}</dd></div>
                <div className="link-detail-row"><dt>加密</dt><dd>{String(result.encrypted_data || 'AES-256-GCM')}</dd></div>
              </dl>
              <p className="field-hint" style={{ marginTop: 8 }}>原生通道已验证连通。文件传输仍走当前房间通道，原生文件协议接入中（见链路面板引擎状态）。</p>
            </section>
          )}

          {logLines.length > 0 && (
            <pre className="native-log" aria-label="配对日志">
              {logLines.join('\n')}
            </pre>
          )}

          {error && <div className="notice danger">{error}</div>}

          <div className="sheet-actions set-actions">
            {active && (
              <button type="button" className="btn ghost" onClick={() => void cancel()}>
                取消配对
              </button>
            )}
            <button type="button" className="btn primary" onClick={onClose}>
              {phase === 'done' ? '完成' : '关闭'}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
