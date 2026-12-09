import { createHash } from 'node:crypto';
import { assertPropertyValue } from './devices.js';
import { decodeConditions, describeCondition, wireCondition } from './conditions.js';
import { geekSchemas, geekTools } from './geek.js';

const service = '/appgateway/miot/appsceneservice/AppSceneService/';
const id = { type: 'string', minLength: 1 };
const name = { type: 'string', minLength: 1, maxLength: 100 };
const at = { type: 'string', pattern: '^([01][0-9]|2[0-3]):[0-5][0-9]$' };
const object = (properties, required = Object.keys(properties)) => ({
  type: 'object', properties, required, additionalProperties: false,
});
const tool = (description, inputSchema) => ({ description, inputSchema });
const delaySeconds = { type: 'integer', minimum: 0, description: 'Seconds from scene start.' };
const cardAction = object({
  did: id, cardId: id, value: { type: 'number' },
  inputs: { type: 'array', items: { anyOf: [{ type: 'number' }, { type: 'boolean' }, { type: 'string' }] },
    description: 'Values for scene.cards inputs, in the listed order. Fixed inputs are supplied by the card.' },
  delaySeconds,
}, ['did', 'cardId']);
const actionRef = { oneOf: [cardAction, object({
  sceneId: { ...id, description: 'ID of a manual scene returned by scene.list in this home.' }, delaySeconds,
}, ['sceneId'])] };
const definition = {
  homeId: id, name, actions: { type: 'array', items: actionRef, minItems: 1, maxItems: 64 },
  timeZone: { type: 'string', description: 'IANA timezone, defaults to Asia/Shanghai.' },
};
const trigger = { oneOf: [
  object({ type: { const: 'daily' }, at }),
  object({ type: { const: 'device' }, did: id, cardId: id, value: { type: 'number' } }, ['type','did','cardId']),
] };

const condition = object({
  did: id, cardId: id,
  value: { anyOf: [{ type: 'number' }, { type: 'array', minItems: 2, maxItems: 2, items: { type: 'number' } }] },
  durationSeconds: { type: 'integer', minimum: 0, maximum: 86400 },
}, ['did','cardId']);
const automation = {
  ...definition,
  trigger: { anyOf: [trigger, { type: 'array', minItems: 1, maxItems: 64, items: trigger }], description: '任一触发器发生时评估条件。' },
  conditions: { type: 'array', minItems: 1, maxItems: 64, items: condition },
  conditionMode: { enum: ['all', 'any'], default: 'all' },
  elseActions: { ...definition.actions, description: '触发后条件未满足时执行的动作。' },
  activeWindow: object({
    from: at, to: at,
    weekdays: { type: 'array', minItems: 1, maxItems: 7, uniqueItems: true, items: { type: 'integer', minimum: 0, maximum: 6 }, description: '0 为星期日，1 为星期一。' },
  }, []),
};

export const sceneSchemas = {
  'scene.list': tool('List manual scenes, automations and voice scenes in this home.', object({ homeId: id })),
  'scene.get': tool('读取所选米家场景的名称、启用状态、触发器、条件、动作和生效时间。', object({ homeId: id, sceneId: id })),
  'scene.cards': tool('读取设备可用的触发、状态条件和动作卡，返回创建规则所需的 cardId。', object({ homeId: id, did: id })),
  'scene.create': tool('用设备动作或已有手动场景创建有序的手动场景。', object(definition, ['homeId','name','actions'])),
  'automation.create': tool('用定时或设备卡触发米家自动化。可组合多个触发器、全部或任一状态条件和否则动作。', object(automation, ['homeId','name','actions','trigger'])),
  'scene.run': tool('Run a manual scene by its ID in the selected home.', object({ homeId: id, sceneId: id })),
  ...geekSchemas,
};

async function resolveHome(account, homeId) {
  const matches = (await account.client.listHomes()).filter(home => home.id === homeId);
  if (matches.length !== 1 || matches[0].uid == null) throw new Error('Select one home from home.list.');
  return { homeId, ownerUid: String(matches[0].uid) };
}

async function listScenes(account, home) {
  const result = await account.transport.request(service + 'GetSimpleSceneList', {
    app_version: 20, get_type: 2, home_id: home.homeId, owner_uid: home.ownerUid,
  });
  const raw = result?.data ?? result;
  const kinds = { manual_scene_info_list: 'manual', auto_scene_info_list: 'automation', voice_scene_info_list: 'voice' };
  if (!Object.keys(kinds).some(key => Array.isArray(raw?.[key]))) throw new Error('Unrecognized scene list.');
  return Object.entries(kinds).flatMap(([key, kind]) => {
    if (raw[key] === undefined) return [];
    if (!Array.isArray(raw[key])) throw new Error('Incomplete scene list.');
    return raw[key].map(row => {
      if (row.scene_id == null || (row.home_id != null && String(row.home_id) !== home.homeId)) {
        throw new Error('Unexpected scene identity in cloud response.');
      }
      return { sceneId: String(row.scene_id), name: row.name, kind };
    });
  });
}

// The cloud sometimes encodes individual behavior sections as JSON strings.
function section(raw) {
  if (typeof raw === 'string' && raw.trim() === 'null') return null;
  if (typeof raw !== 'string' || !['{','['].includes(raw.trim()[0])) return raw;
  return JSON.parse(raw);
}

const behaviorKeys = new Set([
  'express','triggers','conditions','actions','mode','order','type','src','key','name','id','duration','from',
  'value','value_type','value_operation','protocol_type','sc_id','sa_id','option_ids','kid','vid','data_ver',
  'extra_json','value_json','payload_json','group_id','did','device_name','model','sub_props','attr',
  'min','max','siid','piid','eiid','aiid','in','command','command_type','delay_time','scene_id','room_id',
  'title','desc','to','filter','extra','time_zone','std_sa_id','std_sc_id','use_title','alias','voice_alias',
]);

function behavior(value) {
  if (Array.isArray(value)) return value.map(behavior);
  if (value === null || typeof value !== 'object') return value;
  const visible = {};
  for (const [key, raw] of Object.entries(value)) {
    if (!behaviorKeys.has(key)) continue;
    visible[key] = behavior(key.endsWith('_json') || ['value','filter','extra'].includes(key) ? section(raw) : raw);
  }
  return visible;
}

async function getScene(account, { homeId, sceneId }) {
  const home = await resolveHome(account, homeId);
  const matches = (await listScenes(account, home)).filter(s => s.sceneId === sceneId);
  if (matches.length !== 1) throw new Error('Select a unique scene from scene.list in this home.');
  const result = await account.transport.request(service + 'GetSceneList', {
    app_version: 20, get_type: 2, home_id: homeId, owner_uid: home.ownerUid,
  });
  const raw = result?.data ?? result;
  const list = Array.isArray(raw) ? raw : raw?.scene_info_list;
  if (!Array.isArray(list)) throw new Error('Unrecognized scene definition list.');
  const rows = list.filter(s => s && String(s.scene_id) === sceneId);
  if (rows.length !== 1 || rows[0].home_id != null && String(rows[0].home_id) !== homeId) {
    throw new Error('Scene definition unavailable in the selected home.');
  }
  const row = rows[0], definition = {};
  for (const key of ['scene_trigger','scene_condition','scene_action','scene_else_action','timewindow']) {
    if (row[key] != null && row[key] !== '') {
      const parsed = section(row[key]);
      if (parsed !== null && (typeof parsed !== 'object' || Array.isArray(parsed))) throw new Error('Unrecognized behavior section.');
      definition[key] = behavior(parsed);
    }
  }
  return { ...matches[0], ...(row.enable != null ? { enabled: row.enable === true || row.enable === 1 || row.enable === '1' } : {}), definition };
}

function applies(card, device) {
  return card && (!card.model || card.model === device.model)
    && [card.black_dids, card.white_dids].every(ids => ids == null || Array.isArray(ids))
    && !card.black_dids?.some(id => String(id) === device.did)
    && (!card.white_dids?.length || card.white_dids.some(id => String(id) === device.did));
}

function decodeAction(card, spec) {
  const { device } = spec;
  const payload = card?.payload;
  if (!applies(card, device) || !card.name || Number(card.type) !== 0 || Number(card.protocol_type) !== 2 ||
      !Number.isSafeInteger(Number(card.sa_id)) || Number(card.sa_id) <= 0 || typeof payload?.command !== 'string') return;
  const prefix = device.model + '.';
  const command = payload.command.startsWith(prefix) ? payload.command.slice(prefix.length) : payload.command;
  if (command === 'action') {
    const slot = payload.value;
    if (payload.attr || !Array.isArray(slot?.in)) return;
    const action = spec.actions.find(a => a.siid === slot.siid && a.aiid === slot.aiid);
    if (!action || action.inputs.length !== slot.in.length ||
        (card.spec_info?.pea_name && card.spec_info.pea_name !== action.name) ||
        (card.spec_info?.service_name && card.spec_info.service_name !== action.serviceName)) return;
    if (payload.plug_id && !['set_then_param', 'SceneTTS'].includes(payload.plug_id)) return;
    if (payload.plug_id === 'SceneTTS' && (action.name !== 'play-text' || action.inputs.length !== 1 ||
        action.inputs[0].format !== 'string')) return;
    const fields = [];
    for (const [i, property] of action.inputs.entries()) {
      const input = slot.in[i];
      if (input?.piid !== property.piid) return;
      if (!payload.plug_id && input.value != null && !(property.format === 'string' && input.value === '')) {
        try { assertPropertyValue(property, input.value); } catch { return; }
        fields.push({ property, fixed: input.value });
      } else {
        fields.push({ property });
      }
    }
    const virtualEvent = payload.plug_id === 'set_then_param' && action.name === 'emit-virtual-event' &&
      action.serviceName === 'virtual-service' && fields.length === 1 && fields[0].property.format === 'string';
    if (virtualEvent || payload.plug_id === 'SceneTTS') fields[0].textLimit = 500;
    return { name: card.name, saId: Number(card.sa_id), command, siid: slot.siid, aiid: slot.aiid, fields, virtualEvent };
  }
  if (command !== 'set_properties' || payload.plug_id || !Array.isArray(payload.value) || payload.value.length !== 1) return;
  const [slot] = payload.value;
  const property = spec.properties.find(p => p.siid === slot?.siid && p.piid === slot.piid && p.access.includes('write'));
  if (!property) return;
  const base = { name: card.name, saId: Number(card.sa_id), command, siid: slot.siid, piid: slot.piid, property };
  if (!payload.attr) {
    try { assertPropertyValue(property, slot.value); } catch { return; }
    return { ...base, value: slot.value };
  }
  const params = payload.attr.params;
  if (payload.attr.attr_id !== 2001 || params?.json_val_tag !== 'equal' ||
      ![params.min_val, params.max_val, params.interval].every(Number.isFinite) || params.min_val > params.max_val || params.interval < 0) return;
  return { ...base, range: [params.min_val, params.max_val, params.interval] };
}

function decodeTrigger(card, device) {
  if (!applies(card, device) || card.src !== 'device' || !Number.isSafeInteger(Number(card.sc_id)) ||
      Number(card.sc_id) <= 0 || card.need_fill || card.is_condition_only || card.only_condition || card.is_trigger === false) return [];
  if (typeof card.key !== 'string') return [];
  const key = card.key.replace('event.' + device.model + '.', 'event.').replace('prop.' + device.model + '.', 'prop.');
  const protocol = Number(card.protocol_type);
  const valueType = Number(card.value_type);
  if (!/^(prop|event)\.\d+\.\d+$/.test(key) || !Number.isInteger(protocol) || protocol <= 0 || !Number.isInteger(valueType)) return [];
  const name = card.name_when_v2 || card.name_when || card.name;
  if (typeof name !== 'string' || !name.trim()) return [];
  const base = { name, key, valueType, scId: Number(card.sc_id), protocol,
    operation: Number(card.value_operation || 0), version: Number(card.data_ver || 0) };
  const attr = [card.attr_new, card.attr].find(a => a && Object.keys(a).length);
  if (attr) {
    const p = attr.params;
    if (!p || ![p.min_val,p.max_val,p.interval].every(Number.isFinite) || p.min_val > p.max_val || p.interval < 0) return [];
    const range = [p.min_val, p.max_val, p.interval];
    const unit = p.degree || '';
    const choices = p.opt_list ?? attr.opt_list;
    if (Array.isArray(choices)) {
      if (!Number.isInteger(attr.attr_id)) return [];
      return choices.filter(o => o && ['>','<','='].includes(o.opt) && o.id != null && Number.isInteger(Number(o.id)))
        .map(o => ({ ...base, range, unit, operator: o.opt, optionIds: [{ kid: attr.attr_id, vid: Number(o.id) }] }));
    }
    const operator = { equal: '=', min: '<', max: '>' }[p.json_val_tag];
    return operator ? [{ ...base, range, unit, operator, optionIds: [] }] : [];
  }
  const value = card.value;
  const attributes = value?.sub_props?.attr;
  const fixed = valueType === 5 || [1,2,4].includes(valueType) && (typeof value === 'boolean' || Number.isFinite(value)) ||
    valueType === 3 && Number.isFinite(value?.min) && Number.isFinite(value?.max) && value.min <= value.max ||
    valueType === 6 && Array.isArray(attributes) && attributes.length && attributes.every(a => a?.key && a.value != null);
  return !card.plug_id && fixed ? [{ ...base, value: value ?? '' }] : [];
}

function checkRange(value, [min, max, step]) {
  if (!Number.isFinite(value) || value < min || value > max ||
      step > 0 && Math.abs((value - min) / step - Math.round((value - min) / step)) > 1e-7) {
    throw new Error('Value outside scene card range or step.');
  }
}

function cardId(device, card) {
  return createHash('sha256').update(JSON.stringify([device.did, device.model, card])).digest('hex').slice(0, 24);
}

async function catalogue(account, home, did) {
  const spec = await account.client.deviceSpec({ homeId: home.homeId, did });
  const device = spec.device;
  if (device.did !== did || device.home_id !== home.homeId) throw new Error('Device does not belong to the selected home.');
  const actions = new Map(), triggers = new Map(), conditions = new Map(), seen = new Set();
  let cursor = {};
  for (let page = 0; page < 100; page++) {
    const data = await account.transport.request(service + 'GetSceneTCAConfigV3', {
      app_version: 13, query_type: 1, with_spec: 1, limit: 20, status_filter: 1,
      home_data_list: [{ home_id: home.homeId, owner_uid: home.ownerUid, did: [did] }], ...cursor,
    });
    const groups = data?.TCA_list?.model_TCA_list;
    if (!Array.isArray(groups)) throw new Error('Unrecognized scene card catalogue.');
    for (const group of groups) {
      if (group?.model !== device.model) continue;
      if (group.dids != null && !(Array.isArray(group.dids) && group.dids.some(d => String(d?.did ?? d) === did))) continue;
      for (const raw of Array.isArray(group.value?.action_list) ? group.value.action_list : []) {
        const card = decodeAction(raw, spec);
        if (card) actions.set(cardId(device, card), card);
      }
      for (const raw of Array.isArray(group.value?.launch) ? group.value.launch : []) {
        if (!applies(raw, device)) continue;
        for (const card of decodeTrigger(raw, device)) triggers.set(cardId(device, card), card);
        for (const card of decodeConditions(raw, device, spec)) conditions.set(cardId(device, ['condition', card]), card);
      }
    }
    if (!data.has_more) return { device, actions, triggers, conditions };
    cursor = { max_home_id: data.max_home_id, max_did: data.max_did };
    const key = JSON.stringify(cursor);
    if (seen.has(key)) break;
    seen.add(key);
  }
  throw new Error('Incomplete scene card catalogue.');
}

function actionDelay(ref) {
  const delay = ref.delaySeconds ?? 0;
  if (!Number.isSafeInteger(delay) || delay < 0) throw new Error('delaySeconds must be a nonnegative whole number.');
  return delay;
}

function sceneCall(ref, index, scenes) {
  const matches = scenes.filter(s => s.sceneId === ref.sceneId);
  if (matches.length !== 1 || matches[0].kind !== 'manual') {
    throw new Error('Select an existing manual scene from scene.list in this home.');
  }
  const scene = matches[0], order = index + 1;
  return { group_id: 0, id: order, order, type: 2, name: scene.name, payload: '',
    payload_json: { scene_id: scene.sceneId, delay_time: actionDelay(ref) }, protocol_type: 2, sa_id: 0, from: 0,
    device_group_id: 0, nested_scene_info: null, std_sa_id: '', option_ids: [], data_ver: 0, need_fill: 0 };
}

function wireAction({ device, actions }, ref, index, uid) {
  const card = actions.get(ref.cardId);
  if (!card) throw new Error('Action card unavailable. Read scene.cards again.');
  if (card.range) {
    checkRange(ref.value, card.range);
    assertPropertyValue(card.property, ref.value);
  } else if (ref.value !== undefined) throw new Error('This action card has a fixed value.');
  const delay = actionDelay(ref);
  const { did, model, name: device_name } = device;
  let value;
  if (card.command === 'action') {
    const inputs = ref.inputs ?? [];
    const variableCount = card.fields.filter(field => !Object.hasOwn(field, 'fixed')).length;
    if (!Array.isArray(inputs) || inputs.length !== variableCount) throw new Error('Action inputs must match the fields from scene.cards.');
    let next = 0;
    const args = card.fields.map(({ property, fixed, textLimit }) => {
      const selected = fixed !== undefined ? fixed : inputs[next++];
      assertPropertyValue(property, selected);
      if (textLimit && (!selected.trim() || selected.length > textLimit)) throw new Error('This text card requires 1–500 characters.');
      return { did, piid: property.piid, ...(card.virtualEvent ? { siid: 0 } : {}), value: selected };
    });
    value = { did, siid: card.siid, aiid: card.aiid, in: args };
  } else {
    if (ref.inputs !== undefined) throw new Error('Property cards do not take action inputs.');
    value = [{ did, siid: card.siid, piid: card.piid, value: card.range ? ref.value : card.value }];
  }
  return { group_id: 0, id: index + 1, order: index + 1, type: 0, name: card.name, payload: '',
    payload_json: { command: card.command, delay_time: delay, device_name, did, model, uid, value },
    protocol_type: 2, sa_id: card.saId, from: 1, device_group_id: 0, nested_scene_info: null,
    std_sa_id: '', option_ids: [], data_ver: 0, need_fill: 0 };
}

function wireTrigger(input, catalogs, timeZone) {
  const base = { id: 0, order: 1, extra: '', name: '', value: '', value_type: 5, protocol_type: 2, from: 0,
    value_operation: 0, std_sc_id: '', duration: 0, option_ids: [], data_ver: 0, need_fill: 0 };
  if (!input) return { ...base, src: 'user', key: 'user.click', sc_id: 1, extra_json: { voice_alias: { alias: [], use_title: 1 } }, value_json: null };
  if (input.type === 'daily') {
    if (!new RegExp(at.pattern).test(input.at)) throw new Error('Daily time must be HH:MM.');
    const [hour, minute] = input.at.split(':').map(Number);
    return { ...base, src: 'timer', key: 'timer.crontab', sc_id: 12, extra_json: { time_zone: timeZone }, value_json: '0 ' + minute + ' ' + hour + ' * * * *' };
  }
  const data = catalogs.get(input.did);
  const card = data?.triggers.get(input.cardId);
  if (input.type !== 'device' || !card) throw new Error('Trigger card unavailable. Read scene.cards again.');
  let value = card.value, valueType = card.valueType;
  if (card.range) {
    checkRange(input.value, card.range);
    const [min,max] = card.range;
    valueType = card.operator === '=' ? (Number.isInteger(input.value) ? 1 : 2) : 3;
    value = card.operator === '=' ? input.value : card.operator === '>' ? { min: input.value, max } : { min, max: input.value };
  } else if (input.value !== undefined) throw new Error('This trigger card has a fixed value.');
  return { ...base, src: 'device', key: card.key, sc_id: card.scId, from: 1, name: card.name,
    extra_json: { did: input.did, model: data.device.model, device_name: data.device.name },
    value_type: valueType, value_json: value, protocol_type: card.protocol, value_operation: card.operation, data_ver: card.version, option_ids: card.optionIds || [] };
}

function timeWindow({ from, to, weekdays } = {}, timeZone) {
  if ((from === undefined) !== (to === undefined) || (from !== undefined && from === to)) {
    throw new Error('生效时段需要不同的开始和结束时间。只设置重复日期时可省略两个时间。');
  }
  const cron = (clock, days) => {
    const [hour, minute] = (clock ?? '00:00').split(':').map(Number);
    return ['0', minute, hour, '*', '*', days, '*'].join(' ');
  };
  const days = weekdays?.length && weekdays.length < 7 ? [...weekdays].sort().join(',') : '*';
  return { from: cron(from, days), to: cron(to, '*'), filter: '', extra: '', time_zone: timeZone };
}

async function createScene(account, args, automatic) {
  const home = await resolveHome(account, args.homeId);
  if (typeof args.name !== 'string' || !args.name.trim() || args.name.length > 100 ||
      !Array.isArray(args.actions) || !args.actions.length || args.actions.length > 64 || automatic !== Boolean(args.trigger)) {
    throw new Error('Invalid scene name, trigger or actions.');
  }
  const name = args.name.trim();
  const timeZone = args.timeZone ?? 'Asia/Shanghai';
  new Intl.DateTimeFormat('en', { timeZone });
  const actorUid = await account.getActorUid();
  if (!actorUid) throw new Error('Account identity unavailable. Sign in again.');
  const triggerRefs = Array.isArray(args.trigger) ? args.trigger : [args.trigger];
  const conditionRefs = args.conditions ?? [];
  if ((args.elseActions || args.conditionMode) && !conditionRefs.length) {
    throw new Error('请为条件分支选择至少一个状态条件。');
  }
  const refs = [...args.actions, ...(args.elseActions ?? []), ...conditionRefs, ...triggerRefs.filter(t => t?.type === 'device')];
  const ids = new Set(refs.filter(ref => !Object.hasOwn(ref, 'sceneId')).map(ref => ref.did));
  const catalogs = new Map();
  for (const did of ids) catalogs.set(did, await catalogue(account, home, did));
  const scenes = await listScenes(account, home);
  const actionGroup = list => ({ mode: 1, actions: list.map((ref,i) => Object.hasOwn(ref, 'sceneId')
    ? sceneCall(ref, i, scenes) : wireAction(catalogs.get(ref.did), ref, i, home.ownerUid)) });
  const triggers = triggerRefs.map((ref,i) => ({ ...wireTrigger(ref, catalogs, timeZone), order: i + 1 }));
  const conditions = conditionRefs.map((ref,i) => {
    const catalogue = catalogs.get(ref.did);
    const card = catalogue.conditions.get(ref.cardId);
    if (!card) throw new Error('状态条件卡已变化，请重新读取 scene.cards。');
    return wireCondition(card, catalogue.device, ref, i);
  });
  if (scenes.some(s => s.name === name)) throw new Error('A scene with this name already exists in the selected home.');
  const body = {
    scene_id: '0', home_id: home.homeId, owner_uid: home.ownerUid, uid: actorUid, name, type: 0, local_dev: '',
    enable: true, enable_push: false, common_use: false, sub_usIds: [], no_record_log: false, parent_usId: '0',
    scene_id_v1: '0', room_id: '0', common_used_roomIds: [], tags: {}, extra: null, icon_url: '', enable_consist: false,
    scene_version: 0, temporary: false, data_type: 0, hm_extra_info: null, template_id: '0', value_format: 1,
    scene_trigger: { express: 1, triggers }, scene_condition: { express: args.conditionMode === 'any' ? 1 : 0, conditions },
    scene_else_action: args.elseActions ? actionGroup(args.elseActions) : null, scene_action: actionGroup(args.actions),
    timewindow: timeWindow(args.activeWindow, timeZone),
  };
  let ack;
  try { ack = await account.transport.request(service + 'Edit', body, { mutation: true }); }
  catch (error) {
    if (error.code !== 'NOT_CONFIRMED') throw error;
    throw Object.assign(new Error('Scene submission could not be confirmed. Check scene.list before repeating.'), { code: 'NOT_CONFIRMED' });
  }
  const sceneId = ack?.scene_id;
  if (!(Number.isSafeInteger(sceneId) && sceneId > 0 || typeof sceneId === 'string' && /^[1-9]\d*$/.test(sceneId))) {
    throw Object.assign(new Error('No valid scene ID was returned. Check scene.list before repeating.'), { code: 'NOT_CONFIRMED' });
  }
  return { sceneId: String(ack.scene_id), homeId: home.homeId, name, status: 'accepted' };
}

export const sceneTools = {
  'scene.get': getScene,
  'scene.list': async (account, { homeId }) => listScenes(account, await resolveHome(account, homeId)),
  'scene.cards': async (account, { homeId, did }) => {
    const { actions, triggers, conditions } = await catalogue(account, await resolveHome(account, homeId), did);
    return {
      conditions: [...conditions].map(([cardId, card]) => ({ cardId, ...describeCondition(card) })),
      actions: [...actions].map(([cardId, { name, value, range, siid, piid, aiid, fields }]) => ({
        cardId, name, siid, ...(piid ? { piid } : { aiid }), ...(range ? { range } : value !== undefined ? { value } : {}),
        ...(fields?.length ? {
          inputs: fields.filter(field => !Object.hasOwn(field, 'fixed')).map(({ property, textLimit }) =>
            textLimit ? { ...property, minLength: 1, maxLength: textLimit } : property),
          fixedInputs: fields.filter(field => Object.hasOwn(field, 'fixed')).map(({ property, fixed }) => ({ piid: property.piid, value: fixed })),
        } : {}),
      })),
      triggers: [...triggers].map(([cardId, { name, key, value, range, unit, operator }]) => ({
        cardId, name, key, ...(range ? { range, unit, operator } : { value }),
      })),
    };
  },
  'scene.create': (account, args) => createScene(account, args, false),
  'automation.create': (account, args) => createScene(account, args, true),
  'scene.run': (account, { homeId, sceneId }) => account.client.runScene(sceneId, homeId),
  ...geekTools,
};
