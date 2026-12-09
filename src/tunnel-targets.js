import { isIPv4 } from 'node:net';
import { networkInterfaces } from 'node:os';

const number = ip => ip.split('.').reduce((value, octet) => value * 256 + Number(octet), 0);
const address = value => [24, 16, 8, 0].map(shift => (value >>> shift) & 255).join('.');

function privateIp(ip) {
  return isIPv4(ip) && /^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/.test(ip);
}

function centralHub(device) {
  const model = device.model ?? '';
  return /(?:^|[._-])(?:hub|gateway)(?:[._-]|$)/i.test(model) ||
    /:device:(?:hub|central-hub):/.test(device.spec_type ?? '');
}

function ipProperty(property) {
  if (!property.access?.includes('read') || property.format !== 'string') return false;
  if (property.serviceName && property.serviceName !== 'gateway') return false;
  return /^(?:ip|ip-address)$/.test(property.name ?? '') || /\bip\s*address\b|IP地址/i.test(property.description ?? '');
}

function subnet(ip, prefix) {
  const size = 2 ** (32 - prefix);
  return { base: Math.floor(number(ip) / size) * size, size, prefix };
}

function localInterfaces(interfaces) {
  return Object.values(interfaces).flat().filter(row => !row.internal && row.cidr && privateIp(row.address));
}

export function isLocalTarget(ip, interfaces = networkInterfaces()) {
  if (!privateIp(ip)) return false;
  const rows = localInterfaces(interfaces);
  if (rows.some(row => row.address === ip)) return false;
  const host = number(ip);
  return rows.some(row => {
    const { base, size } = subnet(row.address, Number(row.cidr.split('/')[1]));
    const offset = size > 2 ? 1 : 0;
    return host >= base + offset && host < base + size - offset;
  });
}

export function discoveryTargets(interfaces = networkInterfaces()) {
  const rows = localInterfaces(interfaces);
  const own = new Set(rows.map(row => row.address));
  const networks = new Map();
  let limited = false;
  for (const row of rows) {
    const prefix = Number(row.cidr.split('/')[1]);
    // shortcut: probe the local /24 on larger networks, expand with explicit ranges if needed.
    const net = subnet(row.address, Math.max(24, prefix));
    networks.set(`${address(net.base)}/${net.prefix}`, net);
    if (prefix < 24) limited = true;
  }
  const selected = [...networks].slice(0, 4);
  const hosts = new Set();
  for (const [, { base, size }] of selected) {
    const offset = size > 2 ? 1 : 0;
    for (let host = base + offset; host < base + size - offset; host++) {
      const ip = address(host);
      if (!own.has(ip)) hosts.add(ip);
    }
  }
  return { networks: selected.map(([cidr]) => cidr), limited: limited || networks.size > selected.length, hosts: [...hosts] };
}

export async function probeGeek(url, timeoutMs = 2000) {
  try {
    const response = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(timeoutMs) });
    if (response.status !== 200 || !/^text\/html\b/i.test(response.headers.get('content-type') ?? '')) {
      await response.body?.cancel();
      return null;
    }
    const version = response.headers.get('x-mijia-geek-version');
    const decoder = new TextDecoder();
    let html = '';
    for await (const chunk of response.body) {
      html += decoder.decode(chunk.subarray(0, 16384 - html.length), { stream: true });
      if (/<\/head\s*>/i.test(html) || html.length >= 16384) break;
    }
    if (!/<title>\s*米家自动化极客版\s*<\/title>/i.test(html)) return null;
    if (/^\d+(?:\.\d+)+$/.test(version ?? '')) return { version };
    return /cdn\.cnbj1\.fds\.api\.mi-img\.com\/mijia-tob\//i.test(html) ? {} : null;
  } catch {
    return null;
  }
}

export const hubUrl = ip => `http://${ip}:80/`;

async function accountHubs(account) {
  if (!account?.client || !account.getActorUid) return { gateways: [], warning: null };
  try { await account.getActorUid(); }
  catch (error) {
    if (error.message === '请先用米家 App 扫码登录。') return { gateways: [], warning: null };
    return { gateways: [], warning: '米家账号状态不可用，已改用局域网扫描。' };
  }

  let homes;
  try { homes = await account.client.listHomes(); }
  catch {
    return { gateways: [], warning: '米家设备清单暂不可用，已改用局域网扫描。' };
  }

  const gateways = [];
  let warning = null;
  for (const home of homes) {
    const homeId = String(home.id);
    let devices;
    try { devices = await account.client.listDevices(homeId); }
    catch {
      warning ??= '部分米家家庭的设备清单暂不可用，已补充局域网扫描。';
      continue;
    }
    for (const device of devices) {
      if (!centralHub(device)) continue;
      const hub = { homeId, homeName: home.name, did: device.did, name: device.name, model: device.model };
      try {
        const spec = await account.client.deviceSpec({ homeId, did: device.did });
        const properties = spec.properties.filter(ipProperty)
          .sort((a, b) => Number(b.name === 'ip-address') - Number(a.name === 'ip-address'));
        const property = properties[0];
        if (property) {
          for (const source of ['device', 'auto']) {
            try {
              const result = await account.client.getProperty(
                { homeId, did: device.did }, { siid: property.siid, piid: property.piid }, { source }
              );
              if (isIPv4(result.value)) {
                hub.ip = result.value;
                break;
              }
            } catch {
              // A live property read can fail while the cloud cache still has an address.
            }
          }
        }
      } catch {
        // The LAN scan remains useful when a model does not publish its MIoT spec.
      }
      gateways.push(hub);
    }
  }
  return { gateways, warning };
}

async function scanHubs(hosts) {
  const found = [];
  let next = 0;
  async function search() {
    while (next < hosts.length) {
      const ip = hosts[next++];
      const geek = await probeGeek(hubUrl(ip), 1800);
      if (geek) found.push({ ip, port: 80, ...geek });
    }
  }
  await Promise.all(Array.from({ length: Math.min(hosts.length, 48) }, search));
  found.sort((a, b) => number(a.ip) - number(b.ip));
  return found;
}

function withIdentity(gateway, devices) {
  const device = devices.get(gateway.ip);
  return device ? { ...gateway, homeId: device.homeId, homeName: device.homeName, did: device.did, name: device.name, model: device.model } : gateway;
}

export async function discoverHubs(account, interfaces = networkInterfaces()) {
  const { networks, limited, hosts } = discoveryTargets(interfaces);
  const accountResult = await accountHubs(account);
  const withIp = accountResult.gateways.filter(gateway => gateway.ip);
  const reachable = [];
  for (const gateway of withIp) {
    if (!isLocalTarget(gateway.ip, interfaces)) continue;
    const geek = await probeGeek(hubUrl(gateway.ip));
    if (geek) reachable.push({ ...gateway, port: 80, ...geek, source: 'mijia-account' });
  }

  const accountComplete = !accountResult.warning && accountResult.gateways.length > 0 &&
    accountResult.gateways.length === withIp.length && reachable.length === accountResult.gateways.length;
  if (accountComplete) {
    return { count: reachable.length, gateways: reachable, networks, limited, source: 'mijia-account' };
  }

  const scanned = await scanHubs(hosts);
  const devices = new Map(accountResult.gateways.filter(gateway => gateway.ip).map(gateway => [gateway.ip, gateway]));
  const found = new Map(scanned.map(gateway => [gateway.ip, withIdentity(gateway, devices)]));
  for (const gateway of reachable) found.set(gateway.ip, gateway);
  return {
    count: found.size,
    gateways: [...found.values()].sort((a, b) => number(a.ip) - number(b.ip)),
    networks, limited,
    source: accountResult.gateways.length ? 'mijia-account+lan-scan' : 'lan-scan',
    ...(accountResult.warning ? { warning: accountResult.warning } : {}),
  };
}
