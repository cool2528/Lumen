export type TurnConfig = { address: string; username: string; password: string };

export function nativeTurnServer(server: RTCIceServer) {
  const urls = (Array.isArray(server.urls) ? server.urls : [server.urls]).filter(url =>
    /^turn:(?:[a-z0-9.-]+|\[[\da-f:]+\])(?::\d{1,5})?(?:\?transport=udp)?$/i.test(url)).slice(0, 2);
  if (!urls.length || !server.username || typeof server.credential !== 'string' || !server.credential) return;
  return { urls, username: server.username, credential: server.credential };
}

/** 标准 TURN URI 或控制台给出的主机和端口。凭据始终与地址分开处理。 */
export function turnServer({ address, username, password }: TurnConfig): RTCIceServer {
  const input = address.trim();
  const match = /^(?:(turns?):)?(\[[a-f\d:.]+\]|[a-z\d.-]+)(?::(\d{1,5}))?(?:\?transport=(tcp|udp))?$/i.exec(input);
  if (!match || input.length > 300) throw new Error('请填写 TURN 地址，例如 turn:example.com:3478');
  const scheme = match[1]?.toLowerCase() || 'turn';
  const host = match[2].toLowerCase();
  const port = match[3] ? Number(match[3]) : scheme === 'turns' ? 5349 : 3478;
  const transport = match[4]?.toLowerCase();
  if (port < 1 || port > 65535) throw new Error('TURN 端口应在 1 到 65535 之间');
  if (scheme === 'turns' && transport === 'udp') throw new Error('加密 TURN 地址请使用 TCP');
  if (!username.trim() || !password.trim()) throw new Error('请输入 TURN 用户名和密码');
  const base = `${scheme}:${host}:${port}?transport=`;
  const protocols = transport ? [transport] : scheme === 'turns' ? ['tcp'] : ['udp', 'tcp'];
  return { urls: protocols.map(protocol => base + protocol), username: username.trim(), credential: password };
}
