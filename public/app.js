import { buildConfig, hasTun, importRouterConfig, interfaceName, isConnectionEnabled, migrateProject, newId, nextTunAddress, outboundTag, validateConnection, validateProxy } from './config.js';
import { buildTunScript, singBoxScript } from './keenetic.js';
import { getOutbound } from './protocols.js';

const $ = selector => document.querySelector(selector);
const storageKey = 'kvn-route.project.v3';
const legacyKeys = ['kvn-route.project.v2', 'kvn-route.project.v1', 'kvn-route.profiles.v1'];
const typeLabel = { vless: 'VLESS', amneziawg: 'AmneziaWG', naive: 'Naive', socks: 'SOCKS5' };

const ICONS = {
  copy: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75"><rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15V5a2 2 0 012-2h10"/></svg>',
  edit: '<svg viewBox="0 0 24 24" fill="currentColor"><circle cx="12" cy="5" r="1.75"/><circle cx="12" cy="12" r="1.75"/><circle cx="12" cy="19" r="1.75"/></svg>',
  trash: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75"><path d="M3 6h18M8 6V4h8v2m-9 0l1 14h8l1-14"/></svg>',
  eye: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75"><path d="M2 12s3.5-6 10-6 10 6 10 6-3.5 6-10 6-10-6-10-6z"/><circle cx="12" cy="12" r="3"/></svg>',
  eyeOff: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75"><path d="M3 3l18 18M10.6 10.6a2 2 0 002.8 2.8M9.9 4.2A10.4 10.4 0 0112 4c6.5 0 10 8 10 8a17.7 17.7 0 01-4.3 5.4M6.6 6.6A17.7 17.7 0 002 12s3.5 8 10 8a9.8 9.8 0 004.3-1"/></svg>',
};

const connectionDialog = $('#connection-dialog');
const connectionForm = $('#connection-form');
const connectionFields = ['type', 'vlessLink', 'awgConfig', 'server', 'serverPort', 'username', 'password', 'tcpOnly', 'socksTun', 'detourId', 'tlsServerName', 'tunIndex', 'tunAddress', 'tunMtu', 'tunPriority'];
const proxyDialog = $('#proxy-dialog');
const proxyForm = $('#proxy-form');
const proxyFields = ['connectionId', 'port', 'username', 'password'];

let lanIp = '192.168.1.1';
let sessionMode = 'local';
let pendingApply = false;
let latestUpdateVersion = '';
let latestCoreVersion = '';
let currentFile = 'config.json';
let editingConnection;
let editingProxy;
let systemTuns = [];
let systemSubnets = [];
let systemPorts = [];
let pushChain = Promise.resolve();
let lastAutoTunAddress = '';
let fileContents = '';
let exportConfig = null;
let toastTimer;
let confirmCallback;
let activePage = 'connections';

function readProject() {
  try {
    const saved = JSON.parse(localStorage.getItem(storageKey));
    const migrated = migrateProject(saved);
    if (migrated) return migrated;
  } catch { /* Работа в памяти. */ }
  for (const key of legacyKeys) {
    try {
      const raw = JSON.parse(localStorage.getItem(key));
      const migrated = migrateProject(raw);
      if (migrated) {
        try { localStorage.setItem(storageKey, JSON.stringify(migrated)); } catch { /* Повторяемо. */ }
        return migrated;
      }
    } catch { /* Следующий ключ. */ }
  }
  return { nextNumber: 1, connections: [], proxies: [] };
}

const project = { nextNumber: 1, connections: [], proxies: [] };

function applyProject(next) {
  project.nextNumber = next?.nextNumber || 1;
  project.connections = Array.isArray(next?.connections) ? next.connections : [];
  project.proxies = Array.isArray(next?.proxies) ? next.proxies : [];
}

async function api(url, options = {}) {
  try {
    const response = await fetch(url, {
      credentials: 'same-origin',
      ...options,
      headers: { ...(options.body ? { 'Content-Type': 'application/json' } : {}), ...options.headers },
    });
    let data = null;
    try { data = await response.json(); } catch { /* Пустой ответ. */ }
    return { ok: response.ok, status: response.status, data };
  } catch {
    return { ok: false, status: 0, data: null };
  }
}

function toast(message) {
  const element = $('#toast');
  element.textContent = message;
  element.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { element.hidden = true; }, 3200);
}

function pushProject(clean = false) {
  const url = clean ? '/api/project?clean=1' : '/api/project';
  const body = JSON.stringify(project);
  const run = pushChain.then(async () => {
    const res = await api(url, { method: 'PUT', body });
    if (res.status === 401) {
      showLogin('Сессия истекла');
      return false;
    }
    if (!res.ok) {
      toast(res.data?.error ?? 'Не удалось сохранить на сервере');
      return false;
    }
    setPendingApply(Boolean(res.data?.pendingApply));
    return true;
  });
  pushChain = run.catch(() => false);
  return pushChain;
}

function flushProjectPush() {
  return pushChain;
}

function saveProject() {
  try {
    localStorage.setItem(storageKey, JSON.stringify(project));
  } catch { /* Игнорируем ошибку локального кэша. */ }
  render();
  pushProject();
}

function makeElement(tag, className, value) {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (value !== undefined) element.textContent = value;
  return element;
}

function sanitizeName(value) {
  return value.replace(/[^\p{L}\p{N} _.-]/gu, '-').replace(/^[^\p{L}\p{N}]+/u, '').slice(0, 48).trim();
}

function connInfo(connection) {
  try {
    const { server, port, options } = getOutbound(connection);
    const host = server ?? options.server ?? '';
    const p = port ?? options.server_port;
    return host && p ? `${host} :${p}` : host || '';
  } catch {
    return '';
  }
}

function deriveName(connection) {
  try {
    const outbound = getOutbound(connection);
    return sanitizeName(outbound.label ?? outbound.server ?? '') ||
      `${typeLabel[connection.type] ?? 'VPN'} ${project.connections.length + 1}`;
  } catch {
    return `${typeLabel[connection.type] ?? 'VPN'} ${project.connections.length + 1}`;
  }
}

function pickAvailable(values, start, max) {
  const taken = new Set(values);
  for (let value = start; value <= max; value++) if (!taken.has(value)) return value;
  for (let value = 0; value < start; value++) if (!taken.has(value)) return value;
  return '';
}

function autoTun(excludeId) {
  const others = project.connections.filter(c => c.id !== excludeId && hasTun(c));
  const tunIndex = pickAvailable([...others.map(c => c.tunIndex), ...systemTuns], 10, 99999999);
  return { tunIndex, tunAddress: nextTunAddress(others, tunIndex, systemSubnets), tunMtu: 1400, tunPriority: 'Авто' };
}

function autoPort(excludeId) {
  const others = project.proxies.filter(p => p.id !== excludeId).map(p => p.port);
  return pickAvailable([0, 22, 53, 80, 90, 139, 443, 445, 2026, 8088, ...systemPorts, ...others], 1080, 65535);
}

async function copyText(text) {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      toast('Скопировано');
      return;
    }
  } catch { /* Переходим к запасному способу для HTTP. */ }
  try {
    const area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', '');
    area.style.cssText = 'position:fixed;opacity:0;pointer-events:none';
    document.body.append(area);
    area.select();
    const copied = document.execCommand('copy');
    area.remove();
    toast(copied ? 'Скопировано' : 'Копирование недоступно');
  } catch {
    toast('Копирование недоступно');
  }
}


// --- Диалог подтверждения ---

function confirmAction(message, okLabel, onConfirm, okClass = 'danger', alertOnly = false) {
  $('#confirm-message').textContent = message;
  $('#confirm-cancel').hidden = alertOnly;
  const okBtn = $('#confirm-ok');
  okBtn.textContent = okLabel;
  okBtn.className = `btn ${okClass}`;
  confirmCallback = onConfirm;
  $('#confirm-dialog').showModal();
}
function confirmDelete(message, onConfirm) {
  confirmAction(message, 'Удалить', onConfirm, 'danger');
}
$('#confirm-ok').addEventListener('click', () => {
  $('#confirm-dialog').close();
  if (confirmCallback) confirmCallback();
});


// --- Рендер строк ---

function iconButton(icon, title, handler, extraClass) {
  const button = makeElement('button', `icon-btn ${extraClass ?? ''}`);
  button.type = 'button';
  button.title = title;
  button.setAttribute('aria-label', title);
  button.innerHTML = icon;
  button.addEventListener('click', event => { event.stopPropagation(); handler(event); });
  return button;
}

function proxyCard(proxy) {
  const connection = project.connections.find(c => c.id === proxy.connectionId);
  const vpnDisabled = !connection || !isConnectionEnabled(connection);
  const card = makeElement('article', vpnDisabled ? 'card card-inactive' : 'card');

  const top = makeElement('div', 'card-top');
  const title = makeElement('div', 'card-title');
  title.append(makeElement('h3', '', proxy.name));
  const toggle = makeElement('label', 'toggle');
  const check = makeElement('input', '');
  check.type = 'checkbox';
  check.checked = proxy.enabled;
  check.setAttribute('role', 'switch');
  check.setAttribute('aria-label', `Включить «${proxy.name}»`);
  check.addEventListener('change', () => { proxy.enabled = check.checked; saveProject(); });
  toggle.append(check, makeElement('i', ''));
  top.append(title, toggle);

  const endpoint = makeElement('div', 'endpoint');
  endpoint.append(makeElement('span', 'ip', `${lanIp} :${proxy.port}`));
  endpoint.append(iconButton(ICONS.copy, 'Копировать адрес', () => copyText(`${lanIp}:${proxy.port}`), 'copy'));

  const foot = makeElement('div', 'card-foot');
  foot.append(makeElement('span', 'chip', typeLabel[connection?.type] ?? ''));
  const connLabel = !connection ? 'Не привязано' : vpnDisabled ? `${connection.name} · VPN выключен` : connection.name;
  foot.append(makeElement('span', vpnDisabled ? 'meta warn' : 'meta', connLabel));
  const actions = makeElement('div', 'card-actions');
  actions.append(
    iconButton(ICONS.edit, 'Редактировать', () => openProxy(proxy)),
    iconButton(ICONS.trash, 'Удалить', () => confirmDelete(`Удалить прокси «${proxy.name}»?`, () => deleteProxy(proxy)), 'danger'),
  );
  foot.append(actions);

  card.append(top, endpoint, foot);
  return card;
}

function vpnRow(connection) {
  const linked = project.proxies.filter(p => p.connectionId === connection.id);
  const row = makeElement('article', 'row');

  const main = makeElement('div', 'row-main');
  main.append(
    makeElement('span', 'chip', typeLabel[connection.type] ?? connection.type),
    makeElement('div', 'row-name', connection.name),
  );

  const addr = makeElement('span', 'row-addr', connInfo(connection));
  const detourTarget = connection.detourId && project.connections.find(c => c.id === connection.detourId);
  const tun = makeElement('div', 'row-tun');
  if (hasTun(connection)) tun.append(makeElement('span', '', interfaceName(connection.tunIndex)));
  if (detourTarget) tun.append(makeElement('span', 'row-detour', `→ ${detourTarget.name}`));

  const meta = makeElement('div', 'row-meta');
  const proxies = makeElement('div', 'row-proxies');
  if (linked.length) {
    for (const proxy of linked) proxies.append(makeElement('span', 'row-proxy', proxy.name));
  } else {
    proxies.append(makeElement('span', 'row-proxy empty-proxy', '—'));
  }
  meta.append(proxies);
  const actions = makeElement('div', 'row-actions');
  actions.append(
    iconButton(ICONS.edit, 'Редактировать', () => openConnection(connection)),
    iconButton(ICONS.trash, 'Удалить', () => confirmDelete(`Удалить «${connection.name}» и его прокси?`, () => deleteConnection(connection)), 'danger'),
  );
  const toggle = makeElement('label', 'toggle');
  const check = makeElement('input', '');
  check.type = 'checkbox';
  check.checked = isConnectionEnabled(connection);
  check.setAttribute('role', 'switch');
  check.setAttribute('aria-label', `Включить «${connection.name}»`);
  check.addEventListener('change', () => {
    connection.enabled = check.checked;
    saveProject();
  });
  toggle.append(check, makeElement('i', ''));
  meta.append(actions, toggle);

  row.append(main, addr, tun, meta);
  return row;
}

function render() {
  $('#proxy-list').replaceChildren(...project.proxies.map(proxyCard));
  $('#proxy-empty').hidden = project.proxies.length > 0;
  $('#vpn-list').replaceChildren(...project.connections.map(vpnRow));
  $('#vpn-empty').hidden = project.connections.length > 0;
  if (activePage === 'export') renderExport();
}


// --- Подключение (VPN) ---

function setSeg(container, value) {
  for (const button of container.querySelectorAll('button')) button.classList.toggle('on', button.dataset.type === value);
}

function renderConnType() {
  const type = connectionForm.elements.type.value;
  const isSocks = type === 'socks';
  const showTun = !isSocks || connectionForm.elements.socksTun.checked;
  $('#conn-vless').hidden = type !== 'vless';
  $('#conn-awg').hidden = type !== 'amneziawg';
  $('#conn-manual').hidden = type === 'vless' || type === 'amneziawg';
  $('#conn-naive-extra').hidden = type !== 'naive';
  $('#conn-socks-extra').hidden = !isSocks;
  connectionForm.elements.tunIndex.closest('.field').hidden = !showTun;
  connectionForm.querySelector('.advanced').hidden = !showTun;
}

function openConnection(connection) {
  editingConnection = connection?.id;
  const detourSelect = connectionForm.elements.detourId;
  detourSelect.replaceChildren(new Option('Напрямую (без VPN)', ''));
  for (const item of project.connections) {
    if (item.id === editingConnection) continue;
    const status = isConnectionEnabled(item) ? '' : ' (отключён)';
    detourSelect.add(new Option(`${item.name} · ${typeLabel[item.type] ?? item.type}${status}`, item.id));
  }
  const hasExistingTun = connection && hasTun(connection);
  const values = connection ? {
    detourId: '', socksTun: false, ...connection,
    ...(hasExistingTun ? {} : autoTun(connection.id)),
    tunPriority: !hasExistingTun || connection.tunPriority === 'auto' ? 'Авто' : connection.tunPriority,
  } : {
    type: 'vless', vlessLink: '', awgConfig: '', server: '', serverPort: 443, username: '', password: '', tcpOnly: false, socksTun: false, detourId: '', tlsServerName: '',
    ...autoTun(),
  };
  for (const name of connectionFields) {
    const element = connectionForm.elements[name];
    if (element.type === 'checkbox') element.checked = Boolean(values[name]);
    else element.value = values[name] ?? (element.type === 'number' ? '' : '');
  }
  connectionForm.elements.type.value = values.type;
  lastAutoTunAddress = !hasExistingTun || values.tunAddress === `172.16.${100 + values.tunIndex}.1/30` ? values.tunAddress : '';
  setSeg($('#conn-seg'), values.type);
  renderConnType();
  $('#connection-title').textContent = connection?.name || 'Новое подключение';
  $('#connection-name-input').value = connection?.name || '';
  connectionForm.querySelector('button[type="submit"]').textContent = editingConnection ? 'Сохранить' : 'Создать';
  $('#delete-connection').hidden = !editingConnection;
  $('#connection-error').hidden = true;
  clearErrors(connectionForm);
  connectionDialog.showModal();
}

function clearErrors(form) {
  for (const control of form.querySelectorAll('[aria-invalid=true]')) control.removeAttribute('aria-invalid');
  form.querySelectorAll('.field-error').forEach(element => element.remove());
}

function reportError(form, error) {
  clearErrors(form);
  const field = form.elements[error.field];
  const label = field?.closest('.field') || field?.closest('label') || field?.closest('details');
  if (label && !label.closest('[hidden]')) {
    if (label.tagName === 'DETAILS') label.open = true;
    const message = makeElement('small', 'field-error', error.message);
    label.append(message);
    field.setAttribute('aria-invalid', 'true');
    field.focus();
    message.scrollIntoView({ block: 'nearest' });
    return;
  }
  const box = form.id === 'connection-form' ? $('#connection-error') : $('#proxy-error');
  box.textContent = error.message;
  box.hidden = false;
}

connectionForm.addEventListener('submit', event => {
  event.preventDefault();
  const previous = project.connections.find(c => c.id === editingConnection);
  const connection = Object.fromEntries(connectionFields.map(name => {
    const element = connectionForm.elements[name];
    return [name, element.type === 'checkbox' ? element.checked : element.type === 'number' ? element.valueAsNumber : element.value.trim()];
  }));
  connection.id = editingConnection ?? newId();
  connection.enabled = previous?.enabled ?? true;
  connection.name = $('#connection-name-input').value.trim();
  if (connection.type === 'vless' || connection.type === 'amneziawg') {
    connection.server = '';
    connection.serverPort = 0;
    connection.username = connection.password = '';
    connection.tcpOnly = false;
    connection.tlsServerName = '';
  }
  if (connection.type !== 'vless') connection.vlessLink = '';
  if (connection.type !== 'amneziawg') connection.awgConfig = '';
  if (!connection.name) connection.name = deriveName(connection);
  connection.tunPriority = !connection.tunPriority || ['auto', 'авто'].includes(String(connection.tunPriority).toLowerCase()) ? 'auto' : Number(connection.tunPriority);
  if (!hasTun(connection)) {
    connection.tunIndex = 0;
    connection.tunAddress = '';
    connection.tunMtu = 0;
  }
  if (connection.type !== 'socks') {
    connection.detourId = '';
    connection.socksTun = false;
  }
  const error = validateConnection(connection, project.connections.filter(c => c.id !== connection.id), systemTuns, systemSubnets);
  if (error) return reportError(connectionForm, error);
  if (previous) Object.assign(previous, connection);
  else project.connections.push(connection);
  connectionDialog.close();
  saveProject();
  toast('Подключение сохранено');
});

$('#delete-connection').addEventListener('click', () => {
  confirmDelete('Удалить это подключение и его прокси?', () => {
    deleteConnectionById(editingConnection);
    connectionDialog.close();
  });
});

$('#conn-seg').addEventListener('click', event => {
  const button = event.target.closest('button[data-type]');
  if (!button) return;
  connectionForm.elements.type.value = button.dataset.type;
  if (connectionForm.elements.serverPort.value === '' && button.dataset.type !== 'vless' && button.dataset.type !== 'amneziawg') {
    connectionForm.elements.serverPort.value = button.dataset.type === 'socks' ? 1080 : 443;
  }
  setSeg($('#conn-seg'), button.dataset.type);
  renderConnType();
});

connectionForm.elements.socksTun.addEventListener('change', () => {
  if (connectionForm.elements.socksTun.checked && !connectionForm.elements.tunAddress.value.trim()) {
    const defaults = autoTun(editingConnection);
    connectionForm.elements.tunIndex.value = defaults.tunIndex;
    connectionForm.elements.tunAddress.value = defaults.tunAddress;
    connectionForm.elements.tunMtu.value = defaults.tunMtu;
    connectionForm.elements.tunPriority.value = defaults.tunPriority;
    lastAutoTunAddress = defaults.tunAddress;
  }
  renderConnType();
});

connectionForm.elements.tunIndex.addEventListener('input', () => {
  const index = connectionForm.elements.tunIndex.valueAsNumber;
  const addrInput = connectionForm.elements.tunAddress;
  if (!Number.isInteger(index) || index < 0 || !lastAutoTunAddress || addrInput.value.trim() !== lastAutoTunAddress) return;
  const next = nextTunAddress(project.connections.filter(c => c.id !== editingConnection), index, systemSubnets);
  addrInput.value = next;
  lastAutoTunAddress = next;
});

function wirePencil(titleRow, titleEl, inputEl) {
  titleRow.querySelector('.pencil').addEventListener('click', () => {
    titleRow.classList.add('edit');
    inputEl.focus();
    inputEl.select();
  });
  inputEl.addEventListener('keydown', event => {
    if (event.key === 'Enter' || event.key === 'Escape') {
      event.preventDefault();
      titleEl.textContent = inputEl.value.trim() || titleEl.textContent;
      inputEl.value = titleEl.textContent;
      titleRow.classList.remove('edit');
    }
  });
}
wirePencil($('#connection-title-row'), $('#connection-title'), $('#connection-name-input'));


// --- Прокси ---

function openProxy(proxy) {
  editingProxy = proxy?.id;
  const select = proxyForm.elements.connectionId;
  const submit = proxyForm.querySelector('button[type="submit"]');
  if (!project.connections.length) {
    select.replaceChildren(new Option('Нет доступных VPN', ''));
    select.disabled = true;
    submit.disabled = true;
    submit.textContent = 'Создать';
    proxyForm.elements.port.value = autoPort();
    proxyForm.elements.username.value = '';
    proxyForm.elements.password.value = '';
    $('#proxy-title').textContent = 'Новый прокси';
    $('#proxy-name-input').value = '';
    $('#delete-proxy').hidden = true;
    clearErrors(proxyForm);
    $('#proxy-error').textContent = 'Сначала создайте хотя бы одно VPN-подключение.';
    $('#proxy-error').hidden = false;
    proxyDialog.showModal();
    return;
  }
  select.disabled = false;
  submit.disabled = false;
  submit.textContent = editingProxy ? 'Сохранить' : 'Создать';
  select.replaceChildren(...project.connections.map(c => new Option(`${c.name} · ${typeLabel[c.type]}`, c.id)));
  proxyForm.elements.port.value = proxy?.port ?? autoPort();
  proxyForm.elements.username.value = proxy?.username ?? '';
  proxyForm.elements.password.value = proxy?.password ?? '';
  select.value = proxy?.connectionId ?? (project.connections.length === 1 ? project.connections[0].id : '');
  $('#proxy-title').textContent = proxy?.name || 'Новый прокси';
  $('#proxy-name-input').value = proxy?.name || '';
  $('#delete-proxy').hidden = !editingProxy;
  $('#proxy-error').hidden = true;
  clearErrors(proxyForm);
  proxyDialog.showModal();
}

proxyForm.addEventListener('submit', event => {
  event.preventDefault();
  const previous = project.proxies.find(p => p.id === editingProxy);
  const proxy = Object.fromEntries(proxyFields.map(name => {
    const element = proxyForm.elements[name];
    return [name, element.type === 'number' ? element.valueAsNumber : element.value.trim()];
  }));
  proxy.id = editingProxy ?? newId();
  proxy.name = $('#proxy-name-input').value.trim() || `Прокси ${project.nextNumber}`;
  proxy.auth = Boolean(proxy.username || proxy.password);
  if (!proxy.auth) proxy.username = proxy.password = '';
  proxy.enabled = previous?.enabled ?? true;
  const error = validateProxy(proxy, project.proxies.filter(p => p.id !== proxy.id), project.connections, systemPorts);
  if (error) return reportError(proxyForm, error);
  if (previous) Object.assign(previous, proxy);
  else {
    project.proxies.push(proxy);
    project.nextNumber += 1;
  }
  proxyDialog.close();
  saveProject();
  toast('Прокси сохранён');
});

$('#delete-proxy').addEventListener('click', () => {
  confirmDelete('Удалить этот прокси?', () => {
    deleteProxyById(editingProxy);
    proxyDialog.close();
  });
});

wirePencil($('#proxy-title-row'), $('#proxy-title'), $('#proxy-name-input'));


// --- Удаление ---

function deleteConnectionById(id) {
  project.connections = project.connections.filter(c => c.id !== id);
  for (const c of project.connections) if (c.detourId === id) c.detourId = '';
  project.proxies = project.proxies.filter(p => p.connectionId !== id);
  saveProject();
  toast('Подключение удалено');
}

function deleteProxyById(id) {
  project.proxies = project.proxies.filter(p => p.id !== id);
  saveProject();
  toast('Прокси удалён');
}

function deleteConnection(connection) { deleteConnectionById(connection.id); }
function deleteProxy(proxy) { deleteProxyById(proxy.id); }


// --- Панель действий и навигация ---

const addBtn = $('#add-btn');
const addMenu = $('#add-menu');
function setAddMenu(open) {
  addMenu.hidden = !open;
  addBtn.setAttribute('aria-expanded', String(open));
}
addBtn.addEventListener('click', event => {
  event.stopPropagation();
  setAddMenu(addMenu.hidden);
});
document.addEventListener('click', event => {
  if (!addMenu.hidden && !event.target.closest('.menu-wrap')) setAddMenu(false);
});
document.addEventListener('keydown', event => {
  if (event.key === 'Escape' && !addMenu.hidden) setAddMenu(false);
});

$('#add-proxy').addEventListener('click', () => { setAddMenu(false); openProxy(); });
$('#add-vpn').addEventListener('click', () => { setAddMenu(false); openConnection(); });
$('#empty-add-proxy').addEventListener('click', () => openProxy());
$('#empty-add-vpn').addEventListener('click', () => openConnection());
$('#logout-btn').addEventListener('click', async () => {
  await api('/api/logout', { method: 'POST' });
  showLogin();
});

// Переключение бокового меню (сворачивание / мобильная панель).
const sidebarToggle = $('#sidebar-toggle');
sidebarToggle.setAttribute('aria-expanded', String(!document.documentElement.classList.contains('sidebar-collapsed')));
sidebarToggle.addEventListener('click', () => {
  const collapsed = document.documentElement.classList.toggle('sidebar-collapsed');
  try { localStorage.setItem('sidebar-collapsed', collapsed ? '1' : '0'); } catch { /* Без хранилища. */ }
  sidebarToggle.setAttribute('aria-expanded', String(!collapsed));
});
$('#mobile-sidebar-toggle').addEventListener('click', () => {
  document.documentElement.classList.toggle('sidebar-open');
});

for (const button of document.querySelectorAll('[data-close]')) {
  button.addEventListener('click', () => button.closest('dialog').close());
}


// --- Экспорт ---

function maskSecrets(value) {
  if (Array.isArray(value)) return value.map(maskSecrets);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [
      key, /pass|user|uuid|secret|token|key|auth|short_id|headers/i.test(key) ? '••••••' : maskSecrets(item),
    ]));
  }
  return value;
}

function highlightTokens(contents, pattern, classify) {
  const fragment = document.createDocumentFragment();
  let end = 0;
  for (const match of contents.matchAll(pattern)) {
    fragment.append(contents.slice(end, match.index));
    classify(match, fragment);
    end = match.index + match[0].length;
  }
  fragment.append(contents.slice(end));
  return fragment;
}

function showCode(contents, isJson) {
  const preview = $('#file-preview');
  if (isJson && contents.startsWith('{')) {
    const jsonTokens = /("(?:[^"\\]|\\.)*")(\s*:)|("(?:[^"\\]|\\.)*")|\b(true|false|null)\b|(-?\d+(?:\.\d+)?)|([{}\[\],])/g;
    preview.replaceChildren(highlightTokens(contents, jsonTokens, (match, fragment) => {
      if (match[1]) {
        fragment.append(makeElement('span', 'syntax-key', match[1]), makeElement('span', 'syntax-punct', match[2]));
      } else if (match[3]) {
        fragment.append(makeElement('span', 'syntax-string', match[3]));
      } else if (match[4]) {
        fragment.append(makeElement('span', 'syntax-keyword', match[4]));
      } else if (match[5]) {
        fragment.append(makeElement('span', 'syntax-value', match[5]));
      } else {
        fragment.append(makeElement('span', 'syntax-punct', match[6]));
      }
    }));
    return;
  }
  if (!isJson && contents.startsWith('#!')) {
    const shTokens = /(#[^\n]*)|("(?:[^"\\]|\\.)*"|'[^']*')|(\$\{?[A-Za-z_][A-Za-z0-9_]*\}?|\$\d)|\b(if|then|else|elif|fi|case|esac|for|in|do|done|while|return|exit|read|continue|break)\b|\b(\d+)\b/g;
    preview.replaceChildren(highlightTokens(contents, shTokens, (match, fragment) => {
      const className = match[1] ? 'syntax-comment' : match[2] ? 'syntax-string' : match[3] ? 'syntax-key' : match[4] ? 'syntax-keyword' : 'syntax-value';
      fragment.append(makeElement('span', className, match[0]));
    }));
    return;
  }
  preview.textContent = contents;
}

function renderExport() {
  const isJson = currentFile === 'config.json';
  const config = buildConfig(project.connections, project.proxies, 'keenetic');
  exportConfig = config;

  $('#file-name').textContent = currentFile;
  for (const button of document.querySelectorAll('[data-file]')) button.classList.toggle('on', button.dataset.file === currentFile);

  fileContents = '';
  let preview = 'Добавьте прокси или подключение для экспорта.';
  if (config && isJson) {
    fileContents = `${JSON.stringify(config, null, 2)}\n`;
    preview = JSON.stringify(maskSecrets(config), null, 2);
  } else if (config) {
    fileContents = currentFile === 'S40tuns' ? buildTunScript(project.connections) : singBoxScript;
    preview = fileContents;
  }
  showCode(preview, isJson);
  $('#copy-file').disabled = !fileContents;
  $('#download-preview').disabled = !fileContents;
  $('#apply-router').disabled = sessionMode !== 'keenetic' && !config;
}

for (const button of document.querySelectorAll('[data-file]')) {
  button.addEventListener('click', () => {
    currentFile = button.dataset.file;
    renderExport();
  });
}

$('#copy-file').addEventListener('click', () => copyText(fileContents));

function download(blob, fileName) {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = fileName;
  anchor.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  toast(`${fileName} сохранён`);
}
function downloadCurrentFile() {
  const type = currentFile === 'config.json' ? 'application/json' : 'text/plain';
  download(new Blob([fileContents], { type }), currentFile);
}
$('#download-preview').addEventListener('click', downloadCurrentFile);

const applyBtn = $('#apply-router');
const applyBanner = $('#apply-banner');
const applyBannerBtn = $('#apply-banner-btn');

function setPendingApply(value) {
  pendingApply = Boolean(value);
  applyBanner.hidden = !(sessionMode === 'keenetic' && pendingApply);
}

async function applyToRouter(triggerBtn) {
  let config;
  try {
    config = buildConfig(project.connections, project.proxies, 'keenetic');
  } catch (error) {
    toast(error.message);
    return;
  }
  triggerBtn.disabled = true;
  await flushProjectPush();
  const payload = config ? { config, project } : { empty: true, project };
  const res = await api('/api/apply', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
  triggerBtn.disabled = false;
  if (res.status === 401) return showLogin('Сессия истекла');
  if (res.ok) {
    setPendingApply(false);
    toast(config ? 'Конфигурация применена на роутере' : 'Службы остановлены, конфигурация очищена');
  } else {
    toast(res.data?.error ?? 'Ошибка применения');
  }
}

applyBtn.addEventListener('click', () => applyToRouter(applyBtn));
applyBannerBtn.addEventListener('click', () => applyToRouter(applyBannerBtn));


// --- Настройки и обновления ---

const autoUpdateToggle = $('#auto-update-toggle');
const appActionBtn = $('#app-action-btn');
const coreActionBtn = $('#core-action-btn');
const rollbackCoreBtn = $('#rollback-core-btn');
const currentAppVersion = $('#app-version').textContent;
let appUpdateReady = false;
let coreUpdateReady = false;

function setActionButton(button, ready, label = ready ? 'Обновить' : 'Проверить') {
  button.textContent = label;
  button.className = ready ? 'code-btn apply' : 'code-btn accent';
}

function setAppMeta(text) {
  const meta = $('#app-update-meta');
  const link = makeElement('a', 'accent', 'GitHub');
  link.href = 'https://github.com/denash-git/KVNLink';
  link.target = '_blank';
  link.rel = 'noopener noreferrer';
  meta.replaceChildren(text, ' · ', link);
}

function renderCoreMeta(version, rollback, extra = '') {
  const base = version ? `Установлена: v${version}` : 'Ядро не установлено';
  $('#core-version-meta').textContent = `${extra || base} · Leadaxe/sing-box-lx`;
  rollbackCoreBtn.hidden = !rollback;
}

async function loadSettings() {
  const res = await api('/api/settings');
  if (res.status === 401) return showLogin();
  if (res.ok && res.data) {
    autoUpdateToggle.checked = Boolean(res.data.autoUpdate);
    setPendingApply(Boolean(res.data.pendingApply));
    renderCoreMeta(res.data.coreVersion, res.data.coreRollback);
  }
  $('#core-update-box').hidden = sessionMode !== 'keenetic';
}

autoUpdateToggle.addEventListener('change', async () => {
  const res = await api('/api/settings', {
    method: 'PUT',
    body: JSON.stringify({ autoUpdate: autoUpdateToggle.checked }),
  });
  if (res.status === 401) return showLogin('Сессия истекла');
  if (!res.ok) {
    autoUpdateToggle.checked = !autoUpdateToggle.checked;
    toast(res.data?.error ?? 'Не удалось сохранить настройку');
    return;
  }
  toast(autoUpdateToggle.checked ? 'Автообновление включено (раз в сутки)' : 'Автообновление выключено');
});

appActionBtn.addEventListener('click', async () => {
  if (appUpdateReady) {
    confirmAction(
      `Обновить KVN Link (${currentAppVersion} → v${latestUpdateVersion})? Текущие настройки будут сохранены.`,
      'Обновить',
      async () => {
        appActionBtn.disabled = true;
        const res = await api('/api/updates/apply', {
          method: 'POST',
          body: JSON.stringify({ version: latestUpdateVersion }),
        });
        appActionBtn.disabled = false;
        if (res.status === 401) return showLogin('Сессия истекла');
        if (res.ok) {
          toast('Обновление установлено, перезапуск панели…');
          setTimeout(() => location.reload(), 3000);
        } else {
          toast(res.data?.error ?? 'Ошибка обновления');
        }
      },
      'blue-solid',
    );
    return;
  }

  appActionBtn.disabled = true;
  const res = await api('/api/updates/check');
  appActionBtn.disabled = false;
  if (res.status === 401) return showLogin('Сессия истекла');
  if (!res.ok) {
    toast(res.data?.error ?? 'Не удалось проверить обновления');
    return;
  }
  const info = res.data;
  latestUpdateVersion = info.latestVersion || '';
  appUpdateReady = Boolean(info.hasUpdate);
  setActionButton(appActionBtn, appUpdateReady);
  setAppMeta(info.hasUpdate
    ? `Доступна v${info.latestVersion} (текущая v${info.currentVersion})`
    : `Установлена актуальная версия v${info.currentVersion}`);
  const notes = $('#update-notes');
  notes.textContent = info.releaseNotes || '';
  notes.hidden = !(info.hasUpdate && info.releaseNotes);
});

coreActionBtn.addEventListener('click', async () => {
  if (coreUpdateReady) {
    const label = latestCoreVersion ? ` до v${latestCoreVersion}` : '';
    confirmAction(
      `Установить ядро sing-box-lx${label}? Текущий config.json будет проверен до замены, а прежний бинарник сохранится для отката.`,
      'Установить',
      async () => {
        coreActionBtn.disabled = true;
        const res = await api('/api/updates/core', {
          method: 'POST',
          body: JSON.stringify(latestCoreVersion ? { version: latestCoreVersion } : {}),
        });
        coreActionBtn.disabled = false;
        if (res.status === 401) return showLogin('Сессия истекла');
        if (res.ok) {
          coreUpdateReady = false;
          setActionButton(coreActionBtn, false);
          renderCoreMeta(res.data?.coreVersion, res.data?.coreRollback);
          toast(res.data?.output || 'Ядро sing-box-lx обновлено');
        } else {
          toast(res.data?.error ?? 'Ошибка обновления ядра');
        }
      },
      'blue-solid',
    );
    return;
  }

  coreActionBtn.disabled = true;
  const res = await api('/api/updates/core');
  coreActionBtn.disabled = false;
  if (res.status === 401) return showLogin('Сессия истекла');
  if (!res.ok) {
    toast(res.data?.error ?? 'Не удалось проверить релиз sing-box-lx');
    return;
  }
  const info = res.data;
  latestCoreVersion = info.latest || '';
  coreUpdateReady = !info.current || Boolean(info.hasUpdate);
  setActionButton(coreActionBtn, coreUpdateReady, coreUpdateReady ? (info.current ? 'Обновить' : 'Установить') : 'Проверить');
  const statusText = !info.current
    ? `Ядро не установлено · доступна v${info.latest}`
    : info.hasUpdate
      ? `Доступна v${info.latest} (установлена v${info.current})`
      : `Установлена актуальная версия v${info.current}`;
  renderCoreMeta(info.current, info.rollbackAvailable, statusText);
});

rollbackCoreBtn.addEventListener('click', () => {
  confirmAction(
    'Откатить бинарник sing-box к предыдущей сохранённой версии?',
    'Откатить',
    async () => {
      rollbackCoreBtn.disabled = true;
      const res = await api('/api/updates/core/rollback', { method: 'POST' });
      rollbackCoreBtn.disabled = false;
      if (res.status === 401) return showLogin('Сессия истекла');
      if (res.ok) {
        coreUpdateReady = false;
        setActionButton(coreActionBtn, false);
        renderCoreMeta(res.data?.coreVersion, res.data?.coreRollback);
        toast(res.data?.output || 'Ядро sing-box откачено');
      } else {
        toast(res.data?.error ?? 'Ошибка отката ядра');
      }
    },
  );
});


// --- Авторизация и загрузка ---

const authView = $('#auth-view');
const appShell = $('#app-shell');
const loginForm = $('#login-form');
const loginError = $('#login-error');
const passInput = $('#login-pass');
const passToggle = $('#pass-toggle');

passToggle.addEventListener('click', () => {
  const shown = passInput.type === 'text';
  passInput.type = shown ? 'password' : 'text';
  passToggle.setAttribute('aria-pressed', String(!shown));
  passToggle.innerHTML = shown ? ICONS.eye : ICONS.eyeOff;
});

function showLogin(message = '') {
  appShell.hidden = true;
  authView.hidden = false;
  passInput.value = '';
  loginError.textContent = message;
  loginError.hidden = !message;
  $('#login-user').focus();
}

function updateSessionInfo(info) {
  sessionMode = info?.mode || 'local';
  const host = location.hostname;
  const remoteHost = host && host !== '127.0.0.1' && host !== 'localhost' ? host : '';
  lanIp = (info?.lanIp && info.lanIp !== '127.0.0.1') ? info.lanIp : (remoteHost || '192.168.1.1');
  applyBtn.hidden = sessionMode !== 'keenetic';
  setPendingApply(Boolean(info?.pendingApply));
}

async function enterApp() {
  const res = await api('/api/project');
  if (res.status === 401) return showLogin();
  if (!res.ok) throw new Error(res.data?.error ?? 'Не удалось загрузить проект с роутера');
  systemTuns = Array.isArray(res.data?.systemTuns) ? res.data.systemTuns : [];
  systemSubnets = Array.isArray(res.data?.systemSubnets) ? res.data.systemSubnets : [];
  systemPorts = Array.isArray(res.data?.systemPorts) ? res.data.systemPorts : [];
  const remote = migrateProject(res.data?.project);
  let importedWarnings = [];
  if (remote) {
    applyProject(remote);
  } else if (res.data?.existingRouter?.config) {
    const imported = importRouterConfig(res.data.existingRouter.config, res.data.existingRouter.s40tuns);
    if (imported) {
      importedWarnings = Array.isArray(imported.warnings) ? imported.warnings : [];
      applyProject({ nextNumber: imported.nextNumber, connections: imported.connections, proxies: imported.proxies });
      try { localStorage.setItem(storageKey, JSON.stringify(project)); } catch { /* Игнорируем ошибку кэша. */ }
      await pushProject(importedWarnings.length === 0);
      if (!importedWarnings.length) toast('Подхвачены текущие настройки роутера');
    }
  } else {
    const local = readProject();
    applyProject(local);
    if (local.connections.length || local.proxies.length) await pushProject();
  }
  setPendingApply(Boolean(res.data?.pendingApply) || importedWarnings.length > 0);
  authView.hidden = true;
  appShell.hidden = false;
  render();
  setPage();
  if (importedWarnings.length) {
    confirmAction(
      `Существующий config.json импортирован не полностью:\n• ${importedWarnings.join('\n• ')}\n\nПеред применением проверьте настройки — старый конфиг будет сохранён в резервную копию.`,
      'Понятно',
      () => {},
      'blue-solid',
      true,
    );
  }
}

loginForm.addEventListener('submit', async event => {
  event.preventDefault();
  const login = loginForm.elements.login.value.trim();
  const password = loginForm.elements.password.value;
  if (!login || !password) {
    loginError.textContent = 'Введите логин и пароль';
    loginError.hidden = false;
    return;
  }
  const submit = $('#login-submit');
  submit.disabled = true;
  loginError.hidden = true;
  try {
    const res = await api('/api/login', { method: 'POST', body: JSON.stringify({ login, password }) });
    if (!res.ok) {
      loginError.textContent = res.data?.error ?? (res.status === 0 ? 'Сервер не отвечает — проверьте lighttpd на роутере' : 'Ошибка входа');
      loginError.hidden = false;
      return;
    }
    updateSessionInfo(res.data);
    await enterApp();
  } catch (error) {
    loginError.textContent = error?.message || 'Ошибка входа';
    loginError.hidden = false;
  } finally {
    submit.disabled = false;
  }
});


// --- Навигация ---

function setPage() {
  const requested = location.hash.slice(1);
  activePage = ['connections', 'export', 'settings'].includes(requested) ? requested : 'connections';
  for (const link of document.querySelectorAll('[data-nav]')) {
    if (link.dataset.nav === activePage) link.classList.add('active');
    else link.classList.remove('active');
  }
  for (const page of document.querySelectorAll('.page')) page.hidden = page.id !== activePage;
  document.documentElement.classList.remove('sidebar-open');
  if (activePage === 'export') renderExport();
  if (activePage === 'settings') loadSettings();
  window.scrollTo(0, 0);
}

window.addEventListener('hashchange', setPage);

(async () => {
  const res = await api('/api/session');
  updateSessionInfo(res.data);
  if (!res.ok) {
    showLogin(res.data?.error ?? 'Нет связи с API панели — проверьте lighttpd на роутере');
    return;
  }
  if (res.data?.authenticated) {
    try {
      await enterApp();
    } catch (error) {
      authView.hidden = true;
      appShell.hidden = false;
      render();
      setPage();
      toast(error?.message || 'Ошибка загрузки конфигурации');
    }
  } else {
    showLogin();
  }
})();
