import { execFile } from 'node:child_process';
import { isIPv4 } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);

function isTailnetIPv4(address) {
  if (!isIPv4(address)) return false;
  const [first, second] = address.split('.').map(Number);
  return first === 100 && second >= 64 && second <= 127;
}

export async function findTailnetAddress() {
  const candidates = new Set();
  for (const [name, list] of Object.entries(os.networkInterfaces())) {
    const addresses = list || [];
    const ips = addresses.filter(({ address, internal }) => !internal && isTailnetIPv4(address));
    if (ips.length && (/^tailscale(?:\d+|[ -]|$)/i.test(name) ||
      addresses.some(({ address }) => address.toLowerCase().startsWith('fd7a:115c:a1e0:')))) {
      return ips[0].address;
    }
    for (const { address } of ips) candidates.add(address);
  }
  if (!candidates.size) return null;

  // macOS can report a generic utun interface name. Confirm that the CLI owns its address.
  const binaries = ['tailscale'];
  if (process.platform === 'darwin') binaries.push('/Applications/Tailscale.app/Contents/MacOS/Tailscale');
  if (process.platform === 'win32' && process.env.ProgramFiles) {
    binaries.push(path.join(process.env.ProgramFiles, 'Tailscale', 'tailscale.exe'));
  }
  for (const executable of binaries) {
    try {
      const { stdout } = await run(executable, ['ip', '-4'], {
        env: { ...process.env, TERM: 'dumb' }, timeout: 1500, maxBuffer: 4096, windowsHide: true,
      });
      const address = stdout.trim();
      if (candidates.has(address)) return address;
    } catch { /* Tailscale may be stopped or absent from PATH. */ }
  }
  return null;
}
