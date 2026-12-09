import { randomBytes } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import * as sdk from '@eyaeya/xgg-core';
import { assertPropertyValue } from './devices.js';

const id = { type: 'string', minLength: 1 };
const ruleId = { type: 'string', pattern: '^[A-Za-z0-9]{1,64}$' };
const scope = { homeId: id, gatewayDid: id };
const object = properties => ({ type: 'object', additionalProperties: false, properties, required: Object.keys(properties) });
const describe = (description, properties) => ({ description, inputSchema: object(properties) });
const index = { type: 'integer', minimum: 1 };
const value = { anyOf: [{ type: 'boolean' }, { type: 'number' }, { type: 'string' }] };
const graphSchema = object({ id: ruleId, cfg: { type: 'object' }, nodes: { type: 'array', minItems: 1, maxItems: 512, items: { type: 'object' } } });

export const geekSchemas = {
  'geek.list': describe('List rules on this home’s paired Central Hub.', scope),
  'geek.get': describe('Read a native rule graph and its configuration from the Central Hub.', { ...scope, ruleId }),
  'geek.create': describe('Create a daily Central Hub rule with device property outputs. Time is local to the hub.', {
    ...scope, name: { type: 'string', minLength: 1, maxLength: 100 },
    at: { type: 'string', pattern: '^([01][0-9]|2[0-3]):[0-5][0-9]$' },
    actions: { type: 'array', minItems: 1, maxItems: 64, items: object({ did: id, siid: index, piid: index, value }) },
  }),
  'geek.graph.create': describe('Validate and create a new native Central Hub graph. Use a new alphanumeric id and name. Learn node shapes from geek.get.', { ...scope, graph: graphSchema }),
};

export function hubSocketUrl(url) {
  const address = new URL(url);
  if (!['http:', 'https:'].includes(address.protocol) || address.username || address.password) {
    throw new Error('Invalid Central Hub origin returned by Mi Home.');
  }
  return sdk.toWsUrl(address.origin);
}

async function connectHub(account, gatewayDid) {
  const path = '/home/rpc/' + encodeURIComponent(gatewayDid);
  const get = method => account.transport.request(path, { method, params: [] });
  const { url } = await get('miIO.get_autowebconfig_url');
  const socketUrl = hubSocketUrl(url);
  const { passcode } = await get('miIO.get_central_link_passcode');
  if (typeof passcode !== 'string' || !/^\d{6,8}$/.test(passcode)) throw new Error('Pairing code unavailable from Mi Home.');
  const socket = await sdk.connectWs({ url: socketUrl, connectTimeoutMs: 15000 });
  let timer;
  try {
    const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Central Hub pairing timed out.')), 30000); });
    const handshake = await Promise.race([timeout, sdk.runPasscodeHandshake({ passcode, transport: socket })]);
    const channel = new sdk.SessionChannel({ send: handshake.clientSend, recv: handshake.clientRecv });
    const router = new sdk.JsonRpcRouter({ transport: socket, channel, defaultTimeoutMs: 15000 });
    router.start();
    return router;
  } catch (error) {
    await socket.close();
    throw error;
  } finally { clearTimeout(timer); }
}

function checkRuleId(value) {
  if (typeof value !== 'string' || !new RegExp(ruleId.pattern).test(value)) throw new Error('Invalid Central Hub rule ID.');
}

async function rules(router) {
  const list = await router.request('/api/getGraphList', {});
  if (!Array.isArray(list) || list.some(row => !row || typeof row.id !== 'string')) throw new Error('Invalid Central Hub rule list.');
  return list;
}

function target(ctx, did) {
  const cloud = ctx.devices.get(did);
  const local = Object.hasOwn(ctx.local, did) ? ctx.local[did] : null;
  if (!cloud?.spec_type || !local || cloud.model !== local.model || cloud.spec_type !== local.urn ||
      (local.associatedHomeId && String(local.associatedHomeId) !== ctx.homeId)) throw new Error('Device is not available on the selected home and hub.');
  return local;
}

function config(id, name) {
  return { id, uiType: 'rule', enable: true, userData: { name, transform: { x: 0, y: 0, scale: 1, rotate: 0 }, version: 0, tags: [], lastUpdateTime: 0 } };
}

async function daily(account, ctx, args) {
  if (typeof args.name !== 'string' || !args.name.trim() || args.name.length > 100 ||
      !/^([01]\d|2[0-3]):[0-5]\d$/.test(args.at) || !Array.isArray(args.actions) || !args.actions.length || args.actions.length > 64) {
    throw new Error('Specify a rule name, daily time HH:MM and one or more actions.');
  }
  const [hour, minute] = args.at.split(':').map(Number);
  const id = 'r' + randomBytes(12).toString('hex');
  const pos = (x,y) => ({ x, y, width: 240, height: 140 });
  const alarm = { id: id + 'alarm', type: 'alarmClock',
    cfg: { pos: pos(0,0), name: 'alarmClock', version: 1, happenType: 'periodicAlarm', tempOffset: 0 },
    inputs: {}, outputs: { output: [] }, props: { type: 'periodicAlarm', isSunset: false, hour, minute, second: 0, filter: {} } };
  const nodes = [alarm];
  for (const [i, action] of args.actions.entries()) {
    const local = target(ctx, action.did);
    const spec = await account.client.deviceSpec({ homeId: ctx.homeId, did: action.did });
    const p = spec.properties.find(p => p.siid === action.siid && p.piid === action.piid && p.access.includes('write'));
    if (!p) throw new Error('Select a writable property from device.spec.');
    assertPropertyValue(p, action.value);
    const node = { id: id + 'out' + i, type: 'deviceOutput',
      cfg: { pos: pos(320,200*i), name: 'deviceOutput', version: 1, urn: local.urn },
      inputs: { trigger: null }, outputs: { output: [] },
      props: { did: action.did, siid: p.siid, piid: p.piid, value: action.value } };
    alarm.outputs.output.push(node.id + '.trigger');
    nodes.push(node);
  }
  return { id, cfg: config(id, args.name.trim()), nodes };
}

async function readGraph(router, id) {
  checkRuleId(id);
  const cfg = (await rules(router)).find(row => row.id === id);
  if (!cfg) throw new Error('Central Hub rule not found.');
  const body = await router.request('/api/getGraph', { id });
  if (body?.id !== id || !Array.isArray(body.nodes)) throw new Error('Unrecognized Central Hub rule.');
  return { id, cfg, nodes: body.nodes };
}

async function saveGraph(account, ctx, graph) {
  checkRuleId(graph?.id);
  const { id, cfg, nodes } = graph;
  if (cfg?.id !== id || cfg.uiType !== 'rule' || typeof cfg.enable !== 'boolean' ||
      typeof cfg.userData?.name !== 'string' || !cfg.userData.name.trim() || !Array.isArray(nodes) || !nodes.length || nodes.length > 512) {
    throw new Error('Expected a named native rule with matching cfg.id and nodes.');
  }
  const transform = cfg.userData.transform;
  if (!transform || !['x','y','scale','rotate'].every(k => Number.isFinite(transform[k])) ||
      !Number.isFinite(cfg.userData.lastUpdateTime)) throw new Error('Invalid native rule configuration.');
  for (const node of nodes) {
    if (!sdk.nodeSchemaForType(node?.type)?.safeParse(node).success) throw new Error('Unsupported or invalid Central Hub node.');
    if (node.type.startsWith('device')) {
      const local = target(ctx, node.props.did);
      if (node.cfg.urn !== local.urn) throw new Error('Node specification differs from the selected device.');
    }
  }
  const lint = sdk.lintGraph({ graph, strict: true, devices: ctx.local }).find(issue => issue.severity === 'error');
  if (lint) throw new Error(lint.message);
  await sdk.validateGraphOrThrow({
    graph, getDevice: async did => target(ctx, did),
    getDeviceSpec: async urn => {
      const spec = await account.transport.getSpec(urn);
      if (spec?.type !== urn || !Array.isArray(spec.services)) throw new Error('Unexpected device specification.');
      return spec;
    },
    listAvailVars: async () => {
      const { scopes } = await ctx.router.request('/api/getVarScopeList', {});
      if (!Array.isArray(scopes)) throw new Error('Central Hub variable scopes unavailable.');
      const available = [];
      for (const scope of ['global', 'R' + id].filter(s => scopes.includes(s))) {
        const variables = await ctx.router.request('/api/getVarList', { scope });
        for (const [id, variable] of Object.entries(variables)) available.push({ scope, id, type: variable.type });
      }
      return available;
    },
    requireCanonicalDeviceOutputVariableRefs: true,
  });
  if ((await rules(ctx.router)).some(r => r.id === id || r.userData?.name === cfg.userData.name)) {
    throw new Error('A Central Hub rule with this name or ID already exists.');
  }
  try { await ctx.router.request('/api/setGraph', { id, cfg, nodes }); }
  catch (error) {
    if (error.code === 'GATEWAY' || error.code === 'AUTH_REQUIRED') throw error;
    // A transmission failure can follow a committed write. Resolve it by reading the assigned ID.
  }
  try {
    const readback = await readGraph(ctx.router, id);
    if (readback.cfg.userData.name === cfg.userData.name && readback.cfg.enable === cfg.enable &&
        isDeepStrictEqual(readback.nodes, nodes)) {
      return { ruleId: id, name: cfg.userData.name, status: 'confirmed' };
    }
  } catch {
    // The write must not be replayed when the hub cannot answer the readback.
  }
  throw Object.assign(new Error('Rule ' + id + ' could not be confirmed. Check geek.get before repeating.'), { code: 'NOT_CONFIRMED' });
}

// The injectable connector accepts a home-scoped gateway DID, never a URL from tool input.
export function createGeekTools(connector = connectHub) {
  const run = operation => async (account, args) => {
    const { homeId, gatewayDid } = args;
    if (typeof homeId !== 'string' || !homeId || typeof gatewayDid !== 'string' || !/^[A-Za-z0-9._-]+$/.test(gatewayDid)) throw new Error('Select a home and gateway.');
    const devices = new Map((await account.client.listDevices(homeId)).filter(d => d.home_id === homeId).map(d => [d.did, d]));
    const hub = devices.get(gatewayDid);
    if (!hub || hub.isOnline === false || !(/:device:(?:gateway|hub|central-hub):/.test(hub.spec_type) || /(?:^|[._-])(?:hub|gateway)(?:[._-]|$)/i.test(hub.model))) {
      throw new Error('Select an available Central Hub from device.list.');
    }
    const router = await connector(account, gatewayDid);
    try {
      const { devList: local } = await router.request('/api/getDevList', {});
      if (!local || !Object.hasOwn(local, gatewayDid)) throw new Error('Paired hub does not match the selected gateway.');
      return await operation(account, { router, local, homeId, devices }, args);
    } finally { await router.stop(); }
  };
  return {
    'geek.list': run(async (_, ctx) => (await rules(ctx.router)).map(r => ({ ruleId: r.id, name: r.userData?.name, enabled: r.enable }))),
    'geek.get': run((_, ctx, { ruleId }) => readGraph(ctx.router, ruleId)),
    'geek.create': run(async (account, ctx, args) => saveGraph(account, ctx, await daily(account, ctx, args))),
    'geek.graph.create': run((account, ctx, { graph }) => saveGraph(account, ctx, graph)),
  };
}

export const geekTools = createGeekTools();
