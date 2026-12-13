import { getOutbound } from './protocols.js';

export function interfaceName(index) {
  return `OpkgTun${index}`;
}

function parseCidr(value) {
  const match = /^(\d+\.\d+\.\d+\.\d+)\/(\d{1,2})$/.exec(value);
  if (!match) return null;

  const [, address, lengthText] = match;
  const octets = address.split('.');
  const length = Number(lengthText);
  if (length < 1 || length > 32 || octets.some(octet => String(Number(octet)) !== octet || Number(octet) > 255)) {
    return null;
  }

  const number = octets.reduce((result, octet) => result * 256 + Number(octet), 0);
  const count = 2 ** (32 - length);
  const start = Math.floor(number / count) * count;
  return { start, end: start + count - 1, number };
}

function parseServer(value) {
  if (typeof value !== 'string') return null;
  const literal = /^\[([^\]]+)\]$/.exec(value)?.[1] ?? value;

  if (literal.includes(':')) {
    try {
      const { hostname } = new URL(`http://[${literal}]`);
      return { host: hostname.slice(1, -1), domain: false };
    } catch {
      return null;
    }
  }

  if (/^[\d.]+$/.test(literal)) {
    return parseCidr(`${literal}/32`) ? { host: literal, domain: false } : null;
  }

  if (!/^[\p{L}\p{M}\p{N}.-]+$/u.test(literal)) return null;
  try {
    const { hostname } = new URL(`http://${literal}`);
    const labels = hostname.replace(/\.$/, '').split('.');
    if (hostname.length > 254 || labels.some(label => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label))) return null;
    return { host: hostname, domain: !parseCidr(`${hostname}/32`) };
  } catch {
    return null;
  }
}

const integerIn = (value, min, max) => Number.isInteger(value) && value >= min && value <= max;
const issue = (field, message) => ({ field, message });

export function newId() {
  if (typeof crypto?.randomUUID === 'function') return crypto.randomUUID();
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
export const outboundTag = (connection, outbound = getOutbound(connection)) =>
  (connection.type === 'custom' && outbound.options.tag) || connection.tag || `connection-${connection.id}`;

export const hasTun = connection => connection.type !== 'socks' || Boolean(connection.socksTun);
export const isConnectionEnabled = connection => connection?.enabled !== false;

function protocolReferences({ options }) {
  return [options.detour, options.outbound, ...(Array.isArray(options.outbounds) ? options.outbounds : [])];
}

// --- Миграция ---

export function migrateProject(raw) {
  if (raw && Array.isArray(raw.connections) && Array.isArray(raw.proxies)) return raw;
  if (raw && Array.isArray(raw.protocols) && Array.isArray(raw.inbounds)) return migrateV2(raw);
  if (raw && Array.isArray(raw.protocols) && Array.isArray(raw.connections)) return migrateV1(raw);
  if (Array.isArray(raw)) return migrateLegacy(raw);
  return null;
}

function tunFields(value) {
  return {
    tunIndex: Number.isInteger(value?.index) ? value.index : 0,
    tunAddress: typeof value?.address === 'string' ? value.address : '',
    tunMtu: Number.isInteger(value?.mtu) ? value.mtu : 1400,
    tunPriority: value?.priority > 0 ? value.priority : 'auto',
  };
}

function migrateLegacy(legacy) {
  const connections = legacy.map(({ id, tag, name, type, server, serverPort, username, password, tcpOnly, options, vlessLink, tlsServerName, quic, jsonKind, index, address, mtu, priority }) => ({
    id, tag, name, type, server, serverPort, username, password, tcpOnly, options, vlessLink, tlsServerName, quic, jsonKind,
    tunIndex: index, tunAddress: address, tunMtu: mtu, tunPriority: priority > 0 ? priority : 'auto',
  }));
  const proxies = legacy.flatMap(({ id, name, localPort, routerSocks, enabled }) =>
    Number.isInteger(localPort) ? [{ id: `${id}-socks`, name, connectionId: id, port: localPort, auth: false, username: '', password: '', enabled: Boolean(enabled) }] : []);
  return { nextNumber: legacy.length + 1, connections, proxies };
}

function migrateV1({ nextNumber, protocols, connections }) {
  const firstFor = new Map();
  for (const c of connections) if (!firstFor.has(c.protocolId)) firstFor.set(c.protocolId, c);
  const newConnections = protocols.map(p => {
    const c = firstFor.get(p.id);
    return { ...p, ...tunFields(c) };
  });
  const proxies = connections.map(({ id, protocolId, name, port, auth, username, password, enabled }) => ({
    id: `${id}-socks`, name, connectionId: protocolId, port, auth: Boolean(auth), username: username ?? '', password: password ?? '', enabled: Boolean(enabled),
  }));
  return { nextNumber, connections: newConnections, proxies };
}

function migrateV2({ nextNumber, protocols, inbounds }) {
  const tunFor = new Map();
  for (const i of inbounds) if (i.type === 'tun') tunFor.set(i.outboundId, i);
  const connections = protocols.map(p => ({ ...p, ...tunFields(tunFor.get(p.id)) }));
  const proxies = inbounds.filter(i => i.type === 'socks').map(i => ({
    id: i.id, name: i.name, connectionId: i.outboundId, port: i.port, auth: Boolean(i.auth), username: i.username ?? '', password: i.password ?? '', enabled: Boolean(i.enabled),
  }));
  return { nextNumber, connections, proxies };
}

// --- Валидация ---

function validateName(value) {
  if (!/^[\p{L}\p{N}][\p{L}\p{N} _.-]{0,47}$/u.test(value)) {
    return issue('name', 'Начните название с буквы или цифры. Допустимы пробел, точка, дефис и подчёркивание.');
  }
  return null;
}

function validateAuth(value, restrictLength = true) {
  if (!value.username) return issue('username', 'Введите логин.');
  if (!value.password) return issue('password', 'Введите пароль.');
  if (restrictLength) {
    const encoder = new TextEncoder();
    for (const field of ['username', 'password']) {
      if (encoder.encode(value[field]).length > 255) return issue(field, 'Максимум 255 байт для авторизации SOCKS5.');
    }
  }
  return null;
}

export function validateConnection(connection, others, systemTuns = [], systemSubnets = []) {
  const nameError = validateName(connection.name);
  if (nameError) return nameError;
  let outbound;
  try { outbound = getOutbound(connection); } catch (error) {
    const field = connection.type === 'custom' ? 'options' : connection.type === 'amneziawg' ? 'awgConfig' : 'vlessLink';
    return issue(field, error instanceof SyntaxError ? 'Проверьте синтаксис JSON.' : error.message);
  }
  const remoteField = field => connection.type === 'custom' ? 'options' : connection.type === 'vless' ? 'vlessLink' : connection.type === 'amneziawg' ? 'awgConfig' : field;
  if ((connection.type !== 'custom' || outbound.server !== undefined) && !parseServer(outbound.server)) return issue(remoteField('server'), 'Укажите домен или IP сервера без порта.');
  if ((connection.type !== 'custom' || outbound.port !== undefined) && !integerIn(outbound.port, 1, 65535)) return issue(remoteField('serverPort'), 'Укажите порт от 1 до 65535.');
  const tag = outboundTag(connection, outbound);
  if (typeof tag !== 'string' || !tag.trim() || others.some(other => outboundTag(other, getOutbound(other)) === tag)) {
    return issue('options', 'Укажите уникальный тег исходящего подключения.');
  }
  if (['socks', 'naive'].includes(connection.type) && (connection.username || connection.password)) {
    const authError = validateAuth(connection, connection.type === 'socks');
    if (authError) return authError;
  }
  if (connection.detourId) {
    if (connection.detourId === connection.id || !others.some(other => other.id === connection.detourId)) {
      return issue('detourId', 'Выберите другое подключение для маршрутизации.');
    }
    const byId = new Map([...others, connection].map(item => [item.id, item]));
    const seen = new Set([connection.id]);
    let cur = byId.get(connection.detourId);
    while (cur) {
      if (seen.has(cur.id)) return issue('detourId', 'Обнаружена циклическая цепочка подключений.');
      seen.add(cur.id);
      cur = cur.detourId ? byId.get(cur.detourId) : null;
    }
  }

  if (hasTun(connection)) {
    if (!integerIn(connection.tunIndex, 0, 99999999)) return issue('tunIndex', 'Укажите целый номер интерфейса от 0 до 99999999.');
    if (others.some(other => hasTun(other) && other.tunIndex === connection.tunIndex)) return issue('tunIndex', `${interfaceName(connection.tunIndex)} уже занят.`);
    if (systemTuns.includes(connection.tunIndex)) return issue('tunIndex', `${interfaceName(connection.tunIndex)} уже занят другим сервисом роутера.`);

    const cidr = parseCidr(connection.tunAddress);
    if (!cidr) return issue('tunAddress', 'Введите IPv4 в формате CIDR, например 172.16.100.1/30.');
    if (cidr.end - cidr.start > 1 && (cidr.number === cidr.start || cidr.number === cidr.end)) {
      return issue('tunAddress', 'Выберите адрес узла внутри подсети.');
    }
    if (others.some(other => {
      if (!hasTun(other)) return false;
      const net = parseCidr(other.tunAddress);
      return net && net.start <= cidr.end && cidr.start <= net.end;
    })) return issue('tunAddress', 'Эта подсеть пересекается с подсетью другого интерфейса.');
    if (systemSubnets.some(addr => {
      const net = parseCidr(addr);
      return net && net.start <= cidr.end && cidr.start <= net.end;
    })) return issue('tunAddress', 'Эта подсеть пересекается с сетью роутера.');
    if (!integerIn(connection.tunMtu, 576, 65535)) return issue('tunMtu', 'Укажите MTU от 576 до 65535.');
    if (connection.tunPriority !== 'auto' && !integerIn(connection.tunPriority, 1, 65534)) return issue('tunPriority', 'Выберите «Авто» или укажите число от 1 до 65534.');
  }
  return null;
}

const RESERVED_PROXY_PORTS = new Set([22, 53, 80, 90, 139, 443, 445, 2026, 8088]);

export function validateProxy(proxy, others, connections, systemPorts = []) {
  const nameError = validateName(proxy.name);
  if (nameError) return nameError;
  if (!connections.some(connection => connection.id === proxy.connectionId)) return issue('connectionId', 'Выберите подключение.');
  if (!integerIn(proxy.port, 1, 65535)) return issue('port', 'Укажите порт от 1 до 65535.');
  if (RESERVED_PROXY_PORTS.has(proxy.port) || systemPorts.includes(proxy.port)) return issue('port', 'Этот порт занят роутером или системной службой.');
  if (others.some(other => other.port === proxy.port)) return issue('port', 'Этот порт уже занят прокси.');
  if (proxy.auth) {
    const authError = validateAuth(proxy);
    if (authError) return authError;
  }
  return null;
}

export function nextTunAddress(connections, tunIndex, systemSubnets = []) {
  const taken = [...connections.filter(hasTun).map(connection => connection.tunAddress), ...systemSubnets]
    .map(parseCidr)
    .filter(Boolean);
  const free = value => {
    const network = parseCidr(value);
    return !taken.some(other => other.start <= network.end && network.start <= other.end);
  };
  if (Number.isInteger(tunIndex) && tunIndex >= 0 && 100 + tunIndex <= 254) {
    const mapped = `172.16.${100 + tunIndex}.1/30`;
    if (free(mapped)) return mapped;
  }
  for (let third = 100; third <= 254; third++) {
    const address = `172.16.${third}.1/30`;
    if (free(address)) return address;
  }
  for (let slot = 0; slot < 262144; slot++) {
    const address = `10.${64 + (slot >>> 14)}.${(slot >>> 6) & 255}.${((slot & 63) * 4) + 1}/30`;
    if (free(address)) return address;
  }
  return '';
}

// --- Импорт существующего config.json роутера ---

function parseS40Tuns(text) {
  const map = new Map();
  if (typeof text !== 'string' || !text.trim()) return map;
  const kvnBlock = /<<'KVN_INTERFACES'\s*\n([\s\S]*?)\nKVN_INTERFACES/.exec(text);
  if (kvnBlock) {
    for (const line of kvnBlock[1].split(/\r?\n/)) {
      const parts = line.split('|');
      if (parts.length < 7 || !parts[1]) continue;
      map.set(parts[1].trim().toLowerCase(), {
        address: `${parts[2].trim()}/30`,
        mtu: Number(parts[4]) || 1400,
        priority: parts[5].trim() || 'auto',
        name: parts[6].trim(),
      });
    }
    return map;
  }
  const readVar = name => new RegExp(`^\\s*${name}="([^"]*)"`, 'm').exec(text)?.[1]?.trim().split(/\s+/) ?? [];
  const ifaces = readVar('IFACES');
  const ips = readVar('IPS');
  const names = readVar('NAMES');
  ifaces.forEach((iface, i) => {
    const key = iface.toLowerCase();
    const ip = ips[i];
    map.set(key, {
      ...(ip && { address: ip.includes('/') ? ip : `${ip}/30` }),
      mtu: 1400,
      priority: 'auto',
      ...(names[i] && { name: names[i] }),
    });
  });
  return map;
}

function outboundToVlessLink(outbound, name) {
  const params = new URLSearchParams();
  if (outbound.encryption && outbound.encryption !== 'none') params.set('encryption', outbound.encryption);
  if (outbound.flow) params.set('flow', outbound.flow);
  if (outbound.packet_encoding !== undefined) params.set('packetEncoding', outbound.packet_encoding || 'none');
  if (outbound.tls?.enabled) {
    params.set('security', 'tls');
    if (outbound.tls.server_name) params.set('sni', outbound.tls.server_name);
    if (Array.isArray(outbound.tls.alpn) && outbound.tls.alpn.length) params.set('alpn', outbound.tls.alpn.join(','));
    if (outbound.tls.insecure) params.set('allowInsecure', '1');
    if (outbound.tls.utls?.fingerprint) params.set('fp', outbound.tls.utls.fingerprint);
  }
  const tr = outbound.transport;
  if (tr?.type) {
    params.set('type', tr.type);
    if (tr.path) params.set('path', tr.path);
    if (tr.host) params.set('host', Array.isArray(tr.host) ? tr.host.join(',') : tr.host);
    if (tr.headers?.Host) params.set('host', tr.headers.Host);
    if (tr.max_early_data) params.set('ed', String(tr.max_early_data));
    if (tr.early_data_header_name && tr.early_data_header_name !== 'Sec-WebSocket-Protocol') params.set('eh', tr.early_data_header_name);
    if (tr.service_name) params.set('serviceName', tr.service_name);
    if (tr.type === 'xhttp') {
      const extra = { ...tr };
      delete extra.type;
      delete extra.host;
      delete extra.path;
      if (Object.keys(extra).length) params.set('extra', JSON.stringify(extra));
    }
  } else {
    params.set('type', 'tcp');
  }
  const qs = params.toString();
  const hash = name ? `#${encodeURIComponent(name)}` : '';
  return `vless://${outbound.uuid}@${outbound.server}:${outbound.server_port}${qs ? `?${qs}` : ''}${hash}`;
}

function endpointToAwgConfig(ep) {
  const peer = ep.peers?.[0];
  if (!peer) return '';
  const lines = ['[Interface]', `PrivateKey = ${ep.private_key}`, `Address = ${(ep.address ?? []).join(', ')}`];
  if (ep.mtu) lines.push(`MTU = ${ep.mtu}`);
  for (const [k, label] of [['jc', 'Jc'], ['jmin', 'Jmin'], ['jmax', 'Jmax'], ['s1', 'S1'], ['s2', 'S2'], ['s3', 'S3'], ['s4', 'S4'], ['h1', 'H1'], ['h2', 'H2'], ['h3', 'H3'], ['h4', 'H4'], ['i1', 'I1'], ['i2', 'I2'], ['i3', 'I3'], ['i4', 'I4'], ['i5', 'I5']]) {
    if (ep[k] !== undefined) lines.push(`${label} = ${ep[k]}`);
  }
  if (ep.header_protection_key) lines.push(`HeaderProtectionKey = ${ep.header_protection_key}`);
  lines.push('', '[Peer]', `PublicKey = ${peer.public_key}`);
  if (peer.pre_shared_key) lines.push(`PresharedKey = ${peer.pre_shared_key}`);
  lines.push(`AllowedIPs = ${(peer.allowed_ips ?? ['0.0.0.0/0']).join(', ')}`);
  lines.push(`Endpoint = ${peer.address.includes(':') ? `[${peer.address}]` : peer.address}:${peer.port}`);
  if (peer.persistent_keepalive_interval) lines.push(`PersistentKeepalive = ${peer.persistent_keepalive_interval}`);
  return lines.join('\n');
}

export function importRouterConfig(config, s40tunsText = '') {
  if (!config || typeof config !== 'object') return null;
  const tunMeta = parseS40Tuns(s40tunsText);
  const inbounds = Array.isArray(config.inbounds) ? config.inbounds : [];
  const rules = Array.isArray(config.route?.rules) ? config.route.rules : [];

  const warnings = [];
  const inboundToOutbound = new Map();
  let customRuleWarned = false;
  for (const rule of rules) {
    if (!rule || typeof rule !== 'object') continue;
    const out = rule.outbound;
    const extraKeys = Object.keys(rule).some(k => !['inbound', 'action', 'outbound'].includes(k)) || (rule.action && rule.action !== 'route');
    if (extraKeys && !customRuleWarned) {
      customRuleWarned = true;
      warnings.push('Пользовательские правила маршрутизации и DNS не переносятся панелью.');
    }
    if (!out) continue;
    const list = Array.isArray(rule.inbound) ? rule.inbound : rule.inbound ? [rule.inbound] : [];
    for (const tag of list) inboundToOutbound.set(tag, out);
  }

  const tunByOutbound = new Map();
  const mappedTunTags = new Set();
  for (const inb of inbounds) {
    if (inb?.type === 'tun') {
      const outTag = inboundToOutbound.get(inb.tag);
      if (outTag && !tunByOutbound.has(outTag)) {
        tunByOutbound.set(outTag, inb);
        mappedTunTags.add(inb.tag);
      } else if (outTag) {
        warnings.push(`Пропущен дополнительный TUN-интерфейс «${inb.interface_name || inb.tag}».`);
      } else {
        warnings.push(`TUN-интерфейс «${inb.interface_name || inb.tag}» не привязан к исходящему подключению.`);
      }
    } else if (inb?.type && inb.type !== 'socks') {
      warnings.push(`Пропущен входящий интерфейс «${inb.tag || inb.type}» (${inb.type}).`);
    }
  }

  const connections = [];
  const tagToConnId = new Map();
  const rawDetours = new Map();
  const candidates = [
    ...(Array.isArray(config.outbounds) ? config.outbounds.map(o => ({ item: o, endpoint: false })) : []),
    ...(Array.isArray(config.endpoints) ? config.endpoints.map(o => ({ item: o, endpoint: true })) : []),
  ];

  for (const { item, endpoint } of candidates) {
    if (!item?.tag || ['direct', 'block', 'dns'].includes(item.type)) continue;
    const tunInb = tunByOutbound.get(item.tag);
    const ifaceName = (tunInb?.interface_name ?? '').toLowerCase();
    const meta = tunMeta.get(ifaceName);
    const tunMatch = /^opkgtun(\d+)$/i.exec(ifaceName);
    const id = newId();
    const name = meta?.name || item.tag;
    const tunIndex = tunMatch ? Number(tunMatch[1]) : 10 + connections.length;
    const tunFields = {
      tunIndex,
      tunAddress: (Array.isArray(tunInb?.address) ? tunInb.address[0] : tunInb?.address) || meta?.address || nextTunAddress(connections, tunIndex),
      tunMtu: tunInb?.mtu || meta?.mtu || 1400,
      tunPriority: meta?.priority || 'auto',
    };

    if (endpoint && item.type === 'wireguard') {
      connections.push({
        id, name, type: 'amneziawg', enabled: true,
        awgConfig: endpointToAwgConfig(item),
        ...tunFields,
      });
      tagToConnId.set(item.tag, id);
    } else if (item.type === 'vless') {
      if (item.tls?.reality?.enabled) {
        warnings.push(`Подключение «${name}»: режим Reality не поддерживается и перенесён без Reality.`);
      }
      connections.push({
        id, name, type: 'vless', enabled: true,
        vlessLink: outboundToVlessLink(item, name),
        ...tunFields,
      });
      tagToConnId.set(item.tag, id);
    } else if (item.type === 'naive') {
      connections.push({
        id, name, type: 'naive', enabled: true,
        server: item.server ?? '', serverPort: item.server_port ?? 443,
        username: item.username ?? '', password: item.password ?? '',
        tcpOnly: false, tlsServerName: item.tls?.server_name ?? '', quic: Boolean(item.quic),
        ...tunFields,
      });
      tagToConnId.set(item.tag, id);
    } else if (item.type === 'socks') {
      const hasSocksTun = Boolean(tunInb);
      connections.push({
        id, name, type: 'socks', enabled: true,
        server: item.server ?? '', serverPort: item.server_port ?? 1080,
        username: item.username ?? '', password: item.password ?? '',
        tcpOnly: item.network === 'tcp', socksTun: hasSocksTun, tlsServerName: '', detourId: '',
        ...(hasSocksTun ? tunFields : { tunIndex: 0, tunAddress: '', tunMtu: 0, tunPriority: 'auto' }),
      });
      tagToConnId.set(item.tag, id);
      if (item.detour) rawDetours.set(id, item.detour);
    } else {
      warnings.push(`Пропущено неподдерживаемое подключение «${name}» (${item.type}).`);
    }
  }
  for (const conn of connections) {
    const rawTag = rawDetours.get(conn.id);
    if (rawTag && tagToConnId.has(rawTag) && tagToConnId.get(rawTag) !== conn.id) {
      conn.detourId = tagToConnId.get(rawTag);
    }
  }

  const proxies = [];
  for (const inb of inbounds) {
    if (inb?.type !== 'socks') continue;
    const outTag = inboundToOutbound.get(inb.tag);
    const connectionId = tagToConnId.get(outTag);
    if (!connectionId || !inb.listen_port) {
      warnings.push(`Пропущен локальный SOCKS5-прокси «${inb.tag || inb.listen_port || '?'}».`);
      continue;
    }
    const user = Array.isArray(inb.users) ? inb.users[0] : null;
    proxies.push({
      id: newId(),
      name: inb.tag || `Прокси ${proxies.length + 1}`,
      connectionId,
      port: inb.listen_port,
      auth: Boolean(user),
      username: user?.username ?? '',
      password: user?.password ?? '',
      enabled: true,
    });
  }

  if (!connections.length && !proxies.length && !warnings.length) return null;
  return { nextNumber: proxies.length + 1, connections, proxies, warnings };
}

// --- Генерация config.json ---

export function buildConfig(connections, proxies, target) {
  const configInbounds = [];
  const outbounds = [];
  const endpoints = [];
  const rules = [];
  let usesDns = false;

  const byID = new Map(connections.map(connection => [connection.id, connection]));
  const byTag = new Map(connections.map(connection => [outboundTag(connection), connection]));
  const included = new Set();
  function include(connection) {
    const outbound = getOutbound(connection);
    const tag = outboundTag(connection, outbound);
    if (included.has(tag)) return tag;
    included.add(tag);
    const { server, port, options, endpoint } = outbound;
    const { host, domain } = server === undefined ? {} : parseServer(server);
    usesDns ||= Boolean(domain);
    let detourTag;
    if (connection.detourId) {
      const targetConn = byID.get(connection.detourId);
      if (!targetConn) throw new Error(`Подключение для цепочки «${connection.name}» отсутствует.`);
      if (!isConnectionEnabled(targetConn)) throw new Error(`Подключение «${targetConn.name}», выбранное для «${connection.name}», отключено.`);
      detourTag = include(targetConn);
    }
    (endpoint ? endpoints : outbounds).push({
      ...options,
      tag,
      ...(!endpoint && host !== undefined && { server: host }),
      ...(!endpoint && port !== undefined && { server_port: port }),
      ...(detourTag && !options.detour && { detour: detourTag }),
      ...(domain && !options.domain_resolver && { domain_resolver: 'system-dns' }),
    });
    for (const key of protocolReferences(outbound)) {
      if (byTag.has(key)) include(byTag.get(key));
    }
    return tag;
  }

  if (target === 'keenetic') {
    for (const connection of connections) {
      if (!isConnectionEnabled(connection) || !hasTun(connection)) continue;
      const outbound = include(connection);
      const name = interfaceName(connection.tunIndex).toLowerCase();
      const tunTag = `${name}-in`;
      configInbounds.push({
        type: 'tun', tag: tunTag, interface_name: name, address: [connection.tunAddress], mtu: connection.tunMtu,
        auto_route: false, stack: 'gvisor',
      });
      rules.push({ inbound: [tunTag], action: 'route', outbound });
    }
  }

  for (const proxy of proxies.filter(item => item.enabled)) {
    const connection = byID.get(proxy.connectionId);
    if (!connection) throw new Error(`Связанное подключение для «${proxy.name}» отсутствует.`);
    if (!isConnectionEnabled(connection)) continue;
    const outbound = include(connection);
    const socksTag = target === 'keenetic' ? `kvn-link-socks-${proxy.id}` : `${proxy.id}-socks`;
    configInbounds.push({
      type: 'socks', tag: socksTag, listen: '127.0.0.1', listen_port: proxy.port,
      ...(proxy.auth && { users: [{ username: proxy.username, password: proxy.password }] }),
    });
    rules.push({ inbound: [socksTag], action: 'route', outbound });
  }

  if (!configInbounds.length) return null;

  const tags = new Set([...outbounds, ...endpoints].map(({ tag }) => tag));
  let final = 'direct';
  while (tags.has(final)) final = `kvn-${final}`;

  return {
    log: {
      level: target === 'keenetic' ? 'warn' : 'info',
      ...(target === 'keenetic' && { output: '/opt/var/log/sing-box.log' }),
      timestamp: true,
    },
    ...(usesDns && { dns: { servers: [{ type: 'local', tag: 'system-dns' }] } }),
    inbounds: configInbounds,
    ...(endpoints.length && { endpoints }),
    outbounds: [...outbounds, { type: 'direct', tag: final }],
    route: { rules, final, ...(target === 'keenetic' && { auto_detect_interface: true }) },
  };
}
