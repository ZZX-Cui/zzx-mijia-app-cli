import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { logout } from '../src/account.js';
import {
  credentialStore, isVaultUnlocked, lockVault, resumeVault,
  storageStatus, unlockVault, usePlainStorage
} from '../src/credential-vault.js';

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'mivibe-vault-'));
  const file = join(dir, 'account.json');
  t.after(async () => {
    await lockVault(file);
    await rm(dir, { recursive: true, force: true });
  });
  return file;
}

test('switching storage preserves credentials and pending login, even after a failed downgrade', async t => {
  const file = await fixture(t);
  const secret = randomUUID();
  const records = [[file, { serviceToken: randomUUID() }], [file + '.pending', { loginUrl: randomUUID() }]];
  for (const [path, value] of records) await writeFile(path, JSON.stringify(value), { mode: 0o600 });
  assert.deepEqual(await storageStatus(file), { mode: 'unset', unlocked: false });
  assert.deepEqual(await usePlainStorage(file), { mode: 'plain', unlocked: true });
  const plain = credentialStore(file);
  await unlockVault(secret, file);
  await assert.rejects(plain.write(file, {}), { code: 'VAULT_LOCKED' });
  const protectedStore = credentialStore(file);
  await assert.rejects(usePlainStorage(file, randomUUID()), /口令错误/);
  for (const [path, value] of records) {
    const stored = await readFile(path, 'utf8');
    assert.equal(JSON.parse(stored).$store, 'mivibechoreo-encrypted-store');
    assert.ok(!stored.includes(secret) && !stored.includes(Object.values(value)[0]));
    assert.deepEqual(await protectedStore.read(path), value);
  }
  await lockVault(file);
  assert.deepEqual(await storageStatus(file), { mode: 'encrypted', unlocked: false });
  await assert.rejects(protectedStore.read(file), { code: 'VAULT_LOCKED' });
  await unlockVault(secret, file);
  await usePlainStorage(file, secret);
  for (const [path, value] of records) {
    assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), value);
    if (process.platform !== 'win32') assert.equal((await stat(path)).mode & 0o777, 0o600);
  }
  await logout({ authFile: file });
  assert.deepEqual(await storageStatus(file), { mode: 'unset', unlocked: false });
});

test('an unlock expires exactly 12 hours later, including for cached stores and new clients', async t => {
  const file = await fixture(t);
  const start = Date.now();
  const session = await unlockVault(randomUUID(), file);
  const deadline = Date.parse(session.expiresAt);
  assert.ok(deadline >= start + 43_200_000 && deadline <= Date.now() + 43_200_000);
  const store = credentialStore(file);
  await store.write(file, { userId: 'fixture' });
  if (process.platform !== 'win32') assert.equal((await stat(file + '.session')).mode & 0o777, 0o600);
  const now = t.mock.method(Date, 'now', () => deadline - 1);
  assert.deepEqual(await resumeVault(file), session);
  now.mock.mockImplementation(() => deadline);
  assert.equal(isVaultUnlocked(file), false);
  await assert.rejects(async () => store.read(file), { code: 'VAULT_LOCKED' });
  assert.equal(await resumeVault(file), undefined);
  now.mock.restore();
});

test('the encryption choice survives locking before the first scan and logout can clear damaged files', async t => {
  const file = await fixture(t);
  const secret = randomUUID();
  await unlockVault(secret, file);
  await lockVault(file);
  assert.deepEqual(await storageStatus(file), { mode: 'encrypted', unlocked: false });
  await assert.rejects(unlockVault(randomUUID(), file), /口令错误/);
  await unlockVault(secret, file);
  await writeFile(file, '{');
  await logout({ authFile: file });
  assert.deepEqual(await storageStatus(file), { mode: 'unset', unlocked: false });
});
