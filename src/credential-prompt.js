import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import {
  defaultAuthFile, isVaultUnlocked, unlockVault, vaultInfo
} from './account.js';

let activePrompt;
const maxBodyBytes = 8192;
const lifetimeMs = 5 * 60_000;

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, character => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  })[character]);
}

function page(token, setup, message = '') {
  const fields = setup
    ? `<label>创建加密口令<input name="passphrase" type="password" minlength="12" maxlength="1024" autocomplete="new-password" required></label><label>再次输入<input name="confirmation" type="password" minlength="12" maxlength="1024" autocomplete="new-password" required></label><p>请使用至少 12 个字符的口令。口令不会发送给 Agent，也不会保存到文件。</p>`
    : `<label>解锁口令<input name="passphrase" type="password" maxlength="1024" autocomplete="current-password" required></label><p>口令只用于在本机解锁加密凭证。</p>`;
  return `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'"><title>解锁米家凭证</title><style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#f3f4f6;color:#17191c;font:16px system-ui,sans-serif}main{width:min(420px,calc(100vw - 40px));padding:24px;box-sizing:border-box;background:#fff;border-radius:14px;box-shadow:0 8px 32px #0002}h1{font-size:22px;margin:0 0 10px}p{line-height:1.5;color:#555d68;font-size:14px}label{display:block;margin:18px 0 8px;font-size:14px}input{display:block;box-sizing:border-box;width:100%;margin-top:8px;padding:12px;border:1px solid #c8ccd2;border-radius:8px;font:inherit}button{width:100%;padding:12px;margin-top:12px;border:0;border-radius:8px;background:#222;color:#fff;font:inherit;cursor:pointer}.error{color:#a11}small{color:#69717c}</style><main><h1>${setup ? '设置凭证加密口令' : '解锁米家凭证'}</h1>${message ? `<p class="error">${escapeHtml(message)}</p>` : ''}<form method="post" action="/${token}">${fields}<button type="submit">${setup ? '设置并继续' : '解锁'}</button></form><p><small>此页面仅绑定本机回环地址。输入完成后返回 Agent 继续操作。</small></p></main></html>`;
}

function responseHeaders(type = 'text/html; charset=utf-8') {
  return {
    'cache-control': 'no-store',
    'content-type': type,
    'referrer-policy': 'no-referrer',
    'x-content-type-options': 'nosniff',
    'cross-origin-resource-policy': 'same-origin',
    connection: 'close'
  };
}

export async function createCredentialPrompt() {
  const authFile = defaultAuthFile();
  if (isVaultUnlocked(authFile)) {
    await unlockVault('', authFile);
    return { unlocked: true };
  }
  if (activePrompt) return { unlocked: false, setup: activePrompt.setup, url: activePrompt.url };

  const info = await vaultInfo(authFile);
  const setup = info.needsSetup;
  const token = randomBytes(24).toString('hex');
  const route = `/${token}`;
  const server = createServer((request, response) => {
    const headers = responseHeaders();
    if (request.method === 'GET' && request.url === route) {
      const html = page(token, setup);
      response.writeHead(200, { ...headers, 'content-length': Buffer.byteLength(html) }).end(html);
      return;
    }
    if (request.method !== 'POST' || request.url !== route) {
      response.writeHead(request.method === 'POST' ? 404 : 405, headers).end('Not found');
      return;
    }
    if (request.headers.origin !== activePrompt?.origin || request.headers['content-type']?.split(';')[0] !== 'application/x-www-form-urlencoded') {
      response.writeHead(403, headers).end('Request rejected');
      return;
    }
    const chunks = [];
    let size = 0;
    request.on('data', chunk => {
      size += chunk.length;
      if (size > maxBodyBytes) {
        response.writeHead(413, headers).end('Request too large');
        request.destroy();
      } else {
        chunks.push(chunk);
      }
    });
    request.on('end', async () => {
      if (response.writableEnded) return;
      const form = new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
      const passphrase = form.get('passphrase') ?? '';
      if (setup && passphrase !== (form.get('confirmation') ?? '')) {
        const html = page(token, setup, '两次输入的口令不一致。');
        response.writeHead(400, { ...headers, 'content-length': Buffer.byteLength(html) }).end(html);
        return;
      }
      try {
        await unlockVault(passphrase, authFile);
      } catch (error) {
        const message = setup ? error.message : '口令错误或凭证文件无法解密，请重试。';
        const html = page(token, setup, message);
        response.writeHead(400, { ...headers, 'content-length': Buffer.byteLength(html) }).end(html);
        return;
      }
      const html = '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src \'none\'; base-uri \'none\'; frame-ancestors \'none\'"><title>已解锁</title><p>凭证已在本机解锁。请返回 Agent 继续操作。</p></html>';
      response.writeHead(200, { ...headers, 'content-length': Buffer.byteLength(html) }).end(html);
      setImmediate(() => activePrompt?.close());
    });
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
  const origin = `http://127.0.0.1:${address.port}`;
  let closed = false;
  const close = () => {
    if (closed) return Promise.resolve();
    closed = true;
    clearTimeout(timer);
    if (activePrompt?.server === server) activePrompt = undefined;
    return new Promise(resolve => server.close(() => resolve()));
  };
  const timer = setTimeout(close, lifetimeMs);
  timer.unref();
  activePrompt = { server, origin, setup, url: `${origin}${route}`, close };
  return { unlocked: false, setup, url: activePrompt.url };
}
