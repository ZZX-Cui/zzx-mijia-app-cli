import { assertPropertyValue } from './devices.js';

const comparisons = new Map([['in', '区间'], ['>', '高于'], ['<', '低于'], ['=', '等于']]);
const tags = new Map([['min', '<'], ['max', '>'], ['equal', '=']]);
const enabled = flag => flag === true || flag === 1;
const integer = value => Number.isSafeInteger(value) || (typeof value === 'string' && /^\d+$/.test(value) && Number.isSafeInteger(Number(value)));
const isBounds = value => Number.isFinite(value?.min) && Number.isFinite(value?.max) && value.min <= value.max;

function numericInput(property, min, max, step, unit) {
  if (!/^(?:u?int(?:8|16|32|64)?|float|double)$/.test(property.format) ||
      !isBounds({ min, max }) || !Number.isFinite(step) || step < 0) return;
  return { kind: 'number', min, max, step, unit: typeof unit === 'string' ? unit : '' };
}

export function decodeConditions(raw, device, spec) {
  if (!raw || raw.src !== 'device' || (raw.model && raw.model !== device.model) || typeof raw.key !== 'string' ||
      !integer(raw.sc_id) || Number(raw.sc_id) <= 0 || !integer(raw.protocol_type) || Number(raw.protocol_type) <= 0 ||
      !integer(raw.value_type) || !integer(raw.value_operation ?? 0) || !integer(raw.data_ver ?? 0)) return [];
  const sustained = enabled(raw.can_sustained);
  if ([101,103,104,108].includes(Number(raw.tr_id)) || !(Number(raw.tr_id) > 0 || raw.name_if || raw.name_if_v2 ||
      sustained || enabled(raw.is_condition_only) || enabled(raw.only_condition))) return [];
  const name = raw.name_if_v2 || raw.name_if || raw.name;
  if (typeof name !== 'string' || !name.trim()) return [];
  const prefix = 'prop.' + device.model + '.';
  const key = raw.key.startsWith(prefix) ? 'prop.' + raw.key.slice(prefix.length) : raw.key;
  const address = /^prop\.([1-9]\d*)\.([1-9]\d*)$/.exec(key);
  const property = address && spec.properties?.find(item => item.siid === Number(address[1]) && item.piid === Number(address[2]));
  if (!property?.access?.some(mode => mode === 'read' || mode === 'notify')) return [];
  const base = { name, key, sustained, scId: Number(raw.sc_id), protocol: Number(raw.protocol_type),
    operation: Number(raw.value_operation ?? 0), version: Number(raw.data_ver ?? 0) };
  const attr = [raw.attr_new, raw.attr].find(row => row && Object.keys(row).length);
  if (attr) {
    const p = attr.params;
    if (!p) return [];
    const field = numericInput(property, p.min_val, p.max_val, p.interval, p.degree || property.unit);
    if (!field) return [];
    const choices = p.opt_list ?? attr.opt_list;
    if (choices != null) {
      if (!Array.isArray(choices) || !integer(attr.attr_id)) return [];
      return choices.filter(c => c && comparisons.has(c.opt) && integer(c.id)).map(c => ({
        ...base, name: name + ' · ' + comparisons.get(c.opt), wireName: raw.name || name,
        input: { ...field, kind: c.opt === 'in' ? 'range' : 'number' }, operator: c.opt,
        optionIds: [{ kid: Number(attr.attr_id), vid: Number(c.id) }]
      }));
    }
    const operator = tags.get(p.json_val_tag);
    if (!operator) return [];
    const bound = operator === '<' ? (raw.value?.min ?? field.min) : (raw.value?.max ?? field.max);
    if (!Number.isFinite(bound)) return [];
    return [{ ...base, input: field, operator, bound }];
  }
  if (isBounds(raw.value) && raw.plug_id) {
    const field = numericInput(property, raw.value.min, raw.value.max, property.valueRange?.[2] ?? 1, property.unit);
    return field ? [{ ...base, input: { ...field, kind: 'range' }, operator: 'in' }] : [];
  }
  if (raw.need_fill || Number(raw.value_type) === 99 || raw.value == null) return [];
  if (Number(raw.value_type) === 3 && isBounds(raw.value)) {
    if (!numericInput(property, raw.value.min, raw.value.max, 0)) return [];
  } else {
    try { assertPropertyValue(property, raw.value); } catch { return []; }
  }
  return [{ ...base, valueType: Number(raw.value_type), input: { kind: 'fixed', fixedValue: raw.value } }];
}

export function describeCondition({ name, key, input, sustained, operator }) {
  return { name, key, input, sustained, ...(operator && { operator }) };
}

function checkNumber(n, { min, max, step }) {
  if (!Number.isFinite(n) || n < min || n > max ||
      (step > 0 && Math.abs((n - min) / step - Math.round((n - min) / step)) > 1e-7)) {
    throw new Error('条件值须符合米家卡片的数值范围和步长。');
  }
  return n;
}

function wireValue({ input, operator, bound }, value) {
  if (input.kind === 'fixed') {
    if (value !== undefined) throw new Error('固定条件无需填写值。');
    return input.fixedValue;
  }
  if (operator === 'in') {
    if (!Array.isArray(value) || value.length !== 2 || value[0] > value[1]) throw new Error('区间条件需要依次填写下界、上界。');
    return { min: checkNumber(value[0], input), max: checkNumber(value[1], input) };
  }
  const n = checkNumber(value, input);
  if (operator === '=') return n;
  const interval = operator === '>' ? { min: n, max: bound ?? input.max } : { min: bound ?? input.min, max: n };
  if (!isBounds(interval)) throw new Error('条件上下界超出卡片区间。');
  return interval;
}

export function wireCondition(card, device, { value, durationSeconds = 0 }, index) {
  if (!Number.isInteger(durationSeconds) || durationSeconds < 0 || durationSeconds > 86400 ||
      (durationSeconds > 0 && !card.sustained)) throw new Error('条件不支持所填持续时间（秒）。');
  const result = wireValue(card, value);
  const valueType = card.valueType ?? (typeof result === 'object' ? 3 : Number.isInteger(result) ? 1 : 2);
  return { id: 0, order: index + 1, src: 'device', key: card.key, extra: '', name: card.wireName || card.name,
    value: '', value_type: valueType, extra_json: { did: device.did, model: device.model, device_name: device.name },
    value_json: result, protocol_type: card.protocol, sc_id: card.scId, from: 1, value_operation: card.operation,
    std_sc_id: '', duration: durationSeconds, option_ids: card.optionIds ?? [], data_ver: card.version, need_fill: 0 };
}
