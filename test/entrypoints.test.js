import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const run = promisify(execFile);
const cli = fileURLToPath(new URL('../bin/mivibe.js', import.meta.url));
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

test('a new agent can discover the same tools via CLI and MCP and share its local account directory', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'mivibe-agent-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const env = { ...process.env, XDG_CONFIG_HOME: dir };
  async function command(...args) {
    const { stdout } = await run(process.execPath, [cli, ...args], { env });
    return JSON.parse(stdout);
  }

  const config = (await command('mcp-config')).mcpServers.mivibe;
  assert.equal(config.env.XDG_CONFIG_HOME, dir);
  const agent = new Client({ name: 'example-agent', version: '1.0.0' });
  const transport = new StdioClientTransport({ ...config, stderr: 'pipe' });
  const messages = [];
  transport.stderr.on('data', chunk => messages.push(chunk));
  await agent.connect(transport);
  t.after(() => agent.close());
  const tools = (await agent.listTools()).tools;
  assert.deepEqual(tools.map(t => t.name).sort(), (await command('tools')).map(t => t.name.replaceAll('.', '_')).sort());
  assert.deepEqual(tools.find(t => t.name === 'automation_create').inputSchema, (await command('tools', 'automation.create')).inputSchema);
  const status = await agent.callTool({ name: 'account_status', arguments: {} });
  assert.deepEqual(JSON.parse(status.content[0].text), { authenticated: false });
  assert.deepEqual(await command('call', 'account.status'), { authenticated: false });
  const invalid = await agent.callTool({ name: 'device_set', arguments: { homeId: '1' } });
  assert.equal(invalid.isError, true);
  assert.match(JSON.parse(invalid.content[0].text).message, /required/);
  assert.equal(Buffer.concat(messages).toString(), '');
});

test('MCP login start returns an image, a preview link and keeps the QR session alive', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'mivibe-login-mcp-'));
  const setup = join(dir, 'mock-cloud.mjs');
  const logPath = join(dir, 'requests.log');
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(setup, `
import { appendFileSync } from 'node:fs';
const log = ${JSON.stringify(logPath)};
globalThis.fetch = async input => {
  const pathname = new URL(input).pathname;
  appendFileSync(log, pathname + '\\n');
  if (pathname === '/pass/serviceLogin') return Response.json({ code: 1, location: 'https://account.xiaomi.com/test/session' });
  if (pathname === '/longPolling/loginUrl') return Response.json({ code: 0, lp: 'https://account.xiaomi.com/test/poll', qr: 'https://account.xiaomi.com/test/image', loginUrl: 'https://account.xiaomi.com/test/scan' });
  if (pathname === '/test/poll') return Response.json({ code: 1 });
  throw new Error('Unexpected request in test: ' + pathname);
};
`);
  const agent = new Client({ name: 'qr-display-test', version: '1.0.0' });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [cli, 'mcp'],
    env: { ...process.env, XDG_CONFIG_HOME: dir, NODE_OPTIONS: `--import=${pathToFileURL(setup).href}` },
    stderr: 'pipe',
  });
  await agent.connect(transport);
  t.after(() => agent.close());
  const result = await agent.callTool({ name: 'account_login_start', arguments: {} });
  const textResult = result.content.find(item => item.type === 'text')?.text;
  const imageResult = result.content.find(item => item.type === 'image');
  const previewUrl = textResult.match(/http:\/\/127\.0\.0\.1:\d+\/[a-f0-9]{48}/)?.[0];
  assert.ok(previewUrl);
  assert.equal(imageResult.mimeType, 'image/png');
  assert.equal(Buffer.from(imageResult.data, 'base64').toString('ascii', 1, 4), 'PNG');
  const preview = await fetch(previewUrl);
  assert.equal(preview.status, 200);
  assert.match(await preview.text(), /米家扫码授权/);
  // Showing the QR must immediately start long-polling `lp`, otherwise Xiaomi
  // discards the session and the app reports an expired QR / error 70036.
  const seen = async () => (await readFile(logPath, 'utf8')).split('\n');
  for (let i = 0; i < 40 && !(await seen()).includes('/test/poll'); i++) await wait(50);
  assert.ok((await seen()).includes('/test/poll'));
  const finish = await agent.callTool({ name: 'account_login_finish', arguments: {} });
  const status = JSON.parse(finish.content[0].text);
  assert.equal(status.authenticated, false);
  assert.ok(['pending', 'expired'].includes(status.status), `unexpected status ${status.status}`);
});
