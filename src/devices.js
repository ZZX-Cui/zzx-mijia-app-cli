const homeId = { type: 'string', pattern: '^[0-9]+$', description: 'home.list 返回的家庭 ID' };
const did = { type: 'string', minLength: 1, description: 'device.list 返回的设备 ID' };
const iid = { type: 'integer', minimum: 1 };
const scalar = { anyOf: [{ type: 'boolean' }, { type: 'number' }, { type: 'string' }] };
const deviceFields = { homeId, did };
const propertyFields = { ...deviceFields, siid: iid, piid: iid };

function tool(description, properties, required = Object.keys(properties)) {
  return { description, inputSchema: { type: 'object', properties, required, additionalProperties: false } };
}

export const deviceSchemas = {
  'home.list': tool('列出扫码账号可访问的家庭和房间。', {}),
  'device.list': tool('列出指定家庭的设备，按房间、名称和型号定位设备。', { homeId }),
  'device.spec': tool('查看该设备的 MIoT 属性、读写权限、取值范围和动作参数。', deviceFields),
  'device.get': tool('读取一个设备属性。source 可选择自动、设备实时值或云缓存。', {
    ...propertyFields, source: { enum: ['auto', 'device', 'cache'] }
  }, Object.keys(propertyFields)),
  'device.set': tool('按设备规格写入一个 MIoT 属性，value 使用规格规定的 JSON 类型。', {
    ...propertyFields, value: scalar
  }),
  'device.action': tool('调用一个 MIoT 动作，inputs 按规格顺序提供各参数的值。', {
    ...deviceFields, siid: iid, aiid: iid, inputs: { type: 'array', items: scalar }
  }, ['homeId', 'did', 'siid', 'aiid']),
  'device.rename': tool('修改米家 APP 中的设备名称，并从家庭清单读回名称。', {
    ...deviceFields, name: { type: 'string', minLength: 1, maxLength: 64 }
  })
};

function deviceSelector({ homeId, did }) {
  if (typeof homeId !== 'string' || !/^\d+$/.test(homeId) || typeof did !== 'string' || !did.trim()) {
    throw new Error('请使用 home.list 和 device.list 返回的家庭 ID 和设备 ID。');
  }
  return { homeId, did };
}

function summary(device) {
  const result = { homeId: device.home_id, did: device.did, name: device.name, model: device.model };
  if (device.room_id !== undefined) result.roomId = device.room_id;
  if (device.room !== undefined) result.room = device.room;
  if (device.isOnline !== undefined) result.online = device.isOnline;
  return result;
}

function isEmptyList(value) {
  return Array.isArray(value) && !value.length;
}

// Some empty households send a null device page. Keep the membership evidence
// discarded by the SDK's home schema, so incomplete listings still surface as errors.
export function inventoryTransport(transport) {
  const vacant = new Map();
  return {
    getSpec: type => transport.getSpec(type),
    async request(path, params, options) {
      const reply = await transport.request(path, params, options);
      if (path === '/v2/homeroom/gethome_merged') {
        vacant.clear();
        for (const home of Array.isArray(reply?.homelist) ? reply.homelist : []) {
          if (home?.id != null && Number.isSafeInteger(home.uid) && isEmptyList(home.dids) &&
              (home.temp_dids == null || isEmptyList(home.temp_dids)) && !home.car_did &&
              Array.isArray(home.roomlist) && home.roomlist.every(room => room && (room.dids === null || isEmptyList(room.dids)))) {
            vacant.set(String(home.id), home.uid);
          }
        }
      }
      if (path !== '/home/home_device_list' || Array.isArray(reply?.device_info)) return reply;
      if (reply?.device_info === null && reply.has_more === false && (reply.max_did === undefined || reply.max_did === '') &&
          reply.home_info == null && params.start_did === '' && Number.isSafeInteger(params.home_owner) &&
          vacant.get(String(params.home_id)) === params.home_owner) {
        return { ...reply, device_info: [] };
      }
      throw Object.assign(new Error('米家返回的设备清单不完整。'), { code: 'SCHEMA' });
    }
  };
}

// Saved scenes must be checked before submission. Direct device calls also
// receive the SDK's own validation at dispatch time.
export function assertPropertyValue(property, value) {
  const { format, valueList, valueRange } = property;
  const integer = /^(u?)int(8|16|32|64)?$/.exec(format);
  let valid;
  if (integer) {
    const bits = Number(integer[2] || 32);
    const limit = 2 ** (integer[1] ? bits : bits - 1);
    valid = Number.isSafeInteger(value) && value >= (integer[1] ? 0 : -limit) && value < limit;
  } else if (format === 'float' || format === 'double') {
    valid = Number.isFinite(value);
  } else {
    valid = (format === 'bool' && typeof value === 'boolean') || (format === 'string' && typeof value === 'string');
  }
  if (!valid) throw new Error(`属性值与 MIoT 格式 ${format} 不符。`);
  if (valueList?.length && !valueList.some(option => option.value === value)) {
    throw new Error('属性值不在设备规格的枚举中。');
  }
  if (valueRange) {
    const [min, max, step] = valueRange;
    if (typeof value !== 'number' || value < min || value > max) throw new Error('属性值超出设备规格范围。');
    if (step > 0) {
      const position = (value - min) / step;
      if (Math.abs(position - Math.round(position)) > 1e-7) throw new Error('属性值与设备规格的步长不符。');
    }
  }
}

async function rename({ client, transport }, args) {
  const target = deviceSelector(args);
  const { name } = args;
  if (typeof name !== 'string' || !name || name.trim() !== name || [...name].length > 64 || /[\u0000-\u001f\u007f]/u.test(name)) {
    throw new Error('设备名称须为 1–64 个字符，且不能含控制字符或首尾空白。');
  }
  client.clearCache();
  const existing = await client.resolveDevice(target);
  if (existing.name === name) return { ...target, name, changed: false, confirmed: true };

  try {
    await transport.request('/device/rename', {
      did: target.did, newName: name, is_group: false, app_version: 1
    }, { mutation: true });
  } catch (error) {
    if (error.code !== 'NOT_CONFIRMED') throw error;
    // A lost write reply can still be verified by a fresh read.
  }
  client.clearCache();
  try {
    const current = await client.resolveDevice(target);
    if (current.name === name) return { ...target, name, changed: true, confirmed: true };
  } catch {
    // Preserve the uncertainty of the write even when the read fails.
  }
  client.clearCache();
  throw Object.assign(new Error('尚未从米家读回新名称。请用 device.list 核对设备当前名称。'), { code: 'NOT_CONFIRMED' });
}

export const deviceTools = {
  async 'home.list'({ client }) {
    const homes = await client.listHomes();
    return homes.map(({ id, name, roomlist = [] }) => ({
      homeId: id, name, rooms: roomlist.map(room => ({ roomId: room.id, name: room.name }))
    }));
  },
  async 'device.list'({ client }, { homeId }) {
    if (typeof homeId !== 'string' || !/^\d+$/.test(homeId)) throw new Error('请指定家庭 ID。');
    return (await client.listDevices(homeId)).map(summary);
  },
  async 'device.spec'({ client }, args) {
    const { device, specType, properties, actions } = await client.deviceSpec(deviceSelector(args));
    return { device: summary(device), specType, properties, actions };
  },
  'device.get'({ client }, args) {
    return client.getProperty(deviceSelector(args), { siid: args.siid, piid: args.piid }, { source: args.source ?? 'auto' });
  },
  'device.set'({ client }, args) {
    return client.setProperty(deviceSelector(args), { siid: args.siid, piid: args.piid }, args.value);
  },
  'device.action'({ client }, args) {
    return client.action(deviceSelector(args), { siid: args.siid, aiid: args.aiid, inputs: args.inputs ?? [] });
  },
  'device.rename': rename
};
