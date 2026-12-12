import assert from 'node:assert/strict';
import test from 'node:test';
import { once } from 'node:events';
import { createConnection } from 'node:net';
import QRCode from 'qrcode';
import { createQrPreview } from '../src/qr-preview.js';

test('QR preview serves the PNG only from its random loopback URL and closes on expiry', async t => {
  const png = await QRCode.toBuffer('https://example.test/scan');
  const preview = await createQrPreview(png.toString('base64'), new Date(Date.now() + 30000).toISOString());
  t.after(() => preview.close());

  const url = new URL(preview.url);
  assert.equal(url.hostname, '127.0.0.1');
  assert.match(url.pathname, /^\/[a-f0-9]{48}$/);

  const page = await fetch(preview.url);
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-type'), /text\/html/);
  assert.match(await page.text(), /米家扫码授权/);

  const image = await fetch(new URL(`${url.pathname}/qr.png`, url));
  assert.equal(image.status, 200);
  assert.equal(image.headers.get('content-type'), 'image/png');
  assert.deepEqual(Buffer.from(await image.arrayBuffer()), png);

  const missing = await fetch(new URL('/not-the-token', url));
  assert.equal(missing.status, 404);
});

test('QR preview refuses an expired login QR', async () => {
  await assert.rejects(createQrPreview('AA==', new Date(Date.now() - 1000).toISOString()), /二维码已过期/);
});

test('finishing login closes a browser preconnection with no HTTP request', { timeout: 2000 }, async t => {
  const preview = await createQrPreview('AA==', new Date(Date.now() + 30000).toISOString());
  const url = new URL(preview.url);
  const socket = createConnection({ host: url.hostname, port: Number(url.port) });
  t.after(() => { socket.destroy(); return preview.close(); });
  await once(socket, 'connect');
  const closed = once(socket, 'close');
  await preview.close();
  await closed;
});
