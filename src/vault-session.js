import { fork } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { lstat, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import { dirname, join } from 'node:path';

export const sessionLifetime = 12 * 60 * 60 * 1000;

export class VaultLockedError extends Error {
  constructor() {
    super('账号凭证已锁定。请先在本机解锁凭证库。');
    this.code = 'VAULT_LOCKED';
  }
}

// The private rendezvous file contains a random IPC capability, never a
// passphrase or a decryption key. The endpoint name does not expose it.
export function endpoint(token) {
  const suffix = createHash('sha256').update(token).digest('hex').slice(0, 32);
  // CLI and MCP may have different TMPDIR values. Keep Unix paths short
  // enough for sockaddr_un and create the random directory owner-only.
  return process.platform === 'win32'
    ? '\\\\.\\pipe\\mivibe-' + suffix
    : join('/tmp', 'mv-' + suffix, 'ipc');
}

export async function sessionToken(authFile) {
  try {
    const token = await readFile(authFile + '.session', 'utf8');
    if (/^[a-f0-9]{64}$/.test(token)) return token;
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}

async function rpc(token, action, payload) {
  const socketPath = endpoint(token);
  if (process.platform !== 'win32') {
    const dir = await lstat(dirname(socketPath)).catch(() => undefined);
    if (!dir?.isDirectory() || dir.uid !== process.getuid() || (dir.mode & 0o077)) throw new VaultLockedError();
  }
  return new Promise((resolve, reject) => {
    const fail = () => reject(new VaultLockedError());
    const req = request({
      socketPath, agent: false, method: 'POST', path: '/' + action,
      headers: { authorization: token }, timeout: 5000
    }, response => {
      let body = '';
      response.setEncoding('utf8');
      response.on('data', chunk => { body += chunk; });
      response.on('error', fail);
      response.on('end', () => {
        if (response.statusCode === 500) return reject(new Error('本机凭证读写失败，请核对凭证文件。'));
        if (response.statusCode !== 200) return fail();
        try { resolve(JSON.parse(body).result); } catch { fail(); }
      });
    });
    req.on('error', fail);
    req.on('timeout', () => req.destroy());
    req.end(JSON.stringify(payload ?? {}));
  });
}

export async function connectSession(authFile) {
  const token = await sessionToken(authFile);
  if (!token) return;
  let expiresAt;
  try { expiresAt = await rpc(token, 'status'); }
  catch (error) {
    if (error.code === 'VAULT_LOCKED') return;
    throw error;
  }
  if (!Number.isSafeInteger(expiresAt) || expiresAt <= Date.now()) return;
  const operate = (action, path, value) => {
    if (Date.now() >= expiresAt || (path !== authFile && path !== authFile + '.pending')) {
      throw new VaultLockedError();
    }
    return rpc(token, action, { pending: path !== authFile, value });
  };
  return { mode: 'encrypted', expiresAt, store: {
    read: path => operate('read', path),
    write: (path, value) => operate('write', path, value),
    remove: path => operate('remove', path)
  } };
}

export async function stopSession(authFile) {
  const token = await sessionToken(authFile);
  if (!token) return;
  // Revoke access even if the worker has already exited.
  await unlink(authFile + '.session').catch(error => { if (error.code !== 'ENOENT') throw error; });
  await rpc(token, 'lock').catch(() => {});
}

export async function startSession(authFile, keys) {
  const token = randomBytes(32).toString('hex');
  const child = fork(new URL('./vault-worker.js', import.meta.url), [], {
    detached: true, windowsHide: true, execArgv: [], serialization: 'advanced',
    stdio: ['ignore', 'ignore', 'ignore', 'ipc']
  });
  const temporary = authFile + '.' + randomBytes(8).toString('hex') + '.tmp';
  let timer;
  try {
    await new Promise((resolve, reject) => {
      const fail = () => reject(new Error('无法启动本机凭证会话。'));
      child.once('error', fail);
      child.once('exit', fail);
      child.once('message', ready => ready === 'ready' ? resolve() : fail());
      timer = setTimeout(fail, 5000);
      child.send({ authFile, token, keys });
    });
    await writeFile(temporary, token, { mode: 0o600, flag: 'wx' });
    await rename(temporary, authFile + '.session');
    const session = await connectSession(authFile);
    if (!session) throw new VaultLockedError();
    return session;
  } catch (error) {
    child.kill();
    await unlink(temporary).catch(() => {});
    throw error;
  } finally {
    clearTimeout(timer);
    if (child.connected) child.disconnect();
    child.unref();
  }
}
