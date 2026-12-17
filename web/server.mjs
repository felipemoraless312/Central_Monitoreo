// App web: login del superadmin, lista de cámaras y verificación de sesión para Caddy (forward_auth).
// Sin dependencias externas. Variables: APP_USER, APP_PASS_HASH (scrypt "salt:hash" en hex),
// SESSION_SECRET, BRIDGE_URL, GO2RTC_URL, PORT.
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

const PORT = Number(process.env.PORT || 3000);
const USER = process.env.APP_USER || 'superadmin';
const PASS_HASH = process.env.APP_PASS_HASH || '';
const SECRET = process.env.SESSION_SECRET || '';
const BRIDGE = process.env.BRIDGE_URL || 'http://bridge:8090';
const GO2RTC = process.env.GO2RTC_URL || 'http://go2rtc:1984/go2rtc';
const SESSION_HOURS = 12;
const PUBLIC = path.join(path.dirname(new URL(import.meta.url).pathname), 'public');

if (!PASS_HASH || SECRET.length < 32) {
  console.error('Faltan APP_PASS_HASH o SESSION_SECRET');
  process.exit(1);
}

// ------------------------------------------------------------ sesión
const sign = (data) => crypto.createHmac('sha256', SECRET).update(data).digest('base64url');

// p = acceso correcto anterior ({ at, ip }), para mostrarlo al usuario
function makeCookie(user, prev) {
  const payload = Buffer.from(JSON.stringify({ u: user, exp: Date.now() + SESSION_HOURS * 3600e3, p: prev || null })).toString('base64url');
  return `${payload}.${sign(payload)}`;
}

function readSession(req) {
  const m = /(?:^|;\s*)sid=([^;]+)/.exec(req.headers.cookie || '');
  if (!m) return null;
  const [payload, mac] = m[1].split('.');
  if (!payload || !mac) return null;
  const good = sign(payload);
  if (mac.length !== good.length || !crypto.timingSafeEqual(Buffer.from(mac), Buffer.from(good))) return null;
  try {
    const s = JSON.parse(Buffer.from(payload, 'base64url').toString());
    return s.exp > Date.now() ? s : null;
  } catch { return null; }
}

function checkPassword(pass) {
  const [salt, hash] = PASS_HASH.split(':');
  const got = crypto.scryptSync(pass, Buffer.from(salt, 'hex'), 64);
  return crypto.timingSafeEqual(got, Buffer.from(hash, 'hex'));
}

// Límite de intentos: 5 fallos por IP cada 15 minutos
const fails = new Map();
const clientIp = (req) => (req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket.remoteAddress;
function blocked(ip) {
  const f = fails.get(ip);
  if (!f) return false;
  if (Date.now() - f.first > 15 * 60e3) { fails.delete(ip); return false; }
  return f.n >= 5;
}
function attemptsLeft(ip) {
  const f = fails.get(ip);
  if (!f || Date.now() - f.first > 15 * 60e3) return { left: 5, wait: 0 };
  return { left: Math.max(0, 5 - f.n), wait: Math.ceil((f.first + 15 * 60e3 - Date.now()) / 60e3) };
}
let lastLogin = null; // último acceso correcto (se pierde al reiniciar)
function addFail(ip) {
  const f = fails.get(ip);
  if (!f || Date.now() - f.first > 15 * 60e3) fails.set(ip, { n: 1, first: Date.now() });
  else f.n++;
}

// ------------------------------------------------------------ cámaras
// Catálogo de DVR (devices.json): { "<id de registro>": { "name": "...", "model": "...", "type": "gasolinera|oficina|escuela|bodega" } }.
// Se lee en cada consulta para poder cambiar nombres sin reiniciar.
const CATALOG = path.join(path.dirname(new URL(import.meta.url).pathname), 'devices.json');
async function catalog() {
  try { return JSON.parse(await fs.readFile(CATALOG, 'utf8')); }
  catch (e) { if (e.code !== 'ENOENT') console.error('devices.json:', e.message); return {}; }
}

const registered = new Set();
async function cameras() {
  const r = await fetch(`${BRIDGE}/status`);
  const { devices } = await r.json();
  const cat = await catalog();
  // los DVR del catálogo aparecen aunque aún no se hayan registrado
  for (const id of Object.keys(cat)) {
    if (!devices.some((d) => d.id === id)) devices.push({ id, online: false, channels: 0, serial: '', error: 'aún no se ha registrado' });
  }
  const order = Object.keys(cat);
  const rank = (id) => (order.includes(id) ? order.indexOf(id) : order.length);
  devices.sort((a, b) => rank(a.id) - rank(b.id) || a.id.localeCompare(b.id));
  const out = [];
  for (const d of devices) {
    for (let ch = 1; ch <= d.channels; ch++) {
      for (const kind of ['sub', 'main']) {
        const name = `${d.id}_${ch}_${kind}`;
        if (!registered.has(name)) {
          const src = `${BRIDGE}/stream/${d.id}/${ch}/${kind}`;
          const q = new URLSearchParams({ name, src });
          const res = await fetch(`${GO2RTC}/api/streams?${q}`, { method: 'PUT' });
          if (res.ok) registered.add(name);
        }
      }
    }
    const c = cat[d.id] || {};
    out.push({ id: d.id, name: c.name || d.id, model: c.model || '', type: c.type || '', online: d.online, channels: d.channels, serial: d.serial, error: d.error });
  }
  return out;
}

// ------------------------------------------------------------ http
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png' };

async function sendFile(res, file) {
  try {
    const body = await fs.readFile(path.join(PUBLIC, file));
    res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    res.end(body);
  } catch { res.writeHead(404).end(); }
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let b = '';
    req.on('data', (c) => { b += c; if (b.length > 4096) req.destroy(); });
    req.on('end', () => resolve(b));
    req.on('error', reject);
  });
}

const cookieAttrs = 'Path=/; HttpOnly; Secure; SameSite=Strict';

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const session = readSession(req);
  try {
    if (url.pathname === '/auth/check') return res.writeHead(session ? 204 : 401).end();
    if (url.pathname === '/auth/info') {
      const ip = clientIp(req);
      const body = JSON.stringify({ ip, ...attemptsLeft(ip), sessionHours: SESSION_HOURS });
      return res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }).end(body);
    }

    if (url.pathname === '/login' && req.method === 'POST') {
      const ip = clientIp(req);
      if (blocked(ip)) return res.writeHead(303, { Location: '/login?e=bloqueado' }).end();
      const f = new URLSearchParams(await readBody(req));
      if (f.get('user') === USER && checkPassword(f.get('pass') || '')) {
        fails.delete(ip);
        console.log(`login OK ${USER} desde ${ip}`);
        const prev = lastLogin;
        lastLogin = { at: Date.now(), ip };
        return res.writeHead(303, { Location: '/', 'Set-Cookie': `sid=${makeCookie(USER, prev)}; Max-Age=${SESSION_HOURS * 3600}; ${cookieAttrs}` }).end();
      }
      addFail(ip);
      console.log(`login FALLIDO desde ${ip}`);
      return res.writeHead(303, { Location: '/login?e=1' }).end();
    }
    if (url.pathname === '/login') return sendFile(res, 'login.html');
    if (url.pathname === '/logout' && req.method === 'POST') {
      return res.writeHead(303, { Location: '/login', 'Set-Cookie': `sid=; Max-Age=0; ${cookieAttrs}` }).end();
    }
    if (url.pathname === '/app.css') return sendFile(res, 'app.css');
    if (/^\/img\/[a-z0-9-]+\.png$/.test(url.pathname)) return sendFile(res, url.pathname.slice(1));

    if (!session) {
      if (url.pathname.startsWith('/api/')) return res.writeHead(401).end();
      return res.writeHead(303, { Location: '/login' }).end();
    }

    if (url.pathname === '/') return sendFile(res, 'index.html');
    if (url.pathname === '/app.js') return sendFile(res, 'app.js');
    if (url.pathname === '/api/cameras') {
      const body = JSON.stringify({ user: session.u, prev: session.p || null, devices: await cameras() });
      return res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }).end(body);
    }
    res.writeHead(404).end();
  } catch (e) {
    console.error(e);
    if (!res.headersSent) res.writeHead(500).end();
  }
});

server.listen(PORT, () => console.log(`app en :${PORT}`));
