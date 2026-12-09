import { lstat, open, unlink } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import {
  CloudClient, cloudLoginStart, cloudLoginComplete, cloudLogout, cloudStatus,
  createCloudTransport, readCloudCredentials
} from '@eyaeya/xgg-core';
import QRCode from 'qrcode';
import { inventoryTransport } from './devices.js';

export function configDirectory() {
  const xdg = process.env.XDG_CONFIG_HOME;
  const root = xdg && isAbsolute(xdg) ? xdg : join(homedir(), '.config');
  return join(root, 'mivibechoreo');
}

function accountOptions(overrides) {
  return { authFile: join(configDirectory(), 'account.json'), ...overrides };
}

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

export async function startLogin(options = {}) {
  const result = await cloudLoginStart(accountOptions(options));
  if (result.authenticated) return { authenticated: true };
  const png = await qrPng(result.loginUrl);
  return { authenticated: false, pngBase64: png.toString('base64'), expiresAt: result.expiresAt };
}

export async function finishLogin(options = {}) {
  const result = await cloudLoginComplete(accountOptions(options));
  return { authenticated: result.authenticated };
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
    await onQr({ terminal, qrFile, expiresAt: result.expiresAt });
    do {
      result = await finishLogin(runtime);
    } while (!result.authenticated);
    return { authenticated: true };
  } finally {
    if (qrHandle) await removeQrFile(qrHandle, qrFile);
  }
}

export async function status(options = {}) {
  return cloudStatus(accountOptions(options));
}

export async function logout(options = {}) {
  await cloudLogout(accountOptions(options));
  return { authenticated: false };
}
