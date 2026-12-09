import { fork } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, rename, rm, stat, unlink, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { configDirectory } from './account.js';
import { cloudflared } from './cloudflared.js';
import { discoverHubs, hubUrl, isLocalTarget, probeGeek } from './tunnel-targets.js';

const idPattern = '^tunnel-[A-Za-z0-9]{6}$';
const validId = new RegExp(idPattern);
const live = ['running', 'public_unverified'];
const tunnelId = { type: 'string', pattern: idPattern };
const worker = fileURLToPath(new URL('./tunnel-worker.js', import.meta.url));
const root = () => join(configDirectory(), 'tunnels');
const tool = (description, properties = {}, readOnlyHint = false) => ({
  description,
  inputSchema: { type: 'object', properties, required: Object.keys(properties), additionalProperties: false },
  annotations: { readOnlyHint },
});

export const tunnelSchemas = {
  'tunnel.discover': tool('已登录时先从米家设备清单识别中枢并读取其 MIoT IP 属性，再验证局域网可达性；缺少可验证 IP 时扫描本机局域网。返回数量、IP 与来源。用户说“帮我开一个中枢网关的内网穿透”时先调用此工具，列出结果并等用户选择，即使只有一台。', {}, true),
  'tunnel.start': tool('为用户已选中的中枢 IP 创建 Cloudflare Quick Tunnel，返回公网 HTTPS 链接和关闭用的 tunnelId。status 为 public_unverified 时，已连接 Cloudflare，但本机尚未验证公网首页。登录网页需要米家极客版登录码。', {
    ip: { type: 'string', minLength: 7, maxLength: 15, description: '用户选中的局域网 IPv4 地址。' },
  }),
  'tunnel.status': tool('查询本机项目已创建的 Quick Tunnel、公网链接及当前可访问状态。', {}, true),
  'tunnel.stop': tool('关闭指定的 Quick Tunnel。使用 tunnel.start 或 tunnel.status 返回的 tunnelId。', { tunnelId }),
};

async function ifExists(operation) {
  try { return await operation; }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
}

async function sessions(directory) {
  const entries = await ifExists(readdir(directory, { withFileTypes: true })) ?? [];
  const records = await Promise.all(entries.filter(entry => entry.isDirectory() && validId.test(entry.name)).map(async entry => {
    const path = join(directory, entry.name);
    const [state, lease] = await Promise.all([
      ifExists(readFile(join(path, 'state.json'), 'utf8')),
      ifExists(stat(join(path, 'lease'))),
    ]);
    if (!state) return null;
    const session = JSON.parse(state);
    if (!lease) return { ...session, status: 'stopping' };
    if (Date.now() - lease.mtimeMs > 15000) return { ...session, status: 'inactive' };
    return session;
  }));
  return records.filter(Boolean);
}

async function withReachability(session) {
  if (!live.includes(session.status)) return session;
  if (await probeGeek(session.url, 3000)) return { ...session, status: 'running' };
  return { ...session, status: session.status === 'running' ? 'unreachable' : session.status };
}

async function launch(directory, ip, binary) {
  const child = fork(worker, [directory, ip, binary], {
    detached: true, windowsHide: true, execArgv: [], stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
  });
  let timer;
  try {
    return await new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('exit', () => reject(new Error('隧道启动进程已退出。')));
      child.once('message', result => result.error ? reject(new Error(result.error)) : resolve(result));
      timer = setTimeout(() => reject(new Error('等待公网隧道就绪超时。')), 41000);
    });
  } catch (error) {
    await ifExists(unlink(join(directory, 'lease')));
    if (!child.pid) await rm(directory, { recursive: true, force: true });
    throw error;
  } finally {
    clearTimeout(timer);
    child.unref();
    child.channel?.unref();
  }
}

async function start({ ip }) {
  if (!isLocalTarget(ip)) throw new Error('请选择本机直连局域网中的中枢 IPv4 地址。');
  if (!await probeGeek(hubUrl(ip))) throw new Error('该 IP 的 80 端口未返回米家自动化极客版页面，请重新发现中枢。');

  const directory = root();
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const existing = (await sessions(directory)).find(session => session.ip === ip && (session.status === 'starting' || live.includes(session.status)));
  if (existing) return withReachability(existing);

  const binary = await cloudflared(directory);
  if (!isLocalTarget(ip) || !await probeGeek(hubUrl(ip))) throw new Error('中枢在启动前变得不可达，请重新发现并选择。');
  const sessionDirectory = await mkdtemp(join(directory, 'tunnel-'));
  try {
    await writeFile(join(sessionDirectory, 'lease'), '', { mode: 0o600 });
    const state = { tunnelId: basename(sessionDirectory), ip, port: 80, status: 'starting' };
    const pending = join(sessionDirectory, 'starting.json');
    await writeFile(pending, JSON.stringify(state), { mode: 0o600 });
    await rename(pending, join(sessionDirectory, 'state.json'));
  } catch (error) {
    await rm(sessionDirectory, { recursive: true, force: true });
    throw error;
  }
  return launch(sessionDirectory, ip, binary);
}

async function stop({ tunnelId }) {
  if (!validId.test(tunnelId)) throw new Error('请选择有效的 tunnelId。');
  const path = join(root(), tunnelId);
  await ifExists(unlink(join(path, 'lease')));
  const deadline = Date.now() + 6500;
  while (await ifExists(stat(path))) {
    if (Date.now() >= deadline) return { tunnelId, status: 'stop_unconfirmed' };
    await delay(200);
  }
  return { tunnelId, status: 'stopped' };
}

export const tunnelTools = {
  'tunnel.discover': account => discoverHubs(account),
  'tunnel.start': start,
  'tunnel.status': async () => ({ tunnels: await Promise.all((await sessions(root())).map(withReachability)) }),
  'tunnel.stop': stop,
};
