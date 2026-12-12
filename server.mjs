import { createServer } from 'node:http';
import { createHash, randomBytes } from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const isRouter = process.env.KVN_LINK_MODE === 'keenetic' || (existsSync('/bin/ndmc') && existsSync('/opt/bin/kvn-link'));

const assets = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/app.js', ['app.js', 'text/javascript; charset=utf-8']],
  ['/config.js', ['config.js', 'text/javascript; charset=utf-8']],
  ['/protocols.js', ['protocols.js', 'text/javascript; charset=utf-8']],
  ['/keenetic.js', ['keenetic.js', 'text/javascript; charset=utf-8']],
  ['/theme.js', ['theme.js', 'text/javascript; charset=utf-8']],
  ['/style.css', ['style.css', 'text/css; charset=utf-8']],
  ['/favicon.svg', ['favicon.svg', 'image/svg+xml; charset=utf-8']],
]);

const port = Number(process.env.KVN_LINK_PORT ?? process.env.KVN_ROUTE_PORT ?? (isRouter ? 2026 : 4173));
const host = process.env.KVN_LINK_HOST ?? (isRouter ? '0.0.0.0' : '127.0.0.1');
const devUser = process.env.KVN_LINK_USER ?? 'admin';
const devPass = process.env.KVN_LINK_PASS ?? 'admin';
const githubRepo = process.env.KVN_LINK_REPO ?? 'denash-git/KVNLink';
const kvnCli = process.env.KVN_LINK_CLI ?? '/opt/bin/kvn-link';
const lanDevice = process.env.KVN_LINK_LAN_DEVICE ?? process.env.KVN_ROUTE_LAN_DEVICE ?? 'br0';

const dataDir = process.env.KVN_LINK_DATA_DIR ?? (isRouter ? '/opt/etc/kvn-link' : __dirname);
const dataFile = process.env.KVN_LINK_DATA_FILE ?? path.join(dataDir, isRouter ? 'project.json' : '.kvn-link-data.json');
const settingsFile = process.env.KVN_LINK_SETTINGS_FILE ?? path.join(dataDir, isRouter ? 'settings.json' : '.kvn-link-settings.json');
const { version } = JSON.parse(await readFile(path.join(__dirname, 'package.json'), 'utf8'));

const sessions = new Map();
const SESSION_TTL_MS = 24 * 60 * 60 * 1000;
const CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;

function sendJson(response, status, payload, extraHeaders = {}) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', ...extraHeaders });
  response.end(JSON.stringify(payload));
}

function parseCookies(header = '') {
  const result = {};
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx > 0) result[part.slice(0, idx).trim()] = part.slice(idx + 1).trim();
  }
  return result;
}

function getSession(request) {
  const sid = parseCookies(request.headers.cookie).kvn_link_sid;
  if (!sid) return null;
  const entry = sessions.get(sid);
  if (!entry || entry.expires < Date.now()) {
    sessions.delete(sid);
    return null;
  }
  entry.expires = Date.now() + SESSION_TTL_MS;
  return { sid, ...entry };
}

async function readBody(request, limit = 1024 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > limit) throw new Error('Payload too large');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function readJsonFile(file, fallback) {
  try {
    return JSON.parse(await readFile(file, 'utf8'));
  } catch {
    return fallback;
  }
}

async function writeJsonFile(file, value) {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, `${JSON.stringify(value, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
}

async function getSettings() {
  const saved = await readJsonFile(settingsFile, {});
  return {
    autoUpdate: Boolean(saved?.autoUpdate),
    pendingApply: Boolean(saved?.pendingApply),
    lastCheckedAt: saved?.lastCheckedAt ?? null,
    latestKnownVersion: saved?.latestKnownVersion ?? null,
  };
}

async function saveSettings(patch) {
  const next = { ...(await getSettings()), ...patch };
  await writeJsonFile(settingsFile, next);
  return next;
}

async function detectLanIp() {
  if (!isRouter) return '127.0.0.1';
  try {
    const { stdout } = await execFileAsync('ip', ['-o', '-4', 'addr', 'show', 'dev', lanDevice], { timeout: 3000 });
    const match = /\binet\s+(\d+\.\d+\.\d+\.\d+)\//.exec(stdout);
    if (match) return match[1];
  } catch { /* Используем адрес по умолчанию. */ }
  return '192.168.1.1';
}

async function detectRciUrl() {
  if (process.env.KVN_LINK_RCI_URL) return process.env.KVN_LINK_RCI_URL.replace(/\/$/, '');
  if (!isRouter) return '';
  try {
    const { stdout } = await execFileAsync('/bin/ndmc', ['-c', 'show ip http'], { timeout: 3000 });
    const match = /^\s*port\s+(\d+)/m.exec(stdout);
    return `http://127.0.0.1:${match?.[1] ?? '80'}`;
  } catch {
    return 'http://127.0.0.1:80';
  }
}

async function verifyCredentials(login, password) {
  const rciUrl = await detectRciUrl();
  if (!rciUrl) {
    return { ok: login.toLowerCase() === devUser.toLowerCase() && password === devPass };
  }
  try {
    const challengeRes = await fetch(`${rciUrl}/auth`);
    const realm = challengeRes.headers.get('x-ndm-realm');
    const challenge = challengeRes.headers.get('x-ndm-challenge');
    if (!realm || !challenge) return { ok: false, unreachable: true };
    const md5 = createHash('md5').update(`${login}:${realm}:${password}`).digest('hex');
    const sha = createHash('sha256').update(`${challenge}${md5}`).digest('hex');
    const authRes = await fetch(`${rciUrl}/auth`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ login, password: sha }),
    });
    return { ok: authRes.ok };
  } catch {
    return { ok: false, unreachable: true };
  }
}

function compareSemver(a = '0.0.0', b = '0.0.0') {
  const pa = String(a).replace(/^v/i, '').split('.').map(n => parseInt(n, 10) || 0);
  const pb = String(b).replace(/^v/i, '').split('.').map(n => parseInt(n, 10) || 0);
  for (let i = 0; i < 3; i++) {
    if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pa[i] ?? 0) - (pb[i] ?? 0);
  }
  return 0;
}

async function checkGithubUpdates() {
  const headers = { 'User-Agent': `KVN-Link/${version}`, Accept: 'application/vnd.github+json' };
  let latestTag = '';
  let releaseUrl = `https://github.com/${githubRepo}/releases`;
  let releaseNotes = '';

  const relRes = await fetch(`https://api.github.com/repos/${githubRepo}/releases/latest`, { headers });
  if (relRes.ok) {
    const data = await relRes.json();
    latestTag = String(data.tag_name ?? '').replace(/^v/i, '');
    releaseUrl = data.html_url ?? releaseUrl;
    releaseNotes = String(data.body ?? '').slice(0, 600);
  } else if (relRes.status === 404) {
    const tagsRes = await fetch(`https://api.github.com/repos/${githubRepo}/tags?per_page=1`, { headers });
    if (tagsRes.ok) {
      const tags = await tagsRes.json();
      if (Array.isArray(tags) && tags[0]?.name) {
        latestTag = String(tags[0].name).replace(/^v/i, '');
      }
    }
  } else {
    throw new Error(`GitHub API ответил кодом ${relRes.status}`);
  }

  let core = null;
  if (isRouter && existsSync(kvnCli)) {
    try {
      const { stdout } = await execFileAsync(kvnCli, ['check'], { timeout: 15000 });
      const lines = stdout.trim().split(/\r?\n/);
      core = { current: lines[0] ?? 'не установлен', archive: lines[1] ?? '' };
    } catch { /* Игнорируем ошибку проверки ядра. */ }
  }

  const hasUpdate = Boolean(latestTag && compareSemver(latestTag, version) > 0);
  await saveSettings({ lastCheckedAt: new Date().toISOString(), latestKnownVersion: latestTag || version });
  return {
    repo: githubRepo,
    currentVersion: version,
    latestVersion: latestTag || version,
    hasUpdate,
    releaseUrl,
    releaseNotes,
    core,
  };
}

async function applyRouterBundle(body) {
  if (!isRouter) throw new Error('Применение доступно только на роутере Keenetic');
  if (!body?.config || typeof body.tunScript !== 'string' || typeof body.singBoxScript !== 'string') {
    throw new Error('Некорректный комплект конфигурации');
  }
  const stage = await mkdtemp(path.join(os.tmpdir(), 'kvn-link-apply-'));
  try {
    await writeFile(path.join(stage, 'config.json'), `${JSON.stringify(body.config, null, 2)}\n`, 'utf8');
    await writeFile(path.join(stage, 'S40tuns'), body.tunScript.replace(/\r\n/g, '\n'), 'utf8');
    await writeFile(path.join(stage, 'S99sing-box'), body.singBoxScript.replace(/\r\n/g, '\n'), 'utf8');
    await execFileAsync(kvnCli, ['apply-dir', stage], { timeout: 30000 });
    await saveSettings({ pendingApply: false });
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}

let updateTimer = null;
async function runAutoUpdateTick() {
  if (!isRouter) return;
  try {
    const settings = await getSettings();
    if (!settings.autoUpdate) return;
    const info = await checkGithubUpdates();
    if (info.hasUpdate) {
      console.log(`Auto-updating KVN Link: ${info.currentVersion} -> ${info.latestVersion}`);
      await execFileAsync(kvnCli, ['self-update', `v${info.latestVersion}`], { timeout: 120000 });
    }
  } catch (error) {
    console.error('Auto-update check failed:', error.message);
  }
}

function scheduleAutoUpdate(enabled) {
  if (updateTimer) {
    clearInterval(updateTimer);
    updateTimer = null;
  }
  if (enabled && isRouter) {
    updateTimer = setInterval(runAutoUpdateTick, CHECK_INTERVAL_MS);
  }
}

scheduleAutoUpdate((await getSettings()).autoUpdate);

async function handleApi(request, response, route) {
  const mode = isRouter ? 'keenetic' : 'local';

  if (route === '/api/session' && request.method === 'GET') {
    const session = getSession(request);
    const settings = await getSettings();
    const lanIp = await detectLanIp();
    return sendJson(response, 200, {
      authenticated: Boolean(session),
      user: session?.user ?? '',
      mode,
      lanIp,
      version,
      pendingApply: isRouter ? settings.pendingApply : false,
    });
  }

  if (route === '/api/login' && request.method === 'POST') {
    let body;
    try { body = JSON.parse(await readBody(request, 8192)); } catch {
      return sendJson(response, 400, { error: 'Некорректный запрос' });
    }
    const login = String(body?.login ?? '').trim();
    const password = String(body?.password ?? '');
    if (!login || !password) return sendJson(response, 400, { error: 'Введите логин и пароль' });
    const check = await verifyCredentials(login, password);
    if (check.unreachable) return sendJson(response, 502, { error: 'Нет связи с роутером Keenetic' });
    if (!check.ok) return sendJson(response, 401, { error: 'Неверный логин или пароль' });

    const sid = randomBytes(16).toString('hex');
    sessions.set(sid, { user: login, expires: Date.now() + SESSION_TTL_MS });
    const settings = await getSettings();
    const lanIp = await detectLanIp();
    return sendJson(response, 200, {
      authenticated: true,
      user: login,
      mode,
      lanIp,
      version,
      pendingApply: isRouter ? settings.pendingApply : false,
    }, {
      'Set-Cookie': `kvn_link_sid=${sid}; Path=/; HttpOnly; SameSite=Lax`,
    });
  }

  if (route === '/api/logout' && request.method === 'POST') {
    const session = getSession(request);
    if (session) sessions.delete(session.sid);
    return sendJson(response, 200, { ok: true }, {
      'Set-Cookie': 'kvn_link_sid=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax',
    });
  }

  const session = getSession(request);
  if (!session) return sendJson(response, 401, { error: 'Требуется авторизация' });

  if (route === '/api/project' && request.method === 'GET') {
    const project = await readJsonFile(dataFile, null);
    const settings = await getSettings();
    return sendJson(response, 200, { project, pendingApply: isRouter ? settings.pendingApply : false });
  }

  if (route === '/api/project' && request.method === 'PUT') {
    let body;
    try { body = JSON.parse(await readBody(request)); } catch {
      return sendJson(response, 400, { error: 'Некорректные данные проекта' });
    }
    if (!body || !Array.isArray(body.connections) || !Array.isArray(body.proxies)) {
      return sendJson(response, 400, { error: 'Неверный формат проекта' });
    }
    await writeJsonFile(dataFile, body);
    const settings = isRouter ? await saveSettings({ pendingApply: true }) : await getSettings();
    return sendJson(response, 200, { ok: true, pendingApply: isRouter ? settings.pendingApply : false });
  }

  if (route === '/api/apply' && request.method === 'POST') {
    if (!isRouter) return sendJson(response, 501, { error: 'Прямое применение доступно только на роутере Keenetic' });
    let body;
    try { body = JSON.parse(await readBody(request)); } catch {
      return sendJson(response, 400, { error: 'Некорректный комплект конфигурации' });
    }
    try {
      await applyRouterBundle(body);
      return sendJson(response, 200, { ok: true, pendingApply: false });
    } catch (error) {
      return sendJson(response, 400, { error: error.stderr?.trim() || error.message });
    }
  }

  if (route === '/api/settings' && request.method === 'GET') {
    const settings = await getSettings();
    return sendJson(response, 200, { ...settings, coreVersion: null, coreRollback: false });
  }

  if (route === '/api/settings' && request.method === 'PUT') {
    let body;
    try { body = JSON.parse(await readBody(request, 8192)); } catch {
      return sendJson(response, 400, { error: 'Некорректные настройки' });
    }
    const autoUpdate = Boolean(body?.autoUpdate);
    const settings = await saveSettings({ autoUpdate });
    scheduleAutoUpdate(autoUpdate);
    return sendJson(response, 200, settings);
  }

  if (route === '/api/updates/check' && request.method === 'GET') {
    try {
      return sendJson(response, 200, await checkGithubUpdates());
    } catch (error) {
      return sendJson(response, 502, { error: `Не удалось проверить обновления: ${error.message}` });
    }
  }

  if (route === '/api/updates/apply' && request.method === 'POST') {
    if (!isRouter) return sendJson(response, 501, { error: 'Автообновление панели работает на роутере Keenetic' });
    let body = {};
    try { body = JSON.parse(await readBody(request, 4096) || '{}'); } catch { /* Тег не обязателен. */ }
    const ref = body?.version ? `v${String(body.version).replace(/^v/i, '')}` : 'main';
    try {
      await execFileAsync(kvnCli, ['self-update', ref, '--no-restart'], { timeout: 120000 });
      sendJson(response, 200, { ok: true });
      setTimeout(() => {
        spawn('/opt/etc/init.d/S98kvn-link-web', ['restart'], { detached: true, stdio: 'ignore' }).unref();
      }, 300);
      return;
    } catch (error) {
      return sendJson(response, 500, { error: error.stderr?.trim() || error.message });
    }
  }

  if (route === '/api/updates/core' && request.method === 'GET') {
    return sendJson(response, 501, { error: 'Проверка ядра доступна только на роутере Keenetic' });
  }

  if (route === '/api/updates/core' && request.method === 'POST') {
    if (!isRouter) return sendJson(response, 501, { error: 'Обновление ядра доступно только на роутере Keenetic' });
    try {
      const { stdout } = await execFileAsync(kvnCli, ['update'], { timeout: 180000 });
      return sendJson(response, 200, { ok: true, output: stdout.trim() });
    } catch (error) {
      return sendJson(response, 500, { error: error.stderr?.trim() || error.message });
    }
  }

  if (route === '/api/updates/core/rollback' && request.method === 'POST') {
    return sendJson(response, 501, { error: 'Откат ядра доступен только на роутере Keenetic' });
  }

  return sendJson(response, 404, { error: 'Не найдено' });
}

const server = createServer(async (request, response) => {
  response.setHeader('X-Content-Type-Options', 'nosniff');
  response.setHeader('Content-Security-Policy', "default-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
  response.setHeader('Cache-Control', 'no-store');

  const route = request.url.split('?')[0];
  if (route.startsWith('/api/')) {
    try {
      await handleApi(request, response, route);
    } catch (error) {
      console.error(error.message);
      sendJson(response, 500, { error: 'Внутренняя ошибка сервера' });
    }
    return;
  }

  if (request.method !== 'GET' && request.method !== 'HEAD') {
    response.writeHead(405, { Allow: 'GET, HEAD' }).end();
    return;
  }

  const asset = assets.get(route);
  if (!asset) {
    response.writeHead(404).end();
    return;
  }

  try {
    const [file, type] = asset;
    const source = await readFile(path.join(__dirname, 'public', file), 'utf8');
    const content = file === 'index.html' ? source.replaceAll('{{VERSION}}', version) : source;
    response.writeHead(200, { 'Content-Type': type }).end(request.method === 'HEAD' ? undefined : content);
  } catch (error) {
    console.error(error.message);
    response.writeHead(500).end();
  }
});

server.listen(port, host, () => {
  console.log(`KVN Link (${isRouter ? 'keenetic' : 'local'}): http://${host}:${server.address().port}`);
});
