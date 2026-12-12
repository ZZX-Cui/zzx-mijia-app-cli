import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import {
  defaultAuthFile, unlockVault, vaultInfo
} from './account.js';

import { resumeVault, usePlainStorage } from './credential-vault.js';

let activePrompt;
const maxBodyBytes = 8192;
const lifetimeMs = 5 * 60_000;

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, character => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  })[character]);
}

function page(token, mode, message = '') {
  const setup = mode === 'choose' || mode === 'encrypt';
  const disable = mode === 'disable' || mode === 'plain';
  const title = setup ? '设置凭证加密口令' : disable ? '改为明文保存' : '解锁米家凭证';
  const fields = setup
    ? `<label>创建加密口令<input name="passphrase" type="password" minlength="12" maxlength="1024" autocomplete="new-password" required></label><label>再次输入<input name="confirmation" type="password" minlength="12" maxlength="1024" autocomplete="new-password" required></label><p>请使用至少 12 个字符的口令。</p>`
    : mode === 'plain' ? '' : `<label>${disable ? '原加密口令' : '解锁口令'}<input name="passphrase" type="password" maxlength="1024" autocomplete="current-password" required></label>`;
  const warning = '<p>明文保存后，能够读取本机凭证文件的人可以使用你的米家登录凭证。</p>';
  const plainForm = `<form method="post" action="/${token}">${warning}${disable ? fields : ''}<button name="mode" value="plain">确认以明文保存</button></form>`;
  const encryptedForm = `<form method="post" action="/${token}">${fields}<p>解锁后本机 CLI 和 MCP 可共用 12 小时。口令仅在本机使用，不会保存。</p><button>${setup ? '加密并继续' : '解锁'}</button></form>`;
  const forms = disable ? plainForm : encryptedForm + (mode === 'choose' ? '<details><summary>不使用加密</summary>' + plainForm + '</details>' : '');
  return `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'"><title>解锁米家凭证</title><style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#f3f4f6;color:#17191c;font:16px system-ui,sans-serif}main{width:min(420px,calc(100vw - 40px));padding:24px;box-sizing:border-box;background:#fff;border-radius:14px;box-shadow:0 8px 32px #0002}details{margin-top:22px}summary{cursor:pointer}details button{background:#873320}h1{font-size:22px;margin:0 0 10px}p{line-height:1.5;color:#555d68;font-size:14px}label{display:block;margin:18px 0 8px;font-size:14px}input{display:block;box-sizing:border-box;width:100%;margin-top:8px;padding:12px;border:1px solid #c8ccd2;border-radius:8px;font:inherit}button{width:100%;padding:12px;margin-top:12px;border:0;border-radius:8px;background:#222;color:#fff;font:inherit;cursor:pointer}.error{color:#a11}small{color:#69717c}</style><main><h1>${title}</h1>${message ? `<p class="error">${escapeHtml(message)}</p>` : ''}${forms}<p><small>此页面仅绑定本机回环地址。输入完成后返回 Agent 继续操作。</small></p></main></html>`;
}

function responseHeaders(type = 'text/html; charset=utf-8') {
  return {
    'cache-control': 'no-store',
    'content-type': type,
    // A no-referrer form POST can send Origin: null even to the same page.
    'referrer-policy': 'same-origin',
    'x-content-type-options': 'nosniff',
    'cross-origin-resource-policy': 'same-origin',
    connection: 'close'
  };
}

export function closeCredentialPrompt() {
  activePrompt?.close();
}

export async function createCredentialPrompt({ enabled } = {}) {
  const authFile = defaultAuthFile();
  const active = await resumeVault(authFile);
  if (active && (enabled === undefined || enabled === (active.mode === 'encrypted'))) return active;
  const info = await vaultInfo(authFile);
  const mode = enabled === false ? (info.mode === 'encrypted' ? 'disable' : 'plain')
    : info.mode === 'encrypted' ? 'unlock' : enabled === true ? 'encrypt' : 'choose';
  const setup = mode === 'choose' || mode === 'encrypt';
  if (activePrompt?.mode === mode) return { unlocked: false, setup, url: activePrompt.url };
  closeCredentialPrompt();
  let submitting = false;
  const token = randomBytes(24).toString('hex');
  const route = `/${token}`;
  const server = createServer((request, response) => {
    const headers = responseHeaders();
    if (request.method === 'GET' && request.url === route) {
      const html = page(token, mode);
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
      const plain = form.get('mode') === 'plain';
      if (closed || submitting || (plain && !['choose','disable','plain'].includes(mode)) ||
          (!plain && ['disable','plain'].includes(mode))) {
        response.writeHead(409, headers).end('请重新打开凭证设置页面。');
        return;
      }
      if (setup && !plain && passphrase !== (form.get('confirmation') ?? '')) {
        const html = page(token, mode, '两次输入的口令不一致。');
        response.writeHead(400, { ...headers, 'content-length': Buffer.byteLength(html) }).end(html);
        return;
      }
      try {
        submitting = true;
        if ((await vaultInfo(authFile)).mode !== info.mode) throw new Error('保存方式已改变，请重新打开页面。');
        if (plain) await usePlainStorage(authFile, mode === 'disable' ? passphrase : undefined);
        else await unlockVault(passphrase, authFile);
      } catch (error) {
        submitting = false;
        const message = setup ? error.message : '口令错误或凭证文件无法解密，请重试。';
        const html = page(token, mode, message);
        response.writeHead(400, { ...headers, 'content-length': Buffer.byteLength(html) }).end(html);
        return;
      }
      const html = '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src \'none\'; base-uri \'none\'; frame-ancestors \'none\'"><title>已解锁</title><p>' + (plain ? '已选择明文保存。' : '凭证已在本机解锁，有效期为 12 小时。') + '请返回 Agent 继续操作。</p></html>';
      response.writeHead(200, { ...headers, 'content-length': Buffer.byteLength(html) }).end(html);
      setImmediate(close);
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
  activePrompt = { server, origin, mode, url: `${origin}${route}`, close };
  return { unlocked: false, setup, url: activePrompt.url };
}
