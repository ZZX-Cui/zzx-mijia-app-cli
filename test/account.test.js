import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { finishLogin, login, logout, openAccount, startLogin, status } from '../src/account.js';

async function setup(t) {
  const dir = await mkdtemp(join(tmpdir(), 'mivibe-login-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  let polls = 0;
  const runtime = {
    authFile: join(dir, 'private', 'account.json'),
    async fetch(url) {
      const { pathname } = new URL(url);
      switch (pathname) {
        case '/pass/serviceLogin':
          return Response.json({ code: 1, location: 'https://account.xiaomi.com/test/session' });
        case '/longPolling/loginUrl':
          return Response.json({ code: 0, lp: 'https://account.xiaomi.com/test/poll',
            qr: 'https://account.xiaomi.com/test/image', loginUrl: 'https://account.xiaomi.com/test/scan' });
        case '/test/poll':
          if (++polls === 1) throw new DOMException('Test polling window elapsed', 'TimeoutError');
          return Response.json({ code: 0, location: 'https://account.xiaomi.com/test/finish',
            userId: '42', cUserId: 'fixture', ssecurity: Buffer.from('sample').toString('base64') });
        case '/test/finish':
          return new Response('', { headers: { 'set-cookie': 'serviceToken=fixture' } });
        default: throw new Error('Unexpected request in test');
      }
    }
  };
  return { dir, runtime };
}

test('separate QR calls can resume a pending login and return only its public result', async t => {
  const { runtime } = await setup(t);
  assert.deepEqual(await status(runtime), { authenticated: false });
  const qr = await startLogin(runtime);
  assert.deepEqual(Object.keys(qr).sort(), ['authenticated', 'expiresAt', 'pngBase64']);
  assert.equal(Buffer.from(qr.pngBase64, 'base64').toString('ascii', 1, 4), 'PNG');
  assert.deepEqual(await finishLogin(runtime), { authenticated: false });
  assert.deepEqual(await startLogin(runtime), qr);
  assert.deepEqual(await finishLogin(runtime), { authenticated: true });
  if (process.platform !== 'win32') assert.equal((await stat(runtime.authFile)).mode & 0o777, 0o600);
  assert.equal(await openAccount(runtime).getActorUid(), '42');
  await assert.rejects(stat(runtime.authFile + '.pending'), { code: 'ENOENT' });
  assert.deepEqual(await logout(runtime), { authenticated: false });
  assert.deepEqual(await status(runtime), { authenticated: false });
});

test('file-based login shows a private PNG and only removes the file it created', async t => {
  const { dir, runtime } = await setup(t);
  const qrFile = join(dir, 'scan.png');
  await writeFile(qrFile, 'existing file');
  await assert.rejects(login({ ...runtime, qrFile }), { code: 'EEXIST' });
  assert.equal(await readFile(qrFile, 'utf8'), 'existing file');
  await rm(qrFile);
  let displays = 0;
  const result = await login({ ...runtime, qrFile, async onQr(shown) {
    displays++;
    assert.equal(shown.qrFile, qrFile);
    assert.equal((await readFile(qrFile)).toString('ascii', 1, 4), 'PNG');
    if (process.platform !== 'win32') assert.equal((await stat(qrFile)).mode & 0o777, 0o600);
  } });
  assert.deepEqual(result, { authenticated: true });
  assert.equal(displays, 1);
  await assert.rejects(stat(qrFile), { code: 'ENOENT' });
});
