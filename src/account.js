import { lstat, open, unlink } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import {
  CloudClient, cloudLoginStart, cloudLoginComplete, cloudLogout, cloudStatus,
  createCloudTransport, readCloudCredentials
} from '@eyaeya/xgg-core';
import QRCode from 'qrcode';
import { credentialStore, forgetStorage, isVaultUnlocked, lockVault, unlockVault, vaultInfo, VaultLockedError } from './credential-vault.js';
import { inventoryTransport } from './devices.js';

const loginPolls = new Map();

export function configDirectory() {
  const xdg = process.env.XDG_CONFIG_HOME;
  const root = xdg && isAbsolute(xdg) ? xdg : join(homedir(), '.config');
  return join(root, 'mivibechoreo');
}

export function defaultAuthFile() {
  return join(configDirectory(), 'account.json');
}

function accountOptions(overrides = {}) {
  const runtime = { ...overrides, authFile: overrides.authFile ?? defaultAuthFile() };
  if (!runtime.store) {
    const store = credentialStore(runtime.authFile);
    if (store) runtime.store = store;
    else if (runtime.authFile === defaultAuthFile()) throw new VaultLockedError();
  }
  return runtime;
}

export { isVaultUnlocked, lockVault, unlockVault, vaultInfo };

export function openAccount(options = {}) {
  const runtime = accountOptions(options);
  const transport = createCloudTransport(runtime);
  return {
    transport,
    client: new CloudClient(inventoryTransport(transport)),
    async getActorUid() {
      const { userId } = await readCloudCredentials(runtime);
      if (!userId) throw new Error('请先用米家 App 扫码登录。');
      return userId;
    }
  };
}

function displayQr({ terminal, qrFile, expiresAt }) {
  const message = qrFile ? `请打开二维码图片 ${qrFile}` : `\n${terminal}`;
  process.stderr.write(`请用米家 App 扫码并确认登录，二维码有效至 ${expiresAt}。\n${message}\n`);
}

function qrPng(loginUrl) {
  return QRCode.toBuffer(loginUrl, { width: 320, margin: 4 });
}

async function removeQrFile(handle, path) {
  try {
    const file = await handle.stat();
    const entry = await lstat(path);
    if (file.dev === entry.dev && file.ino === entry.ino) await unlink(path);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  } finally {
    await handle.close();
  }
}

function startLoginPoll(runtime) {
  const key = runtime.authFile;
  const existing = loginPolls.get(key);
  if (existing && !existing.settled) return existing;
  if (existing) loginPolls.delete(key);

  let resolveStarted;
  let rejectStarted;
  let pollingStarted = false;
  const started = new Promise((resolve, reject) => {
    resolveStarted = resolve;
    rejectStarted = reject;
  });
  const controller = new AbortController();
  const session = { started, promise: undefined, settled: false, controller };
  const poll = cloudLoginComplete({
    ...runtime,
    signal: controller.signal,
    waitMs: 120_000,
    onPolling() {
      pollingStarted = true;
      resolveStarted();
    }
  });
  session.promise = poll.then(result => {
    if (!pollingStarted) rejectStarted(new Error('米家扫码长轮询未能启动。'));
    return result;
  }, error => {
    if (!pollingStarted) rejectStarted(error);
    throw error;
  });
  loginPolls.set(key, session);
  session.promise.catch(() => {});
  session.promise.then(
    () => { session.settled = true; },
    () => { session.settled = true; }
  );
  return session;
}

async function waitForPoll(session, waitMs) {
  if (!Number.isInteger(waitMs) || waitMs <= 0 || waitMs > 60_000) {
    throw new Error('扫码等待时间必须是 1 到 60000 毫秒。');
  }
  let timer;
  const timedOut = Symbol('poll-timeout');
  try {
    const result = await Promise.race([
      session.promise,
      new Promise(resolve => {
        timer = setTimeout(() => resolve(timedOut), waitMs);
        timer.unref?.();
      })
    ]);
    return result === timedOut ? { authenticated: false } : result;
  } finally {
    clearTimeout(timer);
  }
}

export async function startLogin(options = {}) {
  const runtime = accountOptions(options);
  const result = await cloudLoginStart(runtime);
  if (result.authenticated) return { authenticated: true };
  const png = await qrPng(result.loginUrl);
  const session = startLoginPoll(runtime);
  try {
    await session.started;
  } catch (error) {
    const state = await cloudStatus(runtime).catch(() => ({ authenticated: false }));
    if (state.authenticated) return { authenticated: true };
    throw error;
  }
  if (session.settled && (await session.promise).authenticated) return { authenticated: true };
  return { authenticated: false, pngBase64: png.toString('base64'), expiresAt: result.expiresAt };
}

export async function finishLogin(options = {}) {
  const runtime = accountOptions(options);
  const session = loginPolls.get(runtime.authFile);
  if (!session) {
    const state = await cloudStatus(runtime);
    if (state.authenticated) return { authenticated: true };
    throw Object.assign(new Error('扫码会话已失效，请重新调用 account.login.start 获取二维码。'), { code: 'AUTH_REQUIRED' });
  }
  try {
    const result = await waitForPoll(session, options.waitMs ?? 20_000);
    if (session.settled) loginPolls.delete(runtime.authFile);
    return { authenticated: result.authenticated };
  } catch (error) {
    if (session.settled) loginPolls.delete(runtime.authFile);
    throw error;
  }
}

export async function login({ qrFile, onQr = displayQr, ...options } = {}) {
  const runtime = accountOptions(options);
  let result = await cloudLoginStart(runtime);
  if (result.authenticated) return { authenticated: true };

  let qrHandle;
  try {
    let terminal;
    if (qrFile) {
      const png = await qrPng(result.loginUrl);
      qrHandle = await open(qrFile, 'wx', 0o600);
      await qrHandle.writeFile(png);
    } else {
      terminal = await QRCode.toString(result.loginUrl, { type: 'utf8', margin: 4 });
    }
    let completed = await cloudLoginComplete({
      ...runtime,
      waitMs: 120_000,
      onPolling: () => onQr({ terminal, qrFile, expiresAt: result.expiresAt })
    });
    // A short network timeout can leave the original QR valid. Resume its
    // poll once, without issuing or displaying a second QR.
    if (!completed.authenticated) {
      const remaining = Date.parse(result.expiresAt) - (runtime.now ?? Date.now)();
      if (remaining > 0) {
        completed = await cloudLoginComplete({ ...runtime, waitMs: Math.min(remaining, 120_000) });
      }
    }
    return { authenticated: completed.authenticated };
  } finally {
    if (qrHandle) await removeQrFile(qrHandle, qrFile);
  }
}

export async function status(options = {}) {
  const authFile = options.authFile ?? defaultAuthFile();
  if (!options.store && authFile === defaultAuthFile() && !isVaultUnlocked(authFile)) {
    const info = await vaultInfo(authFile);
    if (!info.hasData) return { authenticated: false };
  }
  return cloudStatus(accountOptions(options));
}

export async function logout(options = {}) {
  const runtime = { ...options, authFile: options.authFile ?? defaultAuthFile() };
  await endSession(runtime.authFile);
  await cloudLogout(runtime);
  await forgetStorage(runtime.authFile);
  return { authenticated: false };
}

async function endSession(authFile) {
  const session = loginPolls.get(authFile);
  session?.controller.abort();
  loginPolls.delete(authFile);
  await lockVault(authFile);
}

export async function lockAccount(authFile = defaultAuthFile()) {
  await endSession(authFile);
  return { locked: (await vaultInfo(authFile)).mode !== 'plain' };
}
