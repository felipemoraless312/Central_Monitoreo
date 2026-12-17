{
const $ = (id) => document.getElementById(id);
const grid = $('grid');

// Tipos de sitio (campo "type" de devices.json), en el orden en que se listan
const KINDS = {
  gasolinera: { label: 'Gasolineras', one: 'Gasolinera', icon: 'M4 21V5a2 2 0 0 1 2-2h6a2 2 0 0 1 2 2v16M2.5 21h13M6.5 8h5M14 10h2a2 2 0 0 1 2 2v4a1.5 1.5 0 0 0 3 0V8l-3-3' },
  oficina: { label: 'Oficinas', one: 'Oficina', icon: 'M4 21V4h10v17M14 9h6v12M2 21h20M7 8h1M10.5 8h1M7 12h1M10.5 12h1M7 16h1M10.5 16h1M16.5 13h1M16.5 17h1' },
  escuela: { label: 'Escuelas', one: 'Escuela', icon: 'M2 9l10-5 10 5-10 5zM6 11v5c0 1.5 2.7 3 6 3s6-1.5 6-3v-5M22 9v6' },
  bodega: { label: 'Bodegas', one: 'Bodega', icon: 'M3 21V9l9-5 9 5v12M7 21v-8h10v8M7 17h10' },
  otro: { label: 'Sin clasificar', one: 'Sitio', icon: 'M12 21s-7-6-7-11a7 7 0 0 1 14 0c0 5-7 11-7 11zM12 12.5a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5z' },
};
const kindOf = (d) => (KINDS[d.type] ? d.type : 'otro');
const icon = (k) => {
  const s = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  s.setAttribute('viewBox', '0 0 24 24');
  s.setAttribute('aria-hidden', 'true');
  const p = document.createElementNS(s.namespaceURI, 'path');
  p.setAttribute('d', KINDS[k].icon);
  s.append(p);
  return s;
};
const el = (tag, cls, text) => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
};

let devices = [];
let current = localStorage.getItem('site') || '';
let layout = Number(localStorage.getItem('layout') || 16);
let page = 0;
let focused = null; // canal en vista ampliada

const wsUrl = (name) => {
  const u = new URL(`/go2rtc/api/ws?src=${encodeURIComponent(name)}`, location.href);
  u.protocol = u.protocol === 'https:' ? 'wss:' : 'ws:';
  return u.href;
};

// ------------------------------------------------------------ lista de sitios
function renderSites() {
  const q = $('q').value.trim().toLowerCase();
  const nav = $('sites');
  nav.replaceChildren();
  for (const k of Object.keys(KINDS)) {
    const all = devices.filter((d) => kindOf(d) === k);
    const list = all.filter((d) => !q || d.name.toLowerCase().includes(q));
    if (!list.length) continue;
    const g = el('section', 'group');
    const h = el('h2');
    h.append(icon(k), KINDS[k].label, el('small', '', `${all.filter((d) => d.online).length}/${all.length}`));
    g.append(h);
    for (const d of list) {
      const b = el('button', 'site' + (d.id === current ? ' on' : ''));
      b.type = 'button';
      b.title = d.online ? 'En línea' : 'Sin conexión';
      b.append(el('span', 'dot' + (d.online ? ' ok' : '')), el('b', '', d.name), el('small', '', d.online ? `${d.channels} cám.` : 'Sin conexión'));
      b.onclick = () => select(d.id);
      g.append(b);
    }
    nav.append(g);
  }
  if (!nav.children.length) nav.append(el('p', 'empty-list', q ? 'Ningún sitio coincide con la búsqueda.' : 'Aún no hay sitios registrados.'));

  const on = devices.filter((d) => d.online);
  $('t-sites').textContent = `${on.length} de ${devices.length}`;
  $('t-cams').textContent = on.reduce((n, d) => n + d.channels, 0);
}

function select(id) {
  current = id;
  localStorage.setItem('site', id);
  focused = null;
  page = 0;
  renderSites();
  render();
}

// ------------------------------------------------------------ mosaico
function tile(dev, ch, kind) {
  const t = el('div', 'tile');
  t.tabIndex = 0;
  t.setAttribute('role', 'button');
  t.setAttribute('aria-label', `Cámara ${ch}`);
  const v = document.createElement('video-stream');
  v.mode = 'mse';
  v.background = false;
  v.src = wsUrl(`${dev.id}_${ch}_${kind}`);
  // estado de la señal: desaparece cuando el video empieza a reproducirse
  const sig = el('span', 'signal', 'Conectando…');
  const late = setTimeout(() => { if (!t.classList.contains('live')) sig.textContent = 'Sin señal'; }, 15000);
  t.addEventListener('playing', () => { clearTimeout(late); t.classList.add('live'); }, true);
  t.addEventListener('emptied', () => { t.classList.remove('live'); sig.textContent = 'Reconectando…'; }, true);
  const lbl = el('span', 'label');
  lbl.append(el('span', '', `Cámara ${String(ch).padStart(2, '0')}`));
  if (kind === 'main') lbl.append(el('em', '', 'HD'));
  t.append(v, sig, lbl);
  const toggle = () => { focused = focused ? null : ch; render(); };
  t.onclick = toggle;
  t.onkeydown = (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggle(); } };
  return t;
}

function notice(title, text) {
  const n = el('div', 'notice');
  const s = icon('otro');
  s.querySelector('path').setAttribute('d', 'M2 8a2 2 0 0 1 2-2h11a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2zM17 10.5l5-3v9l-5-3M3 3l18 18');
  n.append(s, el('strong', '', title), el('span', '', text));
  return n;
}

function render() {
  grid.replaceChildren();
  grid.classList.toggle('single', !!focused);
  const dev = devices.find((d) => d.id === current);
  const pager = $('pager');
  pager.hidden = true;
  $('focus-tools').hidden = !(focused && dev && dev.online);
  $('full').hidden = !(dev && dev.online);
  document.querySelector('.seg').hidden = !!focused;
  document.querySelectorAll('.seg button').forEach((b) => b.classList.toggle('on', Number(b.dataset.n) === layout));

  if (!dev) {
    $('v-type').replaceChildren();
    $('v-name').textContent = devices.length ? 'Seleccione un sitio' : 'Sin sitios';
    $('v-meta').textContent = '';
    $('state').textContent = '';
    $('state').className = 'status';
    grid.append(notice(devices.length ? 'Ningún sitio seleccionado' : 'Aún no hay sitios', devices.length ? 'Elija un sitio de la lista para ver sus cámaras.' : 'Los DVR aparecerán aquí cuando se registren en el servidor.'));
    return;
  }

  const k = kindOf(dev);
  $('v-type').replaceChildren(icon(k), KINDS[k].one);
  $('v-name').textContent = dev.name;
  $('v-meta').textContent = [dev.model, dev.channels ? `${dev.channels} canales` : '', dev.serial ? `Serie ${dev.serial}` : ''].filter(Boolean).join(' · ');
  $('state').textContent = dev.online ? 'En línea' : 'Sin conexión';
  $('state').className = 'status ' + (dev.online ? 'ok' : 'off');
  document.title = `${dev.name} · Sistema de Videovigilancia`;

  if (!dev.online) {
    grid.append(notice('Sitio sin conexión', dev.error ? `El DVR no está disponible (${dev.error}).` : 'El DVR no está disponible en este momento.'));
    return;
  }
  if (focused) {
    grid.style.setProperty('--cols', 1);
    grid.append(tile(dev, focused, 'main'));
    return;
  }
  grid.style.setProperty('--cols', Math.sqrt(layout));
  const pages = Math.ceil(dev.channels / layout);
  page = Math.min(page, pages - 1);
  for (let i = 0; i < layout; i++) {
    const ch = page * layout + i + 1;
    if (ch > dev.channels) break;
    grid.append(tile(dev, ch, 'sub'));
  }
  if (pages > 1) {
    pager.hidden = false;
    $('pg').textContent = `${page + 1} / ${pages}`;
  }
}

function turn(step) {
  const dev = devices.find((d) => d.id === current);
  if (!dev || focused || !dev.online) return;
  const pages = Math.ceil(dev.channels / layout);
  page = (page + step + pages) % pages;
  render();
}

// ------------------------------------------------------------ datos
async function fetchDevices() {
  const r = await fetch('/api/cameras');
  if (r.status === 401) { location.href = '/login'; return null; }
  if (!r.ok) return null;
  const data = await r.json();
  $('who').textContent = data.user;
  const p = data.prev;
  $('prev').textContent = p
    ? `Acceso anterior: ${new Date(p.at).toLocaleString('es-MX', { dateStyle: 'short', timeStyle: 'short' })} desde ${p.ip}`
    : 'Sin accesos anteriores registrados';
  return data.devices;
}

async function load() {
  await customElements.whenDefined('video-stream');
  devices = (await fetchDevices()) || [];
  if (!devices.some((d) => d.id === current)) current = (devices.find((d) => d.online) || devices[0] || {}).id || '';
  renderSites();
  render();
}

document.querySelectorAll('.seg button').forEach((b) => (b.onclick = () => {
  layout = Number(b.dataset.n); localStorage.setItem('layout', layout); focused = null; page = 0; render();
}));
// vista ampliada: volver, capturar imagen
$('back').onclick = () => { focused = null; render(); };
$('snap').onclick = () => {
  const dev = devices.find((d) => d.id === current);
  const v = grid.querySelector('video');
  if (!dev || !v || !v.videoWidth) { flash($('snap'), 'Sin imagen'); return; }
  const c = document.createElement('canvas');
  c.width = v.videoWidth;
  c.height = v.videoHeight;
  c.getContext('2d').drawImage(v, 0, 0);
  const d = new Date();
  const stamp = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}-${String(d.getHours()).padStart(2, '0')}${String(d.getMinutes()).padStart(2, '0')}${String(d.getSeconds()).padStart(2, '0')}`;
  c.toBlob((b) => {
    if (!b) { flash($('snap'), 'Sin imagen'); return; }
    const a = document.createElement('a');
    a.href = URL.createObjectURL(b);
    a.download = `${dev.name.replace(/[^\p{L}\p{N}]+/gu, '-')}_cam${String(focused).padStart(2, '0')}_${stamp}.png`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
    flash($('snap'), 'Imagen guardada');
  }, 'image/png');
};
function flash(btn, text) {
  const old = btn.dataset.text || btn.textContent;
  btn.dataset.text = old;
  btn.textContent = text;
  clearTimeout(btn._t);
  btn._t = setTimeout(() => { btn.textContent = old; }, 1800);
}
// pantalla completa del muro de video
const wall = document.querySelector('.wall');
$('full').onclick = () => (document.fullscreenElement ? document.exitFullscreen() : wall.requestFullscreen?.());
document.addEventListener('fullscreenchange', () => {
  const on = !!document.fullscreenElement;
  $('full').querySelector('span').textContent = on ? 'Salir de pantalla completa' : 'Pantalla completa';
});
$('prev-pg').onclick = () => turn(-1);
$('next-pg').onclick = () => turn(1);
$('q').oninput = renderSites;
document.addEventListener('keydown', (e) => {
  if (e.target.matches('input')) return;
  if (e.key === 'Escape' && focused) { focused = null; render(); }
  if (e.key === 'ArrowRight') turn(1);
  if (e.key === 'ArrowLeft') turn(-1);
});

const clock = () => { $('clock').textContent = new Date().toLocaleTimeString('es-MX', { hour: '2-digit', minute: '2-digit' }); };
clock();
setInterval(clock, 10000);

load();
// refresca el estado de los DVR sin recargar los videos
setInterval(async () => {
  const next = await fetchDevices();
  if (!next) return;
  const sig = (l) => JSON.stringify(l.map((d) => [d.id, d.name, d.type, d.online, d.channels]));
  const changed = sig(next) !== sig(devices);
  const curChanged = JSON.stringify(next.find((d) => d.id === current)) !== JSON.stringify(devices.find((d) => d.id === current));
  devices = next;
  if (changed) renderSites();
  if (curChanged) render();
}, 15000);
}
