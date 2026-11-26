'use strict';
// Ponte local VSCode <-> extensões do navegador (uma por IA).
//
// Uma janela do VSCode vira o "servidor" (127.0.0.1:porta). As outras janelas, se a porta já
// estiver em uso, viram clientes do mesmo servidor. O token de pareamento fica no globalState,
// que é compartilhado entre janelas, então todas usam o mesmo.
//
// Rotas da extensão do Chrome (exigem Origin chrome-extension:// + token):
//   GET  /ping            -> testa a conexão
//   GET  /pending?target= -> pega (e reserva) o próximo item a colar para aquela IA
//   POST /ack             -> {id, ok, error} resultado da colagem
// Rotas das janelas do VSCode (exigem ausência de Origin + token):
//   POST /enqueue         -> {text, question, mode, fileName, autoSend} => {id}
//   GET  /status?id=...   -> estado do item + quando a extensão do Chrome foi vista
//   POST /cancel          -> {id}
const http = require('http');
const crypto = require('crypto');

const ITEM_TTL_MS = 5 * 60 * 1000;

class Bridge {
  constructor(context) {
    this.context = context;
    this.server = null;
    this.port = null;
    this.items = new Map();      // id -> {id, payload, state, result, created}
    this.extSeenAt = {};         // target -> última consulta válida da extensão do navegador
    this.authFailAt = 0;         // última consulta da extensão com token errado
  }

  token() {
    let t = this.context.globalState.get('bridgeToken');
    if (!t) {
      t = crypto.randomBytes(16).toString('hex');
      this.context.globalState.update('bridgeToken', t);
    }
    return t;
  }

  // Tenta ser o servidor. Se a porta já está ocupada (outra janela), segue como cliente.
  async ensure(port) {
    if (this.server && this.port === port) return;
    if (this.server) { this.server.close(); this.server = null; }
    await new Promise(resolve => {
      const srv = http.createServer((req, res) => this.handle(req, res).catch(err => {
        send(res, 500, { error: String(err && err.message || err) });
      }));
      srv.once('error', () => resolve());           // EADDRINUSE: outra janela é o servidor
      srv.listen(port, '127.0.0.1', () => { this.server = srv; this.port = port; resolve(); });
    });
  }

  dispose() { if (this.server) this.server.close(); this.server = null; }

  async handle(req, res) {
    const url = new URL(req.url, 'http://127.0.0.1');
    const origin = req.headers.origin || '';
    const tokenOk = safeEqual(req.headers['x-bridge-token'] || '', this.token());
    const fromExtension = origin.startsWith('chrome-extension://');

    if (['/ping', '/pending', '/ack'].includes(url.pathname)) {
      if (!fromExtension) return send(res, 403, { error: 'origin' });
      if (!tokenOk) { this.authFailAt = Date.now(); return send(res, 401, { error: 'token' }); }
      const target = url.searchParams.get('target') || 'gemini';
      this.extSeenAt[target] = Date.now();

      if (url.pathname === '/ping') return send(res, 200, { ok: true });

      if (url.pathname === '/pending' && req.method === 'GET') {
        this.expire();
        const item = [...this.items.values()].filter(i => i.state === 'pending' && (i.payload.target || 'gemini') === target).sort((a, b) => b.created - a.created)[0];
        if (!item) return send(res, 204);
        item.state = 'claimed';
        return send(res, 200, { id: item.id, ...item.payload });
      }

      if (url.pathname === '/ack' && req.method === 'POST') {
        const body = await readJson(req);
        const item = this.items.get(body.id);
        if (item) { item.state = 'done'; item.result = { ok: !!body.ok, error: body.error || null }; }
        return send(res, 200, { ok: true });
      }
      return send(res, 404);
    }

    // Rotas para as janelas do VSCode: nunca de um navegador
    if (origin) return send(res, 403, { error: 'origin' });
    if (!tokenOk) return send(res, 401, { error: 'token' });

    if (url.pathname === '/health' && req.method === 'GET') {
      const now = Date.now();
      const seen = {};
      for (const [t, at] of Object.entries(this.extSeenAt)) seen[t] = now - at;
      return send(res, 200, { extSeenAgo: seen, authFailAgo: this.authFailAt ? now - this.authFailAt : null });
    }
    if (url.pathname === '/enqueue' && req.method === 'POST') {
      const payload = await readJson(req);
      // Um item novo substitui os que ainda não foram pegos
      for (const i of this.items.values()) if (i.state === 'pending') { i.state = 'done'; i.result = { ok: false, error: 'substituído' }; }
      const id = crypto.randomBytes(8).toString('hex');
      this.items.set(id, { id, payload, state: 'pending', result: null, created: Date.now() });
      return send(res, 200, { id });
    }
    if (url.pathname === '/status' && req.method === 'GET') {
      const item = this.items.get(url.searchParams.get('id'));
      const now = Date.now();
      return send(res, 200, {
        state: item ? item.state : 'unknown',
        result: item ? item.result : null,
        extSeenAgo: item && this.extSeenAt[item.payload.target || 'gemini'] ? now - this.extSeenAt[item.payload.target || 'gemini'] : null,
        authFailAgo: this.authFailAt ? now - this.authFailAt : null
      });
    }
    if (url.pathname === '/cancel' && req.method === 'POST') {
      const { id } = await readJson(req);
      const item = this.items.get(id);
      if (item && item.state === 'pending') { item.state = 'done'; item.result = { ok: false, error: 'cancelado' }; }
      return send(res, 200, { ok: true });
    }
    return send(res, 404);
  }

  expire() {
    const now = Date.now();
    for (const [id, i] of this.items) if (now - i.created > ITEM_TTL_MS) this.items.delete(id);
  }

  // ---------- lado cliente (usado por qualquer janela) ----------
  request(port, method, pathname, body) {
    return new Promise((resolve, reject) => {
      const data = body ? JSON.stringify(body) : null;
      const req = http.request({
        host: '127.0.0.1', port, method, path: pathname,
        headers: { 'x-bridge-token': this.token(), ...(data ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) } : {}) }
      }, res => {
        const chunks = [];
        res.on('data', c => chunks.push(c));
        res.on('end', () => {
          const txt = Buffer.concat(chunks).toString('utf8');
          if (res.statusCode >= 400) return reject(new Error(`HTTP ${res.statusCode} ${txt}`));
          resolve(txt ? JSON.parse(txt) : {});
        });
      });
      req.on('error', reject);
      if (data) req.write(data);
      req.end();
    });
  }
}

function send(res, status, obj) {
  res.writeHead(status, obj ? { 'content-type': 'application/json' } : {});
  res.end(obj ? JSON.stringify(obj) : undefined);
}

function readJson(req, limit = 64 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = []; let size = 0;
    req.on('data', c => { size += c.length; if (size > limit) { reject(new Error('corpo grande demais')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); } catch (e) { reject(e); } });
    req.on('error', reject);
  });
}

function safeEqual(a, b) {
  const ba = Buffer.from(String(a)), bb = Buffer.from(String(b));
  return ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
}

module.exports = { Bridge };
