import { chmod, mkdir, rmdir, unlink } from 'node:fs/promises';
import { createServer } from 'node:http';
import { dirname } from 'node:path';
import { createCredentialStore } from './credential-vault.js';
import { endpoint, sessionLifetime, sessionToken } from './vault-session.js';

// Only the owner of this process's IPC capability can use the two account
// files. No key export, arbitrary file access or TCP listener is provided.
process.once('message', async ({ authFile, token, keys }) => {
  const expiresAt = Date.now() + sessionLifetime;
  const store = createCredentialStore(keys);
  const socket = endpoint(token);
  let closed = false;
  const shutdown = () => {
    if (closed) return;
    closed = true;
    keys.dataKey.fill(0);
    keys.wrapKey.fill(0);
    server.close(() => {
      if (process.platform !== 'win32') rmdir(dirname(socket)).catch(() => {});
    });
    server.closeAllConnections();
    clearTimeout(expiry);
    clearInterval(check);
    sessionToken(authFile).then(current => {
      if (current === token) return unlink(authFile + '.session');
    }).catch(() => {});
  };
  const active = async () => await sessionToken(authFile) === token && !closed && Date.now() < expiresAt;
  const server = createServer(async (req, res) => {
    const deny = () => res.writeHead(403).end();
    if (req.method !== 'POST' || req.headers.authorization !== token) return deny();
    if (req.url === '/lock') {
      res.end('{}', shutdown);
      return;
    }
    try {
      let body = '';
      req.setEncoding('utf8');
      for await (const chunk of req) {
        body += chunk;
        if (body.length > 1024 * 1024) return deny();
      }
      const { pending, value } = JSON.parse(body);
      if (!await active()) return deny();
      const path = pending ? authFile + '.pending' : authFile;
      let result;
      switch (req.url) {
        case '/status': result = expiresAt; break;
        case '/read': result = await store.read(path); break;
        case '/write': await store.write(path, value); break;
        case '/remove': await store.remove(path); break;
        default: return deny();
      }
      res.end(JSON.stringify({ result }));
    } catch {
      res.writeHead(500).end();
    }
  });
  const expiry = setTimeout(shutdown, sessionLifetime);
  const check = setInterval(async () => {
    if (!await active().catch(() => false)) shutdown();
  }, 30000);
  server.requestTimeout = 5000;
  if (process.platform !== 'win32') await mkdir(dirname(socket), { mode: 0o700 });
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
  server.listen(socket, async () => {
    if (process.platform !== 'win32') await chmod(socket, 0o600);
    process.send('ready');
  });
});
