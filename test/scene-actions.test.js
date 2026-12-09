import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sceneTools } from '../src/scenes.js';

const homeId = '7', did = 'example-player', model = 'example.player';
const level = { name: 'level', siid: 2, piid: 1, format: 'uint8', valueRange: [1, 5, 2] };
const repeat = { name: 'repeat', siid: 2, piid: 2, format: 'bool' };
const text = { name: 'message', siid: 3, piid: 1, format: 'string' };
const action = { serviceName: 'player', name: 'play', siid: 2, aiid: 1, inputs: [level, repeat] };
const announce = { serviceName: 'speaker', name: 'play-text', siid: 3, aiid: 2, inputs: [text] };
const event = { serviceName: 'virtual-service', name: 'emit-virtual-event', siid: 3, aiid: 3, inputs: [text] };

function nativeCard(id, name, spec, inputs, plugin) {
  return { sa_id: id, name, type: 0, protocol_type: 2,
    spec_info: { service_name: spec.serviceName, pea_name: spec.name },
    payload: { command: model + '.action', value: { siid: spec.siid, aiid: spec.aiid, in: inputs }, plug_id: plugin } };
}

function fixture() {
  const fixed = nativeCard(1, '固定播放', action, [{ piid: 1, value: 5 }, { piid: 2, value: false }]);
  const mixed = nativeCard(2, '指定音量', action, [{ piid: 1 }, { piid: 2, value: true }]);
  const editable = nativeCard(3, '播放', action, [{ piid: 1, value: 1 }, { piid: 2 }], 'set_then_param');
  const message = nativeCard(4, '播报', announce, [{ piid: 1, value: '' }], 'SceneTTS');
  const signal = nativeCard(5, '发出事件', event, [{ piid: 1, value: '' }], 'set_then_param');
  const cards = [fixed, mixed, editable, message, signal,
    nativeCard(6, '交换顺序', action, [{ piid: 2 }, { piid: 1 }]),
    nativeCard(7, '超出范围', action, [{ piid: 1, value: 4 }, { piid: 2, value: false }]),
    { ...fixed, payload: { command: {} } }, { ...fixed, white_dids: {} }];
  const writes = [];
  const account = {
    client: {
      async listHomes() { return [{ id: homeId, uid: 42 }]; },
      async deviceSpec() { return { device: { did, home_id: homeId, name: '示例设备', model },
        properties: [level, repeat, text], actions: [action, announce, event] }; }
    },
    getActorUid: async () => '42',
    transport: { async request(path, body) {
      if (path.endsWith('/GetSceneTCAConfigV3')) return { TCA_list: { model_TCA_list: [{ model, value: { action_list: cards } }] } };
      if (path.endsWith('/GetSimpleSceneList')) return { manual_scene_info_list: [] };
      assert.ok(path.endsWith('/Edit'));
      writes.push(body.scene_action.actions.map(a => a.payload_json.value));
      return { scene_id: '1' };
    } },
  };
  return { account, writes, cards };
}

test('APP action card inputs follow the device spec and retain native argument coordinates', async () => {
  const { account, writes } = fixture();
  const { actions } = await sceneTools['scene.cards'](account, { homeId, did });
  assert.equal(actions.length, 5);
  const [fixed, mixed, editable, message, signal] = actions;
  assert.deepEqual(fixed.fixedInputs, [{ piid: 1, value: 5 }, { piid: 2, value: false }]);
  assert.deepEqual(mixed.inputs, [level]);
  assert.deepEqual(editable.inputs, [level, repeat]);
  const refs = [[fixed], [mixed, [3]], [editable, [1, true]], [message, ['开始播放']], [signal, ['播放完成']]];
  await sceneTools['scene.create'](account, { homeId, name: '示例播放', actions: refs.map(([card, inputs]) => ({
    did, cardId: card.cardId, ...(inputs ? { inputs } : {})
  })) });
  const [native] = writes;
  assert.deepEqual(native[0], { did, siid: 2, aiid: 1, in: [{ did, piid: 1, value: 5 }, { did, piid: 2, value: false }] });
  assert.deepEqual(native[1].in, [{ did, piid: 1, value: 3 }, { did, piid: 2, value: true }]);
  assert.deepEqual(native[2].in, [{ did, piid: 1, value: 1 }, { did, piid: 2, value: true }]);
  assert.deepEqual(native[3].in, [{ did, piid: 1, value: '开始播放' }]);
  assert.deepEqual(native[4].in, [{ did, piid: 1, siid: 0, value: '播放完成' }]);
});

test('an incorrect count, out-of-spec value or stale preset cannot create a scene', async () => {
  const { account, writes, cards } = fixture();
  const { actions: [fixed, mixed, editable, message, signal] } = await sceneTools['scene.cards'](account, { homeId, did });
  const create = (card, inputs) => sceneTools['scene.create'](account, {
    homeId, name: '示例', actions: [{ did, cardId: card.cardId, inputs }]
  });
  await assert.rejects(create(fixed, [1, true]), /inputs/);
  await assert.rejects(create(mixed, []), /inputs/);
  await assert.rejects(create(editable, [2, true]), /步长/);
  await assert.rejects(create(editable, [1, 'true']), /bool/);
  await assert.rejects(create(message, ['   ']), /characters/);
  await assert.rejects(create(signal, ['x'.repeat(501)]), /characters/);
  cards[0].payload.value.in[0].value = 3;
  await assert.rejects(create(fixed, []), /unavailable/);
  assert.deepEqual(writes, []);
});
