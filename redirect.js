'use strict';
// nodemock preload: se carga con NODE_OPTIONS="--require .../redirect.js" en cada proceso Node.
//
// SSR:     reescribe las requests salientes de Node (fetch/undici y http/https) cuyo destino coincide con
//          una URL configurada, mandándolas al entorno "SSR" de Mockoon (http://127.0.0.1:<puerto>).
// Cliente: en las páginas HTML que sirve tu dev server inyecta un <script> que hace lo mismo en el
//          navegador (fetch y XMLHttpRequest) hacia el entorno "Cliente" de Mockoon.
//
// Si el entorno de Mockoon no está corriendo, la request sale directo a su destino real.

const KEY = Symbol.for('nodemock.loaded');
if (!globalThis[KEY] && process.env.NODEMOCK_MAP) {
  globalThis[KEY] = true;
  try { start(); } catch (e) { /* nunca romper la app del usuario */ }
}

function start() {
  const net = require('node:net');
  const http = require('node:http');
  const https = require('node:https');
  const { urlToHttpOptions } = require('node:url');

  /** @type {{ssr: Entry[], client: Entry[]}}  Entry = {origin, path, port, name, up} */
  const MAP = JSON.parse(process.env.NODEMOCK_MAP);
  const SSR = (MAP.ssr || []).sort((a, b) => b.path.length - a.path.length);
  const CLIENT = (MAP.client || []).sort((a, b) => b.path.length - a.path.length);
  if (!SSR.length && !CLIENT.length) return;

  // ---------- ¿está Mockoon escuchando en cada puerto? ----------
  // Se chequea en segundo plano para poder decidir de forma síncrona (http.request es síncrono).
  // Estado inicial: lo chequea el lanzador antes de arrancar el comando.
  const alive = new Map([...SSR, ...CLIENT].map(m => [m.port, !!m.up]));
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

  if (SSR.length) setupSsr();
  if (CLIENT.length) setupClient();

  // =====================================================================
  // SSR
  // =====================================================================
  function setupSsr() {
    function match(u) {
      if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
      for (const m of SSR) {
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

  // =====================================================================
  // Cliente: inyectar <script> en el HTML que sirve el dev server
  // =====================================================================
  function setupClient() {
    const DONE = Symbol('nodemock.inject');
    const TAG = Buffer.from('<head');

    const script = () => {
      const map = CLIENT.map(m => ({ origin: m.origin, path: m.path, port: m.port, up: !!alive.get(m.port) }));
      return `<script data-nodemock>(${clientCode.toString()})(${JSON.stringify(map).replace(/</g, '\\u003c')});</script>`;
    };

    // insertar el script justo después de <head ...> (trabaja en bytes: no rompe UTF-8 partido entre chunks)
    function inject(buf) {
      const i = buf.indexOf(TAG);
      if (i < 0) return null;
      const j = buf.indexOf(0x3e /* > */, i);
      if (j < 0) return null;
      return Buffer.concat([buf.subarray(0, j + 1), Buffer.from(script()), buf.subarray(j + 1)]);
    }
    const toBuf = (chunk, enc) => Buffer.isBuffer(chunk) ? chunk
      : chunk instanceof Uint8Array ? Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength)
      : Buffer.from(String(chunk), typeof enc === 'string' ? enc : 'utf8');

    function prepare(req, res) {
      if (res[DONE] !== undefined) return; // ya preparado (servidores anidados)
      res[DONE] = false;
      if (req.method !== 'GET' || !/text\/html/i.test(req.headers.accept || '')) return;
      // pedir HTML sin comprimir para poder inyectar
      req.headers['accept-encoding'] = 'identity';

      let decided = false, active = false, seen = 0;
      const decide = (extraHeaders) => {
        if (decided) return;
        decided = true;
        let ct = res.getHeader('content-type'), ce = res.getHeader('content-encoding');
        if (extraHeaders && typeof extraHeaders === 'object' && !Array.isArray(extraHeaders)) {
          for (const k of Object.keys(extraHeaders)) {
            const lk = k.toLowerCase();
            if (lk === 'content-type') ct = extraHeaders[k];
            if (lk === 'content-encoding') ce = extraHeaders[k];
          }
        } else if (Array.isArray(extraHeaders)) return; // headers crudos: no tocar
        active = /text\/html/i.test(String(ct || '')) && (!ce || /identity/i.test(String(ce)));
        if (active) {
          try { res.removeHeader('content-length'); } catch (e) {}
          if (extraHeaders && typeof extraHeaders === 'object') {
            for (const k of Object.keys(extraHeaders)) if (k.toLowerCase() === 'content-length') delete extraHeaders[k];
          }
        }
      };
      const transform = (chunk, enc) => {
        if (!active || res[DONE] || chunk == null || typeof chunk === 'function') return chunk;
        const buf = toBuf(chunk, enc);
        const out = inject(buf);
        seen += buf.length;
        if (out) { res[DONE] = true; return out; }
        if (seen > 256 * 1024) res[DONE] = true; // no hay <head> al principio: rendirse
        return chunk;
      };

      const ow = res.writeHead, owr = res.write, oe = res.end;
      res.writeHead = function (status, a, b) {
        try { decide(typeof a === 'string' ? b : a); } catch (e) {}
        return ow.apply(this, arguments);
      };
      res.write = function (chunk, enc, cb) {
        try { decide(); const c = transform(chunk, enc); if (c !== chunk) return owr.call(this, c, cb === undefined && typeof enc === 'function' ? enc : cb); } catch (e) {}
        return owr.apply(this, arguments);
      };
      res.end = function (chunk, enc, cb) {
        try { decide(); const c = transform(chunk, enc); if (c !== chunk) return oe.call(this, c, cb === undefined && typeof enc === 'function' ? enc : cb); } catch (e) {}
        return oe.apply(this, arguments);
      };
    }

    const origEmit = http.Server.prototype.emit;
    http.Server.prototype.emit = function (ev, req, res) {
      if (ev === 'request' && req && res) { try { prepare(req, res); } catch (e) {} }
      return origEmit.apply(this, arguments);
    };
  }
}

// ---------------------------------------------------------------------
// Código que corre en el navegador (se serializa con toString, sin dependencias de Node)
// ---------------------------------------------------------------------
function clientCode(M) {
  if (window.__nodemock) return;
  window.__nodemock = true;
  M.sort(function (a, b) { return b.path.length - a.path.length; });
  var dead = {};

  function find(raw) {
    var x;
    try { x = new URL(raw, location.href); } catch (e) { return null; }
    if (x.protocol !== 'http:' && x.protocol !== 'https:') return null;
    for (var i = 0; i < M.length; i++) {
      var m = M[i];
      if (x.origin !== m.origin) continue;
      var p = x.pathname;
      if (m.path === '/' || p === m.path || p.indexOf(m.path + '/') === 0) {
        // m.up = estado de Mockoon cuando se sirvió la página (recargar para tomar cambios)
        if (!m.up || (dead[m.port] && dead[m.port] > Date.now())) return null;
        return { m: m, to: 'http://' + location.hostname + ':' + m.port + p + x.search, same: x.origin === location.origin };
      }
    }
    return null;
  }
  // mantener el comportamiento de cookies: si la original era same-origin, ahora es cross-origin
  function creds(r, orig) {
    if (orig === 'omit') return 'omit';
    if (orig === 'include') return 'include';
    return r.same ? 'include' : 'same-origin';
  }

  var of = window.fetch;
  if (of) {
    window.fetch = function (input, init) {
      var isReq = typeof Request !== 'undefined' && input instanceof Request;
      var raw = typeof input === 'string' ? input : input instanceof URL ? input.href : isReq ? input.url : null;
      var r = raw && find(raw);
      if (!r) return of.apply(this, arguments);
      var self = this, args = arguments;
      var fallback = function (e) {
        if (!e || e.name !== 'TypeError') throw e; // abortos y demás: propagar
        dead[r.m.port] = Date.now() + 5000;       // Mockoon caído: directo por 5s
        return of.apply(self, args);
      };
      if (isReq) {
        var noBody = input.method === 'GET' || input.method === 'HEAD';
        return (noBody ? Promise.resolve(undefined) : input.clone().arrayBuffer()).then(function (body) {
          var i2 = {
            method: input.method, headers: input.headers, body: body, mode: 'cors',
            credentials: creds(r, (init && init.credentials) || input.credentials),
            cache: input.cache, redirect: input.redirect, signal: input.signal,
          };
          if (init) for (var k in init) if (k !== 'credentials' && k !== 'mode') i2[k] = init[k];
          return of.call(self, r.to, i2);
        }).catch(fallback);
      }
      var i3 = {};
      if (init) for (var k2 in init) i3[k2] = init[k2];
      i3.mode = 'cors';
      i3.credentials = creds(r, init && init.credentials);
      return of.call(this, r.to, i3).catch(fallback);
    };
  }

  var XO = window.XMLHttpRequest && XMLHttpRequest.prototype.open;
  if (XO) {
    XMLHttpRequest.prototype.open = function (method, url) {
      var r = find(String(url));
      if (r) {
        arguments[1] = r.to;
        if (r.same) try { this.withCredentials = true; } catch (e) {}
      }
      return XO.apply(this, arguments);
    };
  }
}
