import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CloudClient } from '@eyaeya/xgg-core';
import { assertPropertyValue, deviceTools, inventoryTransport } from '../src/devices.js';

// A small, synthetic home behind the published SDK. No credentials or network.
const target = { homeId: '1', did: 'example-fan' };
const specType = 'urn:miot-spec-v2:device:fan:example';
const speed = { siid: 2, piid: 1 };
function account() {
  const fan = { did: target.did, name: '示例风扇', model: 'example.fan', spec_type: specType, isOnline: true };
  let value = 3;
  const writes = [];
  const transport = {
    async getSpec(type) {
      assert.equal(type, specType);
      return {
        type, description: 'Fan', services: [{
          iid: 2, type: 'urn:miot-spec-v2:service:fan', description: 'Fan',
          properties: [{
            iid: 1, type: 'urn:miot-spec-v2:property:fan-level', description: 'Speed',
            format: 'uint8', access: ['read', 'write'], 'value-range': [1, 5, 2]
          }],
          actions: [{ iid: 1, type: 'urn:miot-spec-v2:action:start', description: 'Start', in: [1] }]
        }]
      };
    },
    async request(path, body, options) {
      if (options?.mutation) writes.push({ path, body });
      switch (path) {
        case '/v2/homeroom/gethome_merged':
          return { homelist: [{ id: 1, uid: 42, name: '示例家庭', roomlist: [{ id: 2, name: '书房', dids: [fan.did] }] }] };
        case '/home/home_device_list':
          assert.equal(body.home_id, 1);
          return { device_info: [{ ...fan, token: 'discard-this-field' }] };
        case '/miotspec/prop/get':
          assert.equal(body.datasource, 2);
          return [{ ...body.params[0], code: 0, value }];
        case '/miotspec/prop/set':
          value = body.params[0].value;
          return [{ ...body.params[0], code: 0 }];
        case '/miotspec/action':
          return { ...body.params, code: 1 };
        case '/device/rename':
          assert.equal(body.did, fan.did);
          fan.name = body.newName;
          return true;
        default: throw new Error('Unexpected call ' + path);
      }
    }
  };
  return { client: new CloudClient(inventoryTransport(transport)), transport, writes };
}

test('discover, select, read, write, invoke and rename through the public SDK', async () => {
  const ctx = account();
  const homes = await deviceTools['home.list'](ctx, {});
  assert.deepEqual(homes, [{ homeId: '1', name: '示例家庭', rooms: [{ roomId: '2', name: '书房' }] }]);
  const [device] = await deviceTools['device.list'](ctx, target);
  assert.deepEqual(device, { ...target, name: '示例风扇', model: 'example.fan', roomId: '2', room: '书房', online: true });
  const spec = await deviceTools['device.spec'](ctx, target);
  assert.deepEqual(spec.device, device);
  assert.equal(spec.properties[0].access.includes('write'), true);
  assert.equal(spec.actions[0].inputs[0].piid, speed.piid);
  const get = () => deviceTools['device.get'](ctx, { ...target, ...speed, source: 'device' });
  assert.equal((await get()).value, 3);
  assert.equal((await deviceTools['device.set'](ctx, { ...target, ...speed, value: 5 })).confirmed, true);
  assert.equal((await get()).value, 5);
  const action = await deviceTools['device.action'](ctx, { ...target, siid: 2, aiid: 1, inputs: [5] });
  assert.equal(action.status, 'accepted');
  assert.equal(action.confirmed, false);
  const renamed = { ...target, name: '桌面风扇' };
  assert.deepEqual(await deviceTools['device.rename'](ctx, renamed), { ...renamed, changed: true, confirmed: true });
  assert.equal((await deviceTools['device.rename'](ctx, renamed)).changed, false);
  assert.deepEqual(ctx.writes.map(write => write.path), ['/miotspec/prop/set', '/miotspec/action', '/device/rename']);
});

test('unsuitable values, inputs and targets fail before sending any mutation', async () => {
  const ctx = account();
  await assert.rejects(deviceTools['device.set'](ctx, { ...target, ...speed, value: 2 }), /step/);
  await assert.rejects(deviceTools['device.action'](ctx, { ...target, siid: 2, aiid: 1 }), /count/);
  await assert.rejects(deviceTools['device.rename'](ctx, { ...target, homeId: '2', name: '改名' }), /not found/);
  assert.deepEqual(ctx.writes, []);
});

test('a lost rename reply is verified without replaying the write', async () => {
  const ctx = account();
  const write = ctx.transport.request.bind(ctx.transport);
  ctx.transport.request = async (...args) => {
    const result = await write(...args);
    if (args[0] === '/device/rename') throw Object.assign(new Error('Lost reply'), { code: 'NOT_CONFIRMED' });
    return result;
  };
  assert.equal((await deviceTools['device.rename'](ctx, { ...target, name: '桌面风扇' })).confirmed, true);
  assert.equal(ctx.writes.length, 1);
});

test('empty device page requires independent household membership evidence', async () => {
  for (const dids of [[], ['example-fan'], undefined]) {
    const transport = inventoryTransport({
      request: async path => path === '/v2/homeroom/gethome_merged'
        ? { homelist: [{ id: '1', uid: 42, name: 'Home', dids, roomlist: [] }] }
        : { device_info: null, has_more: false }
    });
    const result = new CloudClient(transport).listDevices('1');
    if (dids?.length === 0) assert.deepEqual(await result, []);
    else await assert.rejects(result, { code: 'SCHEMA' });
  }
});

test('scene values follow MIoT type, range, enumeration and step', () => {
  const property = { format: 'float', valueRange: [0, 1, 0.1] };
  assertPropertyValue(property, 0.3);
  for (const value of [0.35, '0.3', NaN, 2]) assert.throws(() => assertPropertyValue(property, value));
  assert.throws(() => assertPropertyValue({ format: 'uint8' }, 256));
  assert.throws(() => assertPropertyValue({ format: 'uint8' }, -1));
  assert.throws(() => assertPropertyValue({ format: 'int8' }, -129));
  assert.throws(() => assertPropertyValue({ format: 'bool' }, 1));
  assert.throws(() => assertPropertyValue({ format: 'string', valueList: [{ value: 'auto' }] }, 'other'));
});
