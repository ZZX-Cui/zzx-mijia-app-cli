import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';

export async function createQrPreview(pngBase64, expiresAt) {
  const expires = new Date(expiresAt);
  if (!Number.isFinite(expires.getTime()) || expires.getTime() <= Date.now()) {
    throw new Error('二维码已过期，请重新生成。');
  }

  const token = randomBytes(24).toString('hex');
  const png = Buffer.from(pngBase64, 'base64');
  const expiryText = expires.toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' });
  const server = createServer((request, response) => {
    const headers = {
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
      connection: 'close',
    };
    if (request.method !== 'GET') {
      response.writeHead(405, headers).end('Method not allowed');
    } else if (request.url === `/${token}/qr.png`) {
      response.writeHead(200, { ...headers, 'content-type': 'image/png', 'content-length': png.length }).end(png);
    } else if (request.url === `/${token}` || request.url === `/${token}/`) {
      const page = `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"><title>米家扫码授权</title><style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#f4f5f7;color:#17191c;font:16px system-ui,sans-serif}main{max-width:520px;padding:24px;text-align:center;background:white;border-radius:16px;box-shadow:0 8px 32px #0002}img{display:block;width:min(86vw,420px);height:auto;margin:20px auto;image-rendering:pixelated}p{line-height:1.5;color:#4b5563}</style><main><h1>米家扫码授权</h1><p>请用米家 App 扫描此二维码并确认。二维码有效期至北京时间 ${expiryText}。</p><img src="/${token}/qr.png" alt="米家扫码授权二维码"></main></html>`;
      response.writeHead(200, { ...headers, 'content-type': 'text/html; charset=utf-8', 'content-length': Buffer.byteLength(page) }).end(page);
    } else {
      response.writeHead(404, headers).end('Not found');
    }
  });

  await new Promise((resolve, reject) => {
    const onError = error => {
      server.off('listening', onListening);
      reject(error);
    };
    const onListening = () => {
      server.off('error', onError);
      resolve();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(0, '127.0.0.1');
  });

  server.unref();
  const address = server.address();
  const url = `http://127.0.0.1:${address.port}/${token}`;
  let closed = false;
  let timer;
  const close = () => {
    if (closed) return Promise.resolve();
    closed = true;
    clearTimeout(timer);
    return new Promise(resolve => {
      server.close(() => resolve());
      // Browsers may open a spare socket without ever sending a request.
      // Once the QR expires or login finishes, no preview is needed.
      server.closeAllConnections();
    });
  };
  timer = setTimeout(close, expires.getTime() - Date.now());
  timer.unref();
  return { url, close };
}
