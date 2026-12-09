import assert from 'node:assert/strict';
import test from 'node:test';
import { decodeConditions, describeCondition, wireCondition } from '../src/conditions.js';

const device = { did: 'example', model: 'example.sensor', name: '测试传感器' };
const spec = { properties: [
  { siid: 2, piid: 1, format: 'bool', access: ['read'] },
  { siid: 2, piid: 2, format: 'float', unit: '°C', valueRange: [-10, 40, 0.5], access: ['notify'] },
] };
const fixed = { src: 'device', key: 'prop.example.sensor.2.1', name_if: '已开启',
  sc_id: 1, value_type: 4, value: true, protocol_type: 2, can_sustained: true };
const numeric = { ...fixed, key: 'prop.2.2', name_if: '温度', value_type: 99, value: { min: -10, max: 40 } };
const params = { min_val: -5, max_val: 35, interval: 0.5 };
const decode = raw => decodeConditions(raw, device, spec);

test('fixed state reflects discovered spec and card eligibility; duration is in seconds', () => {
  const [card] = decode(fixed);
  assert.deepEqual(describeCondition(card), {
    key: 'prop.2.1', name: '已开启', input: { kind: 'fixed', fixedValue: true }, sustained: true
  });
  const row = wireCondition(card, device, { durationSeconds: 30 }, 2);
  assert.deepEqual([row.order, row.id, row.duration, row.value_type, row.value_json, row.extra_json.did],
    [3, 0, 30, 4, true, device.did]);
  assert.throws(() => wireCondition(card, device, { value: false }, 0));
  for (const durationSeconds of [-1, 0.5, 86401]) assert.throws(() => wireCondition(card, device, { durationSeconds }, 0));
  const [noDuration] = decode({ ...fixed, can_sustained: false });
  assert.throws(() => wireCondition(noDuration, device, { durationSeconds: 1 }, 0));
  for (const invalid of [{ model: 'other' }, { key: 'prop.9.9' }, { key: 'event.2.1' }, { sc_id: null },
      { name_if: '', can_sustained: false, name: '触发' }, { tr_id: 101 }, { value: 'invalid' }, { value_type: 99 }]) {
    assert.deepEqual(decode({ ...fixed, ...invalid }), []);
  }
});

test('single-bound and equality cards preserve the cloud bound and validated numeric encoding', () => {
  for (const [tag, expected, type] of [['equal', 1.5, 2], ['min', { min: -10, max: 1.5 }, 3], ['max', { min: 1.5, max: 40 }, 3]]) {
    const [card] = decode({ ...numeric, attr_new: { params: { ...params, json_val_tag: tag } } });
    const row = wireCondition(card, device, { value: 1.5 }, 0);
    assert.deepEqual(row.value_json, expected);
    assert.equal(row.value_type, type);
    for (const value of [undefined, 36, 0.1, '1.5']) assert.throws(() => wireCondition(card, device, { value }, 0));
  }
});

test('native comparison options retain their selected option IDs and emit typed bounds', () => {
  const options = ['in', '>', '<', '='].map((opt, id) => ({ opt, id }));
  const cards = decode({ ...numeric, attr: { attr_id: 12, params: { ...params, opt_list: [...options, { opt: 'unknown', id: 5 }] } } });
  assert.equal(cards.length, 4);
  for (const [i, expected] of [{ min: 1, max: 3 }, { min: 1, max: 35 }, { min: -5, max: 1 }, 1].entries()) {
    const row = wireCondition(cards[i], device, { value: i === 0 ? [1, 3] : 1 }, 0);
    assert.deepEqual(row.option_ids, [{ kid: 12, vid: i }]);
    assert.deepEqual(row.value_json, expected);
  }
  const [range] = decode({ ...numeric, plug_id: 'example-range' });
  assert.equal(describeCondition(range).input.kind, 'range');
  assert.deepEqual(wireCondition(range, device, { value: [1, 1.5] }, 0).value_json, { min: 1, max: 1.5 });
  for (const value of [[3, 1], [0, 0.1], 3, [1]]) assert.throws(() => wireCondition(range, device, { value }, 0));
});
