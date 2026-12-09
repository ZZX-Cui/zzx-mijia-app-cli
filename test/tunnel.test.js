import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { discoverHubs, discoveryTargets, isLocalTarget } from '../src/tunnel-targets.js';

const run = promisify(execFile);
const cli = fileURLToPath(new URL('../bin/mivibe.js', import.meta.url));

test('gateway discovery stays on connected private subnets without probing its own interfaces', () => {
  const interfaces = {
    ethernet: [{ address: '192.168.20.5', cidr: '192.168.20.5/29' }],
    wifi: [{ address: '10.2.3.20', cidr: '10.2.3.20/16' }],
    vpn: [{ address: '198.18.0.1', cidr: '198.18.0.1/30' }],
    loopback: [{ address: '127.0.0.1', cidr: '127.0.0.1/8', internal: true }],
  };
  const result = discoveryTargets(interfaces);
  assert.deepEqual(result.networks, ['192.168.20.0/29', '10.2.3.0/24']);
  assert.deepEqual(result.hosts.slice(0, 5), ['192.168.20.1', '192.168.20.2', '192.168.20.3', '192.168.20.4', '192.168.20.6']);
  assert.equal(result.limited, true);
  assert.equal(isLocalTarget('10.2.8.20', interfaces), true);
  for (const ip of ['192.168.20.5', '192.168.20.7', '192.168.20.8', '127.0.0.1', '198.18.0.2', '1.1.1.1']) {
    assert.equal(isLocalTarget(ip, interfaces), false);
  }
});

test('gateway discovery reads MIoT IP from the signed-in account and verifies the Geek page', async () => {
  const interfaces = { wifi: [{ address: '192.168.55.1', cidr: '192.168.55.1/29' }] };
  const calls = [];
  const account = {
    async getActorUid() { return '12345'; },
    client: {
      async listHomes() { return [{ id: '42', name: '家' }]; },
      async listDevices(homeId) {
        assert.equal(homeId, '42');
        return [{
          did: 'gateway-did', name: '客厅中枢', model: 'xiaomi.gateway.hub1', home_id: '42',
          spec_type: 'urn:miot-spec-v2:device:gateway:0000A019:xiaomi-hub1:3',
        }];
      },
      async deviceSpec(selector) {
        assert.deepEqual(selector, { homeId: '42', did: 'gateway-did' });
        return { properties: [{
          siid: 2, piid: 2, serviceName: 'gateway', name: 'ip-address', description: 'IP Address',
          format: 'string', access: ['read'],
        }] };
      },
      async getProperty(selector, property, options) {
        calls.push({ selector, property, options });
        if (options.source === 'device') throw new Error('live read unavailable');
        return { status: 'ok', value: '192.168.55.2' };
      },
    },
  };
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async address => {
    assert.equal(new URL(address).href, 'http://192.168.55.2/');
    return new Response('<html><head><title>米家自动化极客版</title></head></html>', {
      headers: { 'content-type': 'text/html', 'x-mijia-geek-version': '2.1.0' },
    });
  };
  try {
    const result = await discoverHubs(account, interfaces);
    assert.equal(result.source, 'mijia-account');
    assert.equal(result.count, 1);
    assert.deepEqual(result.gateways, [{
      homeId: '42', homeName: '家', did: 'gateway-did', name: '客厅中枢', model: 'xiaomi.gateway.hub1',
      ip: '192.168.55.2', port: 80, version: '2.1.0', source: 'mijia-account',
    }]);
    assert.deepEqual(calls.map(call => call.options.source), ['device', 'auto']);
    assert.deepEqual(calls[0].property, { siid: 2, piid: 2 });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('a selected gateway tunnel survives CLI exit and can be stopped from another call', { skip: process.platform === 'win32' }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'mivibe-tunnel-'));
  const setup = join(dir, 'mock-network.mjs');
  const fakeCloudflared = join(dir, 'cloudflared');
  const ip = '192.168.52.2';
  const url = 'https://test-hub.trycloudflare.com';
  const env = { ...process.env, XDG_CONFIG_HOME: dir, PATH: dir + delimiter + process.env.PATH, NODE_OPTIONS: '--import=' + pathToFileURL(setup).href };
  async function call(tool, args = {}) {
    const { stdout } = await run(process.execPath, [cli, 'call', tool, JSON.stringify(args)], { env, timeout: 15000 });
    return JSON.parse(stdout);
  }
  t.after(async () => {
    try {
      for (const { tunnelId } of (await call('tunnel.status')).tunnels) await call('tunnel.stop', { tunnelId });
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
  await writeFile(setup, `
import os from 'node:os';
import { syncBuiltinESMExports } from 'node:module';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
os.networkInterfaces = () => ({ wifi: [{ address: '192.168.52.1', cidr: '192.168.52.1/29' }] });
syncBuiltinESMExports();
let publicChecks = 0;
globalThis.fetch = async address => {
  const href = new URL(address).href;
  const isPublic = href === '${url}/';
  const active = existsSync(join(process.env.XDG_CONFIG_HOME, 'connector-active'));
  if (isPublic && (!active || (process.argv[1]?.endsWith('tunnel-worker.js') && !publicChecks++))) return new Response('', { status: 530 });
  if (isPublic || href === 'http://${ip}/') {
    return new Response('<html><head><title>米家自动化极客版</title></head></html>', {
      headers: { 'content-type': 'text/html', 'x-mijia-geek-version': '2.0.0' },
    });
  }
  return new Response('<html><head><title>Router</title></head></html>', { headers: { 'content-type': 'text/html' } });
};
`);
  await writeFile(fakeCloudflared, `#!/bin/sh
if [ "$1" = --version ]; then exit 0; fi
for arg do last="$arg"; done
[ "$last" = 'http://${ip}:80/' ] || exit 1
if [ ! -f "$XDG_CONFIG_HOME/first-attempt" ]; then
  touch "$XDG_CONFIG_HOME/first-attempt"
  echo 'quick tunnel provisioning failed with status 429' >&2
  exit 1
fi
touch "$XDG_CONFIG_HOME/connector-active"
trap 'rm -f "$XDG_CONFIG_HOME/connector-active"; exit 0' TERM
echo '|  ${url}  |' >&2
while :; do sleep 0.1; done
`, { mode: 0o700 });

  const found = await call('tunnel.discover');
  assert.equal(found.count, 1);
  assert.deepEqual(found.gateways, [{ ip, port: 80, version: '2.0.0' }]);
  await assert.rejects(call('tunnel.start', { ip: '192.168.52.3' }), /未返回米家自动化极客版/);
  const opened = await call('tunnel.start', { ip });
  assert.deepEqual(opened, { tunnelId: opened.tunnelId, ip, port: 80, status: 'running', url });
  assert.deepEqual(await call('tunnel.status'), { tunnels: [opened] });
  assert.deepEqual(await call('tunnel.start', { ip }), opened);
  assert.deepEqual(await call('tunnel.stop', { tunnelId: opened.tunnelId }), { tunnelId: opened.tunnelId, status: 'stopped' });
  assert.deepEqual(await call('tunnel.status'), { tunnels: [] });
});
