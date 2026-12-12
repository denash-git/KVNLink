const uuidPattern = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const truthy = value => value === '1' || value === 'true';
const endpointTypes = new Set(['wireguard', 'tailscale', 'openconnect', 'openvpn-client']);

const xhttpRanges = new Set(['x_padding_bytes', 'session_length', 'uplink_chunk_size', 'sc_max_each_post_bytes', 'sc_min_posts_interval_ms', 'sc_stream_up_server_secs', 'max_connections', 'max_concurrency', 'c_max_reuse_times', 'h_max_request_times', 'h_max_reusable_secs']);
const xhttpKeys = new Set(['host', 'path', 'mode', 'headers', 'xmux', 'no_grpc_header', 'session_placement', 'session_key', 'seq_placement', 'seq_key', 'session_table', 'uplink_data_placement', 'uplink_data_key', 'uplink_http_method', 'x_padding_obfs_mode', 'x_padding_placement', 'x_padding_key', 'x_padding_header', 'x_padding_method', 'sc_max_concurrent_posts', 'server_max_header_bytes', 'no_sse_header', 'sc_max_buffered_posts', ...xhttpRanges]);
const snakeCase = key => ({ xPaddingObfsMode: 'x_padding_obfs_mode', xPaddingObfs: 'x_padding_obfs_mode' })[key] ??
  key.replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2').replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase();

function parseXhttp(params) {
  const normalize = ([key, value]) => {
    const name = snakeCase(key);
    if (name === 'xmux' && value && typeof value === 'object' && !Array.isArray(value)) {
      return [name, Object.fromEntries(Object.entries(value).map(normalize))];
    }
    if (xhttpRanges.has(name)) return [name, Array.isArray(value) ? value.join('-') : String(value)];
    if (['sc_max_concurrent_posts', 'server_max_header_bytes', 'sc_max_buffered_posts', 'h_keep_alive_period'].includes(name) && typeof value === 'string') return [name, Number(value)];
    if (['no_grpc_header', 'no_sse_header', 'x_padding_obfs_mode'].includes(name) && typeof value === 'string') return [name, truthy(value)];
    return [name, value];
  };
  let extra = {};
  if (params.get('extra')) {
    try { extra = JSON.parse(params.get('extra')); } catch { throw new Error('В ссылке XHTTP неверный JSON в параметре extra.'); }
    if (!extra || typeof extra !== 'object' || Array.isArray(extra)) throw new Error('Параметр extra XHTTP должен быть JSON-объектом.');
  }
  const parsed = Object.fromEntries(Object.entries(extra).map(normalize));
  const flat = Object.fromEntries([...params].filter(([key, value]) => value && xhttpKeys.has(snakeCase(key)) && key !== 'headers' && key !== 'xmux').map(normalize));
  const transport = { type: 'xhttp', ...parsed, ...flat };
  transport.type = 'xhttp';
  if (transport.mode && !['auto', 'packet-up', 'stream-up', 'stream-one'].includes(transport.mode)) {
    throw new Error('Неизвестный режим XHTTP.');
  }
  return transport;
}

function parseVlessLink(value) {
  let url;
  try { url = new URL(value); } catch { throw new Error('Вставьте полную ссылку vless://.'); }
  if (url.protocol !== 'vless:' || !uuidPattern.test(url.username) || !url.hostname || url.password || !['', '/'].includes(url.pathname)) {
    throw new Error('В ссылке VLESS должны быть UUID и адрес сервера.');
  }

  const param = name => url.searchParams.get(name) ?? '';
  const encryption = param('encryption');
  const security = param('security') || 'none';
  const flow = param('flow');
  const type = param('type') || 'tcp';
  const sni = param('sni') || param('serverName');
  const host = param('host');
  const path = param('path');
  const header = param('headerType');
  const out = { type: 'vless', uuid: url.username };

  if (encryption && encryption !== 'none') out.encryption = encryption;
  if (flow && flow !== 'xtls-rprx-vision') throw new Error('Поддерживается VLESS flow xtls-rprx-vision.');
  if (security === 'reality') throw new Error('Reality не поддерживается. Используйте стандартный TLS.');
  if (!['none', 'tls'].includes(security)) throw new Error(`Неизвестный режим TLS в ссылке: ${security}.`);
  if (header && header !== 'none') throw new Error('Поддерживается TCP без маскировки заголовков.');
  if (flow) out.flow = flow;

  if (security !== 'none') {
    const fingerprint = param('fp');
    const alpn = param('alpn').split(',').map(value => value.trim()).filter(Boolean);
    out.tls = {
      enabled: true,
      ...(sni && { server_name: sni }),
      ...(alpn.length && { alpn }),
      ...(truthy(param('allowInsecure')) && { insecure: true }),
      ...(fingerprint && { utls: { enabled: true, fingerprint } }),
    };
  }

  switch (type) {
    case 'raw':
    case 'tcp': break;
    case 'ws': {
      const parsed = new URL(path || '/', 'https://placeholder.invalid');
      const earlyData = param('ed') || parsed.searchParams.get('ed');
      if (earlyData !== null && earlyData !== '') {
        if (!/^\d+$/.test(earlyData) || Number(earlyData) > 65535) throw new Error('Некорректный параметр WebSocket ed.');
        parsed.searchParams.delete('ed');
      }
      const transportPath = earlyData ? `${parsed.pathname}${parsed.search}` : path || '/';
      out.transport = {
        type: 'ws', path: transportPath, ...(host && { headers: { Host: host } }),
        ...(Number(earlyData) && { max_early_data: Number(earlyData), early_data_header_name: param('eh') || 'Sec-WebSocket-Protocol' }),
      };
      break;
    }
    case 'httpupgrade': out.transport = { type, path: path || '/', ...(host && { host }) }; break;
    case 'http':
    case 'h2': out.transport = { type: 'http', path: path || '/', ...(host && { host: host.split(',').map(value => value.trim()).filter(Boolean) }) }; break;
    case 'grpc':
      if (param('mode') && param('mode') !== 'gun') throw new Error('Этот режим gRPC не поддерживается конструктором.');
      out.transport = { type, ...(param('serviceName') && { service_name: param('serviceName') }) };
      break;
    case 'splithttp':
    case 'xhttp':
      if (flow) throw new Error('Для XHTTP в sing-box-lx используется профиль без XTLS Vision.');
      out.transport = parseXhttp(url.searchParams);
      break;
    default: throw new Error(`Транспорт ${type} не поддерживается генератором VLESS.`);
  }

  const packetEncoding = param('packetEncoding');
  if (packetEncoding && !['none', 'packetaddr', 'xudp'].includes(packetEncoding)) throw new Error('Неизвестный VLESS packetEncoding.');
  if (packetEncoding) out.packet_encoding = packetEncoding === 'none' ? '' : packetEncoding;

  const port = url.port ? Number(url.port) : 443;
  if (port < 1 || port > 65535) throw new Error('Укажите допустимый порт в ссылке VLESS.');
  let label = url.hash.slice(1);
  try { label = decodeURIComponent(label); } catch { label = ''; }
  return { server: url.hostname, port, label, options: out };
}

function splitEndpoint(value) {
  const trimmed = value.trim();
  const bracket = /^\[([^\]]+)\]:(\d+)$/.exec(trimmed);
  if (bracket) return { server: bracket[1], port: Number(bracket[2]) };
  const idx = trimmed.lastIndexOf(':');
  if (idx <= 0 || trimmed.indexOf(':') !== idx) return null;
  return { server: trimmed.slice(0, idx).trim(), port: Number(trimmed.slice(idx + 1).trim()) };
}

function parseIntOpt(value, name) {
  if (!/^-?\d+$/.test(value)) throw new Error(`Параметр ${name} должен быть целым числом.`);
  return Number(value);
}

function parseHeaderParam(value, name) {
  if (/^\d+$/.test(value)) return Number(value);
  if (/^\d+-\d+$/.test(value)) return value;
  throw new Error(`Некорректное значение ${name} в конфиге AmneziaWG.`);
}

function parseAmneziaWgConfig(text) {
  if (typeof text !== 'string' || !text.trim()) throw new Error('Вставьте конфиг AmneziaWG 3.1.');
  const iface = {};
  const peer = {};
  let section = '';
  let peerCount = 0;
  for (const rawLine of text.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith(';')) continue;
    const sec = /^\[([A-Za-z]+)\]$/.exec(trimmed);
    if (sec) {
      section = sec[1].toLowerCase();
      if (section === 'peer') peerCount++;
      continue;
    }
    const eq = trimmed.indexOf('=');
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim().toLowerCase();
    const val = trimmed.slice(eq + 1).trim();
    if (section === 'interface') iface[key] = val;
    else if (section === 'peer' && peerCount === 1) peer[key] = val;
  }

  if (!iface.privatekey || !iface.address) throw new Error('В секции [Interface] требуются PrivateKey и Address.');
  if (!peer.publickey || !peer.endpoint) throw new Error('В секции [Peer] требуются PublicKey и Endpoint.');

  const hasAwg3 = ['s3', 's4', 'i1', 'i2', 'i3', 'i4', 'i5', 'headerprotectionkey'].some(k => iface[k] !== undefined && iface[k] !== '');
  if (!hasAwg3) throw new Error('Поддерживается только AmneziaWG 3.1 (требуются параметры S3/S4 или I1–I5).');

  const ep = splitEndpoint(peer.endpoint);
  if (!ep || !ep.server || !Number.isInteger(ep.port) || ep.port < 1 || ep.port > 65535) {
    throw new Error('Укажите Endpoint в формате хост:порт.');
  }

  const address = iface.address.split(',').map(v => v.trim()).filter(Boolean);
  if (!address.length) throw new Error('Укажите IP-адрес интерфейса в Address.');

  const options = {
    type: 'wireguard',
    address,
    private_key: iface.privatekey,
  };
  if (iface.mtu) options.mtu = parseIntOpt(iface.mtu, 'MTU');
  for (const k of ['jc', 'jmin', 'jmax', 's1', 's2', 's3', 's4']) {
    if (iface[k] !== undefined && iface[k] !== '') options[k] = parseIntOpt(iface[k], k.toUpperCase());
  }
  for (const k of ['h1', 'h2', 'h3', 'h4']) {
    if (iface[k] !== undefined && iface[k] !== '') options[k] = parseHeaderParam(iface[k], k.toUpperCase());
  }
  for (const k of ['i1', 'i2', 'i3', 'i4', 'i5']) {
    if (iface[k] !== undefined && iface[k] !== '') options[k] = iface[k];
  }
  if (iface.headerprotectionkey) options.header_protection_key = iface.headerprotectionkey;

  const allowedIps = (peer.allowedips || '0.0.0.0/0').split(',').map(v => v.trim()).filter(Boolean);
  const peerObj = {
    address: ep.server,
    port: ep.port,
    public_key: peer.publickey,
    ...(peer.presharedkey && { pre_shared_key: peer.presharedkey }),
    allowed_ips: allowedIps,
  };
  if (peer.persistentkeepalive) {
    const keepalive = parseIntOpt(peer.persistentkeepalive, 'PersistentKeepalive');
    if (keepalive > 0) peerObj.persistent_keepalive_interval = keepalive;
  }
  options.peers = [peerObj];

  return { server: ep.server, port: ep.port, label: '', options, endpoint: true };
}

export function getOutbound(profile) {
  const { type, server, serverPort: port, username, password } = profile;
  if (type === 'vless') return parseVlessLink(profile.vlessLink);
  if (type === 'amneziawg') return parseAmneziaWgConfig(profile.awgConfig);
  if (type === 'custom') {
    const options = JSON.parse(profile.options);
    if (!options || Array.isArray(options) || typeof options.type !== 'string' || !/^[a-z][a-z0-9-]*$/.test(options.type)) {
      throw new Error('Укажите JSON-объект outbound с полем type.');
    }
    const endpoint = endpointTypes.has(options.type) || profile.jsonKind === 'endpoint';
    return { server: endpoint ? undefined : options.server ?? (server || undefined), port: endpoint ? undefined : options.server_port ?? (server ? port : undefined), options, endpoint };
  }
  const auth = username ? { username, password } : {};
  if (type === 'naive') {
    return { server, port, options: { type, ...auth, ...(profile.quic && { quic: true }), tls: { enabled: true, ...(profile.tlsServerName && { server_name: profile.tlsServerName }) } } };
  }
  return { server, port, options: { type: 'socks', version: '5', ...auth, ...(profile.tcpOnly && { network: 'tcp' }) } };
}
