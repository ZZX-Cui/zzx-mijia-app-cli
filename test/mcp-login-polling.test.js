import assert from 'node:assert/strict';
import test from 'node:test';
import { createLoginMonitor } from '../src/mcp.js';

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

async function eventually(predicate, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await wait(10);
  }
  assert.fail('condition was not met before the timeout');
}

const future = seconds => new Date(Date.now() + seconds * 1000).toISOString();

test('login monitor polls as soon as the QR is shown and stops on authentication', async () => {
  let polls = 0;
  const monitor = createLoginMonitor({
    poll: async () => ({ authenticated: ++polls >= 2 }),
    now: () => 0,
    retryMs: 0,
  });
  assert.equal(monitor.state.status, 'idle');
  monitor.start(future(120));
  await eventually(() => polls >= 2);
  await eventually(() => monitor.state.authenticated);
  assert.equal(monitor.state.status, 'authenticated');
  assert.equal(monitor.state.error, null);
  assert.equal(polls, 2);
});

test('login monitor marks an expired QR session and can be reset', async () => {
  const monitor = createLoginMonitor({
    poll: async () => { throw Object.assign(new Error('Cloud QR authorization expired; run xgg cloud login again'), { details: { reason: 'qr-expired' } }); },
    now: () => 0,
    retryMs: 0,
  });
  monitor.start(future(120));
  await eventually(() => monitor.state.status === 'expired');
  assert.equal(monitor.state.authenticated, false);
  assert.match(monitor.state.error, /QR authorization expired/);
  monitor.reset();
  assert.equal(monitor.state.status, 'idle');
  assert.equal(monitor.state.expiresAt, 0);
});

test('a newer QR supersedes the previous polling loop', async () => {
  let releaseFirst;
  const first = new Promise(resolve => { releaseFirst = resolve; });
  let polls = 0;
  const monitor = createLoginMonitor({
    poll: () => (++polls === 1 ? first : Promise.resolve({ authenticated: true })),
    now: () => 0,
    retryMs: 0,
  });
  const secondExpiry = future(240);
  monitor.start(future(120));
  monitor.start(secondExpiry);
  await eventually(() => monitor.state.authenticated);
  releaseFirst({ authenticated: false });
  await wait(20);
  assert.equal(monitor.state.status, 'authenticated');
  assert.equal(monitor.state.expiresAt, new Date(secondExpiry).getTime());
});
