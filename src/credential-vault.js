import { createCipheriv, createDecipheriv, randomBytes, scrypt as scryptCallback, timingSafeEqual } from 'node:crypto';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { promisify } from 'node:util';
import { connectSession, startSession, stopSession, VaultLockedError } from './vault-session.js';
export { VaultLockedError };

const scrypt = promisify(scryptCallback);
const marker = 'mivibechoreo-encrypted-store';
const version = 1;
const scryptOptions = { N: 32_768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };
const sessions = new Map();

function paths(authFile) {
  return [authFile, `${authFile}.pending`];
}

function isEnvelope(value) {
  return value && typeof value === 'object' && value.$store === marker;
}

async function readJson(path) {
  try {
    return JSON.parse(await readFile(path, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return undefined;
    if (error instanceof SyntaxError) throw new Error('凭证文件格式无效。');
    throw error;
  }
}

export async function vaultInfo(authFile) {
  let hasData = false;
  let encrypted = false;
  for (const path of paths(authFile)) {
    const value = await readJson(path);
    if (value === undefined) continue;
    hasData = true;
    encrypted ||= isEnvelope(value);
  }
  const preference = await readJson(authFile + '.storage');
  encrypted ||= isEnvelope(preference);
  const plain = !encrypted && preference?.mode === 'plain';
  return { hasData, needsSetup: !encrypted && !plain, mode: encrypted ? 'encrypted' : plain ? 'plain' : 'unset' };
}

export function isVaultUnlocked(authFile) {
  const state = sessions.get(authFile);
  return !!state && (state.mode === 'plain' || Date.now() < state.expiresAt);
}

export async function resumeVault(authFile) {
  const info = await vaultInfo(authFile);
  const session = info.mode === 'plain'
    ? { mode: 'plain', store: plainStore(authFile) }
    : await connectSession(authFile);
  if (!session) {
    sessions.delete(authFile);
    return;
  }
  sessions.set(authFile, session);
  return { unlocked: true, mode: session.mode,
    ...(session.expiresAt && { expiresAt: new Date(session.expiresAt).toISOString() }) };
}

export async function storageStatus(authFile) {
  const active = await resumeVault(authFile);
  return active ?? { unlocked: false, mode: (await vaultInfo(authFile)).mode };
}

function unpackBox(key, box, purpose) {
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(box.nonce, 'base64'));
  decipher.setAAD(Buffer.from(`${marker}:${version}:${purpose}`));
  decipher.setAuthTag(Buffer.from(box.tag, 'base64'));
  return Buffer.concat([
    decipher.update(Buffer.from(box.ciphertext, 'base64')),
    decipher.final()
  ]);
}

function packBox(key, data, purpose) {
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, nonce);
  cipher.setAAD(Buffer.from(`${marker}:${version}:${purpose}`));
  const ciphertext = Buffer.concat([cipher.update(data), cipher.final()]);
  return {
    nonce: nonce.toString('base64'),
    ciphertext: ciphertext.toString('base64'),
    tag: cipher.getAuthTag().toString('base64')
  };
}

async function wrappingKey(passphrase, salt) {
  const secret = Buffer.from(passphrase, 'utf8');
  try {
    return await scrypt(secret, salt, 32, scryptOptions);
  } finally {
    secret.fill(0);
  }
}

function validatePassphrase(passphrase, creating) {
  if (typeof passphrase !== 'string' || Buffer.byteLength(passphrase, 'utf8') > 4096) {
    throw new Error('口令长度无效。');
  }
  if (creating && [...passphrase].length < 12) {
    throw new Error('请设置至少 12 个字符的加密口令。');
  }
}

async function deriveKeys(passphrase, authFile) {
  validatePassphrase(passphrase, false);
  const stored = [];
  for (const path of [...paths(authFile), authFile + '.storage']) {
    const value = await readJson(path);
    if (isEnvelope(value)) stored.push(value);
  }

  let dataKey;
  let salt;
  let wrapKey;
  if (stored.length) {
    const envelope = stored[0];
    if (envelope.version !== version || envelope.kdf !== 'scrypt') {
      throw new Error('凭证加密格式暂不支持，请保留文件并升级程序。');
    }
    try {
      salt = Buffer.from(envelope.salt, 'base64');
    } catch {
      throw new Error('口令错误，或加密凭证已损坏。');
    }
    if (salt.length !== 16) throw new Error('口令错误，或加密凭证已损坏。');
    wrapKey = await wrappingKey(passphrase, salt);
    try {
      dataKey = unpackBox(wrapKey, envelope.wrappedKey, 'data-key');
    } catch {
      wrapKey.fill(0);
      throw new Error('口令错误，或加密凭证已损坏。');
    }
    if (dataKey.length !== 32) {
      dataKey.fill(0);
      wrapKey.fill(0);
      throw new Error('口令错误，或加密凭证已损坏。');
    }
    for (const extra of stored.slice(1)) {
      if (extra.version !== version || extra.kdf !== 'scrypt') {
        dataKey.fill(0);
        wrapKey.fill(0);
        throw new Error('凭证加密格式暂不支持，请保留文件并升级程序。');
      }
      let candidateWrapKey;
      let candidate;
      try {
        const candidateSalt = Buffer.from(extra.salt, 'base64');
        if (candidateSalt.length !== 16) throw new Error('invalid salt');
        candidateWrapKey = await wrappingKey(passphrase, candidateSalt);
        candidate = unpackBox(candidateWrapKey, extra.wrappedKey, 'data-key');
      } catch {
        candidateWrapKey?.fill(0);
        candidate?.fill(0);
        dataKey.fill(0);
        wrapKey.fill(0);
        throw new Error('口令错误，或加密凭证已损坏。');
      }
      candidateWrapKey.fill(0);
      const matches = candidate.length === dataKey.length && timingSafeEqual(candidate, dataKey);
      candidate.fill(0);
      if (!matches) {
        dataKey.fill(0);
        wrapKey.fill(0);
        throw new Error('口令错误，或加密凭证已损坏。');
      }
    }
  } else {
    const info = await vaultInfo(authFile);
    validatePassphrase(passphrase, true);
    dataKey = randomBytes(32);
    salt = randomBytes(16);
    wrapKey = await wrappingKey(passphrase, salt);
    if (info.mode === 'encrypted') {
      dataKey.fill(0);
      wrapKey.fill(0);
      throw new Error('未找到可解锁的凭证密钥。');
    }
  }

  return { dataKey, salt, wrapKey };
}

export async function unlockVault(passphrase, authFile) {
  const keys = await deriveKeys(passphrase, authFile);
  try {
    await mkdir(dirname(authFile), { recursive: true, mode: 0o700 });
    const store = createCredentialStore(keys);
    await lockVault(authFile);
    await migrateLegacyFiles(authFile, keys, store);
    // Keep the choice and verify the passphrase even before a QR is requested.
    await store.write(authFile + '.storage', { mode: 'encrypted' });
    const session = await startSession(authFile, keys);
    sessions.set(authFile, session);
    return { unlocked: true, mode: session.mode, expiresAt: new Date(session.expiresAt).toISOString() };
  } finally {
    keys.dataKey.fill(0);
    keys.wrapKey.fill(0);
  }
}

export async function lockVault(authFile) {
  sessions.delete(authFile);
  await stopSession(authFile);
}

export function credentialStore(authFile) {
  return isVaultUnlocked(authFile) ? sessions.get(authFile).store : undefined;
}

async function removeFile(path) {
  try { await unlink(path); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
}

function plainStore(authFile) {
  async function check(path) {
    if (!paths(authFile).includes(path) || (await vaultInfo(authFile)).mode !== 'plain') throw new VaultLockedError();
  }
  return {
    async read(path) {
      await check(path);
      const value = await readJson(path);
      if (isEnvelope(value)) throw new VaultLockedError();
      return value;
    },
    async write(path, value) { await check(path); await writeEnvelope(path, value); },
    async remove(path) { await check(path); await removeFile(path); }
  };
}

export async function usePlainStorage(authFile, passphrase) {
  const info = await vaultInfo(authFile);
  const converted = [];
  if (info.mode === 'encrypted') {
    // Always verify the original passphrase before removing protection,
    // including during an active 12-hour session.
    const keys = await deriveKeys(passphrase, authFile);
    try {
      for (const path of paths(authFile)) {
        const envelope = await readJson(path);
        if (isEnvelope(envelope)) converted.push([path, decryptValue(keys, envelope)]);
      }
    } finally {
      keys.dataKey.fill(0);
      keys.wrapKey.fill(0);
    }
  }
  await lockVault(authFile);
  for (const [path, value] of converted) await writeEnvelope(path, value);
  await writeEnvelope(authFile + '.storage', { mode: 'plain' });
  return resumeVault(authFile);
}

export async function forgetStorage(authFile) {
  await removeFile(authFile + '.storage');
}

function createEnvelope(state, value) {
  const plaintext = Buffer.from(JSON.stringify(value), 'utf8');
  try {
    return {
      $store: marker,
      version,
      kdf: 'scrypt',
      salt: state.salt.toString('base64'),
      wrappedKey: packBox(state.wrapKey, state.dataKey, 'data-key'),
      payload: packBox(state.dataKey, plaintext, 'payload')
    };
  } finally {
    plaintext.fill(0);
  }
}

async function writeEnvelope(path, envelope) {
  const temporary = `${path}.${randomBytes(8).toString('hex')}.tmp`;
  try {
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    await writeFile(temporary, JSON.stringify(envelope), { mode: 0o600, flag: 'wx' });
    await rename(temporary, path);
  } catch (error) {
    await unlink(temporary).catch(() => {});
    throw error;
  }
}

function decryptValue(state, value) {
  if (value.version !== version || value.kdf !== 'scrypt') {
    throw new Error('凭证加密格式暂不支持，请保留文件并升级程序。');
  }
  try {
    const data = unpackBox(state.dataKey, value.payload, 'payload');
    try { return JSON.parse(data.toString('utf8')); }
    finally { data.fill(0); }
  } catch {
    throw new Error('口令错误，或加密凭证已损坏。');
  }
}

export function createCredentialStore(state) {
  return {
    async read(path) {
      const value = await readJson(path);
      if (value === undefined) return undefined;
      if (!isEnvelope(value)) throw new VaultLockedError();
      return decryptValue(state, value);
    },
    async write(path, value) {
      await writeEnvelope(path, createEnvelope(state, value));
    },
    remove: removeFile
  };
}

async function migrateLegacyFiles(authFile, keys, store) {
  const legacy = [];
  for (const path of paths(authFile)) {
    const value = await readJson(path);
    if (isEnvelope(value)) decryptValue(keys, value);
    else if (value !== undefined) legacy.push([path, value]);
  }
  for (const [path, value] of legacy) await store.write(path, value);
}
