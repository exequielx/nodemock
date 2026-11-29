#!/usr/bin/env node
'use strict';
// nodemock: por cada URL indicada arma (o reutiliza) un entorno de Mockoon con proxy hacia esa URL,
// abre Mockoon de escritorio con esos entornos ya corriendo (perfil propio del proyecto) y lanza tu
// comando con el preload que redirige el tráfico de esas URLs a Mockoon. Sin dependencias.

const fs = require('node:fs');
const os = require('node:os');
const net = require('node:net');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn, execFileSync } = require('node:child_process');

const VERSION = require('../package.json').version;
const PRELOAD = path.resolve(__dirname, '..', 'redirect.js');
const MOCKOON_MIGRATION = 33; // Mockoon 9.x
const isWin = process.platform === 'win32', isMac = process.platform === 'darwin';

// ---------------- colores ----------------
const tty = process.stdout.isTTY;
const c = (code) => (s) => (tty ? `\x1b[${code}m${s}\x1b[0m` : String(s));
const dim = c('2'), bold = c('1'), red = c('31'), green = c('32'), yellow = c('33'), cyan = c('36'), magenta = c('35');

// ---------------- args ----------------
const argv = process.argv.slice(2);
const mocks = [];
let dir = null, portBase = 3101, open = true, sides = ['ssr', 'client'];
if (process.env.NODEMOCK_URLS) mocks.push(...process.env.NODEMOCK_URLS.split(',').map(s => s.trim()).filter(Boolean));
while (argv.length && argv[0].startsWith('-')) {
  const a = argv.shift();
  if (a === '--mock' || a === '-m') mocks.push(...String(argv.shift() || '').split(',').map(s => s.trim()).filter(Boolean));
  else if (a === '--dir') dir = argv.shift();
  else if (a === '--port-base') portBase = Number(argv.shift());
  else if (a === '--no-open') open = false;
  else if (a === '--ssr-only') sides = ['ssr'];
  else if (a === '--client-only') sides = ['client'];
  else if (a === '--help' || a === '-h') { help(); process.exit(0); }
  else if (a === '--version') { console.log(VERSION); process.exit(0); }
  else if (a === '--') break;
  else { console.error(red(`Opción desconocida: ${a}`)); help(); process.exit(1); }
}
function help() {
  console.log(`nodemock ${VERSION}
Uso:
  nodemock --mock <url> [--mock <url> ...] <comando...>
  ej: nodemock --mock https://api.ejemplo.com --mock https://auth.otro.com/v1 npm run dev

Cada URL se convierte en un entorno de Mockoon con proxy hacia esa URL, que recibe tanto las requests
de Node (SSR, API routes) como las del navegador. Abre Mockoon con esos entornos corriendo y lanza tu
comando con el tráfico redirigido: lo que mockees responde Mockoon, el resto sigue al destino real.

Opciones:
  -m, --mock <url>     URL a interceptar (repetible o separadas por coma). También NODEMOCK_URLS.
  --dir <carpeta>      dónde guardar los .json (default ~/.nodemock/<carpeta-del-proyecto>)
  --port-base <n>      primer puerto para entornos nuevos (default 3101)
  --ssr-only           solo tráfico de Node
  --client-only        solo tráfico del navegador
  --no-open            no abrir Mockoon de escritorio (ej. si usás @mockoon/cli)
  -h, --help`);
}
if (!mocks.length) { console.error(red('Falta al menos un --mock <url>.\n')); help(); process.exit(1); }

// ---------------- entornos ----------------
const project = path.basename(process.cwd());
dir = path.resolve(dir || path.join(os.homedir(), '.nodemock', project));
fs.mkdirSync(dir, { recursive: true });

const slug = (u) => (u.host + (u.pathname === '/' ? '' : u.pathname)).replace(/[^a-zA-Z0-9.-]+/g, '_').replace(/_+$/, '');
const readJson = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; } };

const usedPorts = new Set();
for (const f of fs.readdirSync(dir)) {
  if (!f.endsWith('.json')) continue;
  const j = readJson(path.join(dir, f));
  if (j && j.port) usedPorts.add(Number(j.port));
}

// Un entorno por URL: lo usan tanto Node como el navegador.
// CORS con origen exacto + credenciales (cookies) para el navegador, en respuestas mockeadas, preflight
// (headers) y respuestas del proxy (proxyResHeaders, pisan los CORS de la API real). A Node no le afecta.
const CORS = [
  { key: 'Access-Control-Allow-Origin', value: "{{header 'Origin' '*'}}" },
  { key: 'Access-Control-Allow-Credentials', value: 'true' },
  { key: 'Access-Control-Allow-Methods', value: 'GET,POST,PUT,PATCH,DELETE,HEAD,OPTIONS' },
  { key: 'Access-Control-Allow-Headers', value: "{{header 'Access-Control-Request-Headers' 'Content-Type, Authorization'}}" },
  { key: 'Vary', value: 'Origin' },
];
const hasCors = (list) => (list || []).some(h => /^access-control-allow-origin$/i.test(h.key));

const envs = [];
for (const raw of mocks) {
  let u;
  try { u = new URL(raw); } catch { console.error(red(`URL inválida: ${raw}`)); process.exit(1); }
  if (!/^https?:$/.test(u.protocol)) { console.error(red(`Solo http/https: ${raw}`)); process.exit(1); }
  const p = u.pathname.replace(/\/+$/, '') || '/';
  const label = `${u.host}${p === '/' ? '' : p}`;
  const file = path.join(dir, `${slug(u)}.json`);
  let env = readJson(file), created = false;
  if (!env) {
    let port = portBase;
    while (usedPorts.has(port)) port++;
    usedPorts.add(port);
    env = {
      uuid: crypto.randomUUID(), lastMigration: MOCKOON_MIGRATION,
      name: label,
      endpointPrefix: '', latency: 0, port, hostname: '',
      folders: [], routes: [], rootChildren: [],
      proxyMode: true, proxyHost: u.origin, proxyRemovePrefix: false,
      tlsOptions: { enabled: false, type: 'CERT', pfxPath: '', certPath: '', keyPath: '', caPath: '', passphrase: '' },
      cors: true, headers: CORS, proxyReqHeaders: [], proxyResHeaders: CORS, data: [], callbacks: [],
    };
    fs.writeFileSync(file, JSON.stringify(env, null, 2));
    created = true;
  } else {
    // migrar entornos de versiones anteriores: nombre sin prefijo y CORS para el navegador
    let dirty = false;
    if (env.name === `${project} · ${label}` || env.name === `SSR · ${label}`) { env.name = label; dirty = true; }
    if (sides.includes('client') && !hasCors(env.headers)) { env.headers = [...(env.headers || []), ...CORS]; dirty = true; }
    if (sides.includes('client') && !hasCors(env.proxyResHeaders)) { env.proxyResHeaders = [...(env.proxyResHeaders || []), ...CORS]; dirty = true; }
    if (dirty) fs.writeFileSync(file, JSON.stringify(env, null, 2));
  }
  envs.push({ origin: u.origin, path: p, port: Number(env.port), name: env.name, uuid: env.uuid, file, created, proxy: env.proxyMode ? env.proxyHost : null });
}

// ---------------- Mockoon de escritorio ----------------
// Se abre una instancia de Mockoon con un perfil propio del proyecto (--user-data-dir), que tiene solo
// estos entornos y "startEnvironmentsOnLoad": arrancan solos y no se toca tu Mockoon habitual.
const profileDir = path.join(dir, '.mockoon-profile');
const profileSettings = path.join(profileDir, 'storage', 'settings.json');
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

function mockoonExe() {
  if (process.env.NODEMOCK_MOCKOON_EXE) return process.env.NODEMOCK_MOCKOON_EXE;
  if (isWin) {
    return [
      path.join(process.env.LOCALAPPDATA || '', 'Programs', 'mockoon', 'Mockoon.exe'),
      path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Mockoon', 'Mockoon.exe'),
    ].find(x => fs.existsSync(x)) || null;
  }
  if (isMac) {
    return ['/Applications/Mockoon.app/Contents/MacOS/Mockoon',
      path.join(os.homedir(), 'Applications/Mockoon.app/Contents/MacOS/Mockoon')].find(x => fs.existsSync(x)) || null;
  }
  return 'mockoon';
}

// pids del proceso principal de Mockoon que usa este perfil
function profilePids() {
  const norm = (x) => x.toLowerCase().replace(/\\/g, '/');
  const needle = norm(profileDir);
  let rows = [];
  try {
    if (isWin) {
      const ps = "Get-CimInstance Win32_Process -Filter \"Name='Mockoon.exe'\" | ForEach-Object { [string]$_.ProcessId + '|' + $_.CommandLine }";
      rows = execFileSync('powershell', ['-NoProfile', '-Command', ps], { encoding: 'utf8' }).split(/\r?\n/);
    } else {
      rows = execFileSync('ps', ['-axo', 'pid=,command='], { encoding: 'utf8' }).split('\n').map(l => l.trim().replace(/^(\d+)\s+/, '$1|'));
    }
  } catch { return []; }
  return rows
    .map(r => [r.slice(0, r.indexOf('|')), r.slice(r.indexOf('|') + 1)])
    .filter(([pid, cmd]) => /^\d+$/.test(pid) && /mockoon/i.test(cmd) && norm(cmd).includes(needle) && !cmd.includes('--type='))
    .map(([pid]) => Number(pid));
}

function killPids(pids) {
  for (const pid of pids) {
    try {
      if (isWin) execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' });
      else process.kill(pid, 'SIGKILL');
    } catch {}
  }
}

async function startMockoon() {
  const exe = mockoonExe();
  if (!exe) return red('No encontré Mockoon de escritorio. Instalalo o definí NODEMOCK_MOCKOON_EXE con la ruta al ejecutable.');
  const settings = readJson(profileSettings) || {};
  const prev = settings.environments || [];
  const list = envs.map(e => prev.find(x => x.uuid === e.uuid) || { uuid: e.uuid, path: e.file, cloud: false, lastServerHash: null });
  const changed = list.length !== prev.length || list.some((x, i) => x.uuid !== prev[i].uuid);
  const pids = profilePids();
  if (pids.length && !changed) return null; // ya está abierto con todo
  if (pids.length) { killPids(pids); await sleep(800); } // reabrir para que tome los entornos nuevos

  Object.assign(settings, {
    environments: list,
    startEnvironmentsOnLoad: true,
    welcomeShown: true,
    lastChangelog: settings.lastChangelog || '9.10.0',
    fileWatcherEnabled: settings.fileWatcherEnabled || 'auto',
    activeEnvironmentUuid: list.some(x => x.uuid === settings.activeEnvironmentUuid) ? settings.activeEnvironmentUuid : envs[0].uuid,
  });
  fs.mkdirSync(path.dirname(profileSettings), { recursive: true });
  fs.writeFileSync(profileSettings, JSON.stringify(settings, null, 2));

  try {
    const child = spawn(exe, [`--user-data-dir=${profileDir}`], { detached: true, stdio: 'ignore' });
    child.on('error', () => {});
    child.unref();
  } catch (err) { return red(`No pude abrir Mockoon: ${err.message}`); }
  return null;
}

// ---------------- estado de cada entorno ----------------
const state = new Map();
function probe(e, silent) {
  return new Promise((resolve) => {
    const s = net.connect({ host: '127.0.0.1', port: e.port });
    s.setTimeout(500);
    const set = (up) => {
      s.destroy();
      resolve(up);
      if (silent || state.get(e.port) === up) return;
      const first = !state.has(e.port);
      state.set(e.port, up);
      if (first && !up) return;
      console.log(up ? green(`[nodemock] ${e.name} :${e.port} activo → interceptando`)
        : yellow(`[nodemock] ${e.name} :${e.port} detenido → tráfico directo`));
    };
    s.once('connect', () => set(true));
    s.once('error', () => set(false));
    s.once('timeout', () => set(false));
  });
}

// ---------------- arranque ----------------
(async () => {
  console.log(`${bold(magenta('nodemock'))} ${dim('v' + VERSION)}  ${dim('entornos en ' + dir)}`);
  for (const e of envs) {
    console.log(`  ${cyan((e.origin + (e.path === '/' ? '' : e.path)).padEnd(40))} → ${bold(':' + e.port)}  `
      + `${dim(e.created ? '(nuevo)' : '(existente)')}${e.proxy ? '' : yellow('  proxy desactivado en el entorno: lo no mockeado da 404')}`);
  }
  if (sides.length === 1) console.log(dim(`  (solo tráfico ${sides[0] === 'ssr' ? 'de Node' : 'del navegador'})`));

  if (open) {
    const note = await startMockoon();
    if (note) console.log('\n' + note);
    else {
      // esperar a que Mockoon levante los entornos (hasta 20s) para capturar desde la primera request
      console.log(dim('\nAbriendo Mockoon y arrancando entornos...'));
      const t0 = Date.now();
      while (Date.now() - t0 < 20000) {
        const ups = await Promise.all(envs.map(e => probe(e, true)));
        if (ups.every(Boolean)) break;
        await sleep(500);
      }
    }
  }

  await Promise.all(envs.map(e => probe(e)));
  const down = envs.filter(e => !state.get(e.port));
  if (down.length) {
    console.log(yellow(`Sin Mockoon en: ${down.map(e => ':' + e.port).join(', ')} (puerto ocupado por otro proceso o entorno detenido). Ese tráfico va directo.`));
  }
  console.log(dim('En Mockoon: pestaña Logs de cada entorno → "Mock" para mockear una request.\n'));
  setInterval(() => envs.forEach(e => probe(e)), 1000).unref();
  run();
})();

// ---------------- lanzar el comando ----------------
function run() {
  const preloadPath = PRELOAD.replace(/\\/g, '/'); // NODE_OPTIONS trata "\" como escape
  const nodeOpts = [process.env.NODE_OPTIONS, `--require "${preloadPath}"`].filter(Boolean).join(' ');
  const env = {
    ...process.env, NODE_OPTIONS: nodeOpts,
    NODEMOCK_MAP: JSON.stringify(Object.fromEntries(['ssr', 'client'].map(side => [side, !sides.includes(side) ? []
      : envs.map(({ origin, path: p, port, name }) => ({ origin, path: p, port, name, up: !!state.get(port) }))]))),
  };

  let child;
  if (argv.length) {
    child = spawn(argv.map(quoteArg).join(' '), { stdio: 'inherit', env, shell: true });
  } else {
    const shell = process.env.NODEMOCK_SHELL || (isWin ? (process.env.ComSpec || 'cmd.exe') : (process.env.SHELL || '/bin/sh'));
    console.log(dim(`Shell interceptada (${path.basename(shell)}). "exit" para salir.\n`));
    child = spawn(shell, [], { stdio: 'inherit', env });
  }
  child.on('exit', (code) => process.exit(code ?? 0));
  child.on('error', (e) => { console.error(red(`[nodemock] no pude ejecutar el comando: ${e.message}`)); process.exit(1); });
  process.on('SIGINT', () => {}); // Ctrl+C lo recibe el hijo; salimos cuando él termina
}

function quoteArg(a) {
  if (/^[\w@%+=:,./\\-]+$/.test(a)) return a;
  return isWin ? `"${a.replace(/"/g, '""')}"` : `'${a.replace(/'/g, `'\\''`)}'`;
}
