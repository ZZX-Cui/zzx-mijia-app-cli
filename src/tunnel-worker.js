import { spawn } from 'node:child_process';
import { rename, rm, utimes, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { hubUrl, probeGeek } from './tunnel-targets.js';

const [directory, ip, binary] = process.argv.slice(2);
const tunnelId = basename(directory);
const lease = join(directory, 'lease');
const config = join(directory, 'quick.yml');
const controller = new AbortController();
const { signal } = controller;
const abort = () => controller.abort();
let handedOff = false;
process.once('SIGTERM', abort);
process.once('SIGINT', abort);
process.once('disconnect', () => { if (!handedOff) abort(); });

function connector() {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^TUNNEL_/i.test(key)));
  const child = spawn(binary, ['tunnel', '--config', config, '--no-autoupdate', '--loglevel', 'info',
    '--metrics', '127.0.0.1:0', '--grace-period', '2s', '--url', hubUrl(ip)], {
      env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
    });
  const state = { child, output: '', url: null, closed: false };
  const collect = chunk => {
    state.output = (state.output + chunk).slice(-16384);
    state.url ??= state.output.match(/\|\s+(https:\/\/[a-z0-9-]+\.trycloudflare\.com)\s+\|/)?.[1];
    state.metricsPort ??= state.output.match(/Starting metrics server on 127\.0\.0\.1:(\d{1,5})\/metrics/)?.[1];
  };
  child.stdout.on('data', collect);
  child.stderr.on('data', collect);
  child.once('error', error => { state.error = error; });
  state.done = new Promise(resolve => child.once('close', () => { state.closed = true; resolve(); }));
  return state;
}

async function heartbeat() {
  while (!signal.aborted) {
    const now = new Date();
    try { await utimes(lease, now, now); }
    catch { abort(); break; }
    await delay(500, undefined, { signal }).catch(() => {});
  }
}

async function edgeReady(port) {
  if (!port) return false;
  try {
    const response = await fetch(`http://127.0.0.1:${port}/ready`, { redirect: 'manual', signal: AbortSignal.timeout(1500) });
    await response.body?.cancel();
    return response.status === 200;
  } catch { return false; }
}

async function ready(connection, deadline) {
  while (Date.now() < deadline && !connection.closed) {
    signal.throwIfAborted();
    if (connection.url && await probeGeek(connection.url, 2600) && !connection.closed) {
      return { url: connection.url, status: 'running' };
    }
    await delay(500, undefined, { signal });
  }
  if (!connection.closed) {
    if (connection.url && await edgeReady(connection.metricsPort) && !connection.closed) {
      return { url: connection.url, status: 'public_unverified' };
    }
    throw new Error('等待 Cloudflare 连接就绪超时。请检查本机到 Cloudflare 的网络。');
  }
  if (connection.error) throw new Error(`无法启动 cloudflared（${connection.error.code}）。`);
  if (/\b429\b/.test(connection.output) && !connection.url) return null;
  throw new Error('cloudflared 已退出。请检查本机到 Cloudflare 的网络及客户端版本。');
}

function send(result) {
  return new Promise((resolve, reject) => {
    if (!process.connected) return reject(new Error('隧道启动命令已退出。'));
    process.send(result, error => error ? reject(error) : resolve());
  });
}

async function run() {
  const watch = heartbeat();
  let connection;
  try {
    await writeFile(config, '{}\n', { mode: 0o600 });
    const deadline = Date.now() + 34000;
    connection = connector();
    let endpoint = await ready(connection, deadline);
    if (!endpoint) {
      await delay(1500, undefined, { signal });
      connection = connector();
      endpoint = await ready(connection, deadline);
    }
    if (!endpoint) throw new Error('Cloudflare 暂时限制了新隧道的创建（429），请稍后再试。');
    signal.throwIfAborted();
    const result = { tunnelId, ip, port: 80, ...endpoint };
    const pending = join(directory, 'ready.json');
    await writeFile(pending, JSON.stringify(result), { mode: 0o600 });
    await rename(pending, join(directory, 'state.json'));
    handedOff = true;
    await send(result);
    if (process.connected) process.disconnect();
    await Promise.race([connection.done, watch]);
  } catch (error) {
    if (process.connected) await send({ error: error.message }).catch(() => {});
  } finally {
    abort();
    if (connection && !connection.closed) {
      connection.child.kill();
      await Promise.race([connection.done, delay(4000, undefined, { ref: false })]);
      if (!connection.closed) connection.child.kill('SIGKILL');
      await connection.done;
    }
    await watch;
    await rm(directory, { recursive: true, force: true });
    if (process.connected) process.disconnect();
  }
}

if (process.send && directory && ip && binary) await run();
