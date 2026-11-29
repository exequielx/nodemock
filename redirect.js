'use strict';
// nodemock preload: se carga con NODE_OPTIONS="--require .../redirect.js" en cada proceso Node.
// Reescribe las requests salientes (fetch/undici y http/https) cuyo destino coincide con una URL
// configurada, mandándolas al entorno de Mockoon correspondiente (http://127.0.0.1:<puerto>).
// Si ese entorno de Mockoon no está corriendo, la request sale directo a su destino real.

const KEY = Symbol.for('nodemock.loaded');
if (!globalThis[KEY] && process.env.NODEMOCK_MAP) {
  globalThis[KEY] = true;
  try { start(); } catch (e) { /* nunca romper la app del usuario */ }
}

function start() {
  const net = require('node:net');
  const { urlToHttpOptions } = require('node:url');

  /** @type {{origin:string, path:string, port:number, name:string}[]} */
  const MAP = JSON.parse(process.env.NODEMOCK_MAP);
  if (!MAP.length) return;
  // más específicas primero (path más largo)
  MAP.sort((a, b) => b.path.length - a.path.length);

  // ---------- ¿está Mockoon escuchando en cada puerto? ----------
  // Se chequea en segundo plano para poder decidir de forma síncrona (http.request es síncrono).
  // estado inicial: lo chequea el lanzador antes de arrancar el comando
  const alive = new Map(MAP.map(m => [m.port, !!m.up]));
  const probe = (port) => {
    const s = net.connect({ host: '127.0.0.1', port });
    s.unref();
    s.setTimeout(500);
    s.once('connect', () => { alive.set(port, true); s.destroy(); });
    s.once('error', () => alive.set(port, false));
    s.once('timeout', () => { alive.set(port, false); s.destroy(); });
  };
  const probeAll = () => { for (const port of alive.keys()) probe(port); };
  probeAll();
  setInterval(probeAll, 1000).unref();

  function match(u) {
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    for (const m of MAP) {
      if (u.origin !== m.origin) continue;
      const p = u.pathname;
      if (m.path === '/' || p === m.path || p.startsWith(m.path + '/')) return alive.get(m.port) ? m : null;
    }
    return null;
  }
  const target = (m, u) => `http://127.0.0.1:${m.port}${u.pathname}${u.search}`;

  // ---------- fetch / undici ----------
  if (typeof globalThis.fetch === 'function') {
    const origFetch = globalThis.fetch;
    const OrigRequest = globalThis.Request;
    const wrapped = function fetch(input, init) {
      try {
        const isReq = OrigRequest && input instanceof OrigRequest;
        const raw = isReq ? input.url : input instanceof URL ? input.href : typeof input === 'string' ? input : null;
        if (raw) {
          const u = new URL(raw);
          const m = match(u);
          if (m) {
            const to = target(m, u);
            if (!isReq) return origFetch.call(this, to, init);
            const hasBody = input.body != null && !['GET', 'HEAD'].includes(input.method);
            const req = new OrigRequest(to, {
              method: input.method, headers: input.headers, body: hasBody ? input.body : undefined,
              redirect: input.redirect, signal: input.signal, credentials: input.credentials,
              cache: input.cache, integrity: input.integrity, keepalive: input.keepalive,
              ...(hasBody ? { duplex: 'half' } : {}),
            });
            return origFetch.call(this, req, init);
          }
        }
      } catch (e) { /* ante cualquier duda, request original */ }
      return origFetch.apply(this, arguments);
    };
    try { Object.defineProperty(wrapped, 'name', { value: 'fetch' }); } catch (e) {}
    globalThis.fetch = wrapped;
  }

  // ---------- http / https (axios, got, node-fetch, superagent...) ----------
  const http = require('node:http');
  const https = require('node:https');
  const httpOrig = { request: http.request, get: http.get };

  function redirectArgs(args, defaultProto) {
    let url = null, opts = {}, cb;
    if (typeof args[0] === 'string' || args[0] instanceof URL) {
      url = new URL(args[0]);
      if (typeof args[1] === 'function') cb = args[1];
      else { opts = args[1] || {}; cb = args[2]; }
    } else {
      opts = args[0] || {}; cb = args[1];
    }
    const base = url ? urlToHttpOptions(url) : {};
    const o = { ...base, ...opts };
    const protocol = o.protocol || defaultProto;
    let hostname = o.hostname, port = o.port;
    if (!hostname && o.host) {
      const mm = String(o.host).match(/^(\[[^\]]+\]|[^:]+)(?::(\d+))?$/);
      if (mm) { hostname = mm[1]; port = port || mm[2]; }
    }
    hostname = hostname || 'localhost';
    const path = o.path || '/';
    const full = new URL(`${protocol}//${hostname}${port ? ':' + port : ''}${path}`);
    const m = match(full);
    if (!m) return null;
    const out = { ...o, protocol: 'http:', hostname: '127.0.0.1', port: m.port, path: full.pathname + full.search };
    delete out.host; delete out.agent; delete out.servername; delete out.createConnection; delete out.href;
    delete out.origin; delete out.pathname; delete out.search; delete out.hash;
    return [out, cb].filter(x => x !== undefined);
  }

  for (const [mod, proto] of [[http, 'http:'], [https, 'https:']]) {
    for (const fn of ['request', 'get']) {
      const orig = mod[fn];
      mod[fn] = function () {
        let r = null;
        try { r = redirectArgs(arguments, proto); } catch (e) { r = null; }
        if (r) return httpOrig[fn].apply(http, r);
        return orig.apply(this, arguments);
      };
    }
  }
  try { require('node:module').syncBuiltinESMExports(); } catch (e) {}
}
