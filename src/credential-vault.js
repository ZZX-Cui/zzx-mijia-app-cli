import { createCipheriv, createDecipheriv, randomBytes, scrypt as scryptCallback, timingSafeEqual } from 'node:crypto';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { promisify } from 'node:util';

const scrypt = promisify(scryptCallback);
const marker = 'mivibechoreo-encrypted-store';
const version = 1;
const scryptOptions = { N: 32_768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };
const sessions = new Map();

export class VaultLockedError extends Error {
  constructor() {
    super('账号凭证已锁定。请先在本机解锁凭证库。');
    this.code = 'VAULT_LOCKED';
  }
}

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
  return { hasData, needsSetup: !encrypted };
}

export function isVaultUnlocked(authFile) {
  return sessions.has(authFile);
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

export async function unlockVault(passphrase, authFile) {
  validatePassphrase(passphrase, false);
  if (isVaultUnlocked(authFile)) {
    await migrateLegacyFiles(authFile, sessions.get(authFile).store);
    return;
  }
  const stored = [];
  for (const path of paths(authFile)) {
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
    if (!info.needsSetup) {
      dataKey.fill(0);
      wrapKey.fill(0);
      throw new Error('未找到可解锁的凭证密钥。');
    }
  }

  const state = { dataKey, salt, wrapKey };
  state.store = createCredentialStore(state);
  try {
    await migrateLegacyFiles(authFile, state.store);
  } catch (error) {
    dataKey.fill(0);
    wrapKey.fill(0);
    throw error;
  }
  sessions.set(authFile, state);
}

export function lockVault(authFile) {
  const state = sessions.get(authFile);
  if (!state) return;
  state.dataKey.fill(0);
  state.wrapKey.fill(0);
  sessions.delete(authFile);
}

export function credentialStore(authFile) {
  return sessions.get(authFile)?.store;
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

function createCredentialStore(state) {
  return {
    async read(path) {
      const value = await readJson(path);
      if (value === undefined) return undefined;
      if (!isEnvelope(value)) {
        const envelope = createEnvelope(state, value);
        await writeEnvelope(path, envelope);
        return value;
      }
      if (value.version !== version || value.kdf !== 'scrypt') {
        throw new Error('凭证加密格式暂不支持，请保留文件并升级程序。');
      }
      try {
        const data = unpackBox(state.dataKey, value.payload, 'payload');
        try {
          return JSON.parse(data.toString('utf8'));
        } finally {
          data.fill(0);
        }
      } catch {
        throw new Error('口令错误，或加密凭证已损坏。');
      }
    },
    async write(path, value) {
      await writeEnvelope(path, createEnvelope(state, value));
    },
    async remove(path) {
      try {
        await unlink(path);
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
    }
  };
}

async function migrateLegacyFiles(authFile, store) {
  for (const path of paths(authFile)) {
    const value = await readJson(path);
    if (value !== undefined && !isEnvelope(value)) await store.write(path, value);
  }
}
