import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';

const SEGMENT_BYTES = 512 * 1024;
const KEEP_SEGMENTS = 4;
const segmentName = /^connection-\d{13}-[a-f0-9]{12}-\d+\.jsonl$/;
const identifiers = new Set(['self', 'peer', 'transfer', 'attempt', 'descriptionId', 'pair']);
const fields = new Set((
  'link elapsedMs role direction kind stage trigger reason error code mode proxyMode effectiveProxy ' +
  'retry delayMs clean peers reachable supported liveFiles sent ok flow bytes sentBytes receivedBytes writtenBytes ackBytes ' +
  'signaling ice gathering connection localDescription remoteDescription policy ' +
  'candidateType protocol scope port relatedScope relatedPort tcpType server pending ' +
  'pairCount localCount remoteCount selected nominated state localType remoteType localScope remoteScope ' +
  'localProtocol remoteProtocol localPort remotePort requestsSent requestsReceived responsesSent responsesReceived rttMs ' +
  'channelState timeoutMs'
).split(' '));

function cleanFields(details) {
  const clean = {};
  if (!details || typeof details !== 'object' || Array.isArray(details)) return clean;
  for (const [key, value] of Object.entries(details)) {
    if (identifiers.has(key) && typeof value === 'string' && value.length > 0 && value.length <= 128) {
      clean[key] = createHash('sha256').update(value).digest('hex').slice(0, 16);
    } else if (fields.has(key) && (typeof value === 'boolean' || Number.isFinite(value))) {
      clean[key] = value;
    } else if (fields.has(key) && typeof value === 'string' && /^[a-z][a-z0-9_-]{0,63}$/i.test(value)) {
      clean[key] = value;
    }
  }
  return clean;
}

export function createDiagnosticLog(directory, version) {
  const run = randomBytes(6).toString('hex');
  const system = { version, platform: process.platform, arch: process.arch, os: os.release(),
    electron: process.versions.electron, chrome: process.versions.chrome, format: 1 };
  let segment;
  let segmentBytes = 0;
  let sequence = 0;
  let timer;
  let dropped = 0;
  let writeError;
  const pending = [];

  function line(event, details) {
    return JSON.stringify({ time: new Date().toISOString(), run, event, ...details }) + '\n';
  }

  function segments() {
    return fs.readdirSync(directory, { withFileTypes: true })
      .filter(entry => entry.isFile() && segmentName.test(entry.name))
      .map(entry => entry.name).sort();
  }

  function flush() {
    clearTimeout(timer);
    timer = undefined;
    if (!pending.length) return;
    try {
      const batch = pending.join('');
      const bytes = Buffer.byteLength(batch);
      if (!segment || segmentBytes + bytes > SEGMENT_BYTES || !fs.existsSync(segment)) {
        fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
        const name = ['connection', Date.now(), run, ++sequence].join('-') + '.jsonl';
        const next = path.join(directory, name);
        const header = line('app.session', system);
        fs.writeFileSync(next, header, { flag: 'wx', mode: 0o600 });
        segment = next;
        segmentBytes = Buffer.byteLength(header);
        for (const old of segments().slice(0, -KEEP_SEGMENTS)) {
          try { fs.unlinkSync(path.join(directory, old)); } catch { /* Another process may have rotated it. */ }
        }
      }
      fs.appendFileSync(segment, batch, { mode: 0o600 });
      segmentBytes += bytes;
      pending.length = 0;
      writeError = undefined;
    } catch (err) {
      // Keep a bounded in-memory tail available to export if the data volume is full.
      writeError = err.code || 'write-failed';
    }
  }

  function record(event, details) {
    if (typeof event !== 'string' || !/^(app|socket|room|rtc|transfer)\.[a-z-]{1,32}$/.test(event)) return;
    if (pending.length >= 128 && !writeError) flush();
    if (pending.length >= 256) { pending.shift(); dropped++; }
    pending.push(line(event, cleanFields(details)));
    if (!timer) timer = setTimeout(flush, 40);
  }

  function snapshot() {
    flush();
    const parts = [line('app.export', { ...system, dropped, writeError })];
    try {
      for (const name of segments().slice(-KEEP_SEGMENTS)) {
        try { parts.push(fs.readFileSync(path.join(directory, name), 'utf8')); }
        catch (err) { if (err.code !== 'ENOENT') throw err; }
      }
    } catch (err) {
      parts.push(line('app.log-read-error', { code: err.code || 'read-failed' }));
    }
    return parts.join('') + pending.join('');
  }

  return { record, flush, snapshot };
}
