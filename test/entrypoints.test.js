import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const run = promisify(execFile);
const cli = fileURLToPath(new URL('../bin/mivibe.js', import.meta.url));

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
