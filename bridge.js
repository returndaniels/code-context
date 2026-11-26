'use strict';
// Ponte local VSCode <-> extensões do navegador (uma por IA).
//
// Uma janela do VSCode vira o "servidor" (127.0.0.1:porta). As outras janelas, se a porta já
// estiver em uso, viram clientes do mesmo servidor. O token de pareamento fica no globalState,
// que é compartilhado entre janelas, então todas usam o mesmo.
//
// Todas as rotas exigem o token; pedidos com Origin de site (http/https) são recusados.
// Rotas da extensão do navegador:
//   GET  /ping            -> testa a conexão
//   GET  /pending?target= -> pega (e reserva) o próximo item a colar para aquela IA
//   POST /ack             -> {id, ok, error} resultado da colagem
// Rotas das janelas do VSCode:
//   POST /enqueue         -> {text, question, mode, fileName, autoSend} => {id}
//   GET  /status?id=...   -> estado do item + quando a extensão do Chrome foi vista
//   POST /cancel          -> {id}
//   GET  /log?since=n     -> registro de eventos da ponte (para o painel)
const http = require('http');
const crypto = require('crypto');

const ITEM_TTL_MS = 5 * 60 * 1000;
const MAX_WAIT_MS = 25000;          // long-polling: quanto o /pending pode ficar aberto esperando
const CONNECTED_MS = 40000;         // sem contato por mais que isso = extensão desconectada

class Bridge {
  constructor(context) {
    this.context = context;
    this.server = null;
    this.port = null;
    this.items = new Map();      // id -> {id, payload, state, result, created}
    this.extSeenAt = {};         // target -> última consulta válida da extensão do navegador
    this.authFailAt = 0;         // última consulta da extensão com token errado
    this.logEntries = [];        // registro de eventos (só no servidor)
    this.seq = 0;
    this.serverId = crypto.randomBytes(4).toString('hex');
    this.throttle = {};          // chave -> último registro (evita repetir a cada segundo)
    this.waiters = [];           // pedidos /pending abertos esperando contexto: {target, res, timer}
  }

  // Há quanto tempo a extensão do navegador deu sinal (0 = tem pedido aberto agora)
  seenAgo(target) {
    if (this.waiters.some(w => w.target === target)) return 0;
    const at = this.extSeenAt[target];
    return at ? Date.now() - at : null;
  }

  claim(item, target, res) {
    item.state = 'claimed';
    this.log('info', `extensão do navegador pegou o contexto para ${target} (${kb(item.payload.text)}, modo ${item.payload.mode})`);
    send(res, 200, { id: item.id, ...item.payload });
  }

  // Entrega um item novo direto a um pedido /pending que já está esperando
  flushWaiters(target) {
    const idx = this.waiters.findIndex(w => w.target === target);
    if (idx < 0) return;
    const item = [...this.items.values()].filter(i => i.state === 'pending' && (i.payload.target || 'gemini') === target).sort((a, b) => b.created - a.created)[0];
    if (!item) return;
    const [w] = this.waiters.splice(idx, 1);
    clearTimeout(w.timer);
    this.extSeenAt[target] = Date.now();
    this.claim(item, target, w.res);
  }

  log(level, msg, throttleKey, everyMs = 30000) {
    if (throttleKey) {
      const last = this.throttle[throttleKey] || 0;
      if (Date.now() - last < everyMs) return;
      this.throttle[throttleKey] = Date.now();
    }
    this.logEntries.push({ seq: ++this.seq, t: Date.now(), level, msg });
    if (this.logEntries.length > 300) this.logEntries.splice(0, this.logEntries.length - 300);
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
      srv.listen(port, '127.0.0.1', () => {
        this.server = srv; this.port = port;
        this.log('info', `ponte local ativa em 127.0.0.1:${port} (esta janela do VSCode)`);
        resolve();
      });
    });
  }

  dispose() {
    for (const w of this.waiters) { clearTimeout(w.timer); try { send(w.res, 204); } catch { /* ignora */ } }
    this.waiters = [];
    if (this.server) this.server.close();
    this.server = null;
  }

  async handle(req, res) {
    const url = new URL(req.url, 'http://127.0.0.1');
    const origin = req.headers.origin || '';
    const tokenOk = safeEqual(req.headers['x-bridge-token'] || '', this.token());
    // Sites comuns (Origin http/https) nunca entram. O Chrome não manda Origin nos GET de
    // extensões com host_permissions, então "sem Origin" é aceito; a proteção real é o token,
    // que um site não consegue enviar (cabeçalho customizado exige CORS, que esta ponte não libera).
    const fromBrowserPage = origin !== '' && !/^(chrome|moz)-extension:\/\//.test(origin);
    if (fromBrowserPage) {
      this.log('warn', `pedido recusado: veio de um site (${origin}), não da extensão`, 'origin:' + origin);
      return send(res, 403, { error: 'origin' });
    }

    if (['/ping', '/pending', '/ack'].includes(url.pathname)) {
      if (!tokenOk) {
        this.authFailAt = Date.now();
        this.log('error', 'extensão do navegador conectou com código de pareamento errado', 'auth');
        return send(res, 401, { error: 'token' });
      }
      const target = url.searchParams.get('target') || 'gemini';
      const ago = this.seenAgo(target);
      if (ago === null) this.log('info', `extensão do navegador (${target}) conectada`);
      else if (ago > CONNECTED_MS) this.log('info', `extensão do navegador (${target}) voltou a se conectar (estava sem contato há ${Math.round(ago / 1000)}s)`);
      this.extSeenAt[target] = Date.now();

      if (url.pathname === '/ping') { this.log('info', `teste de conexão do popup (${target}): ok`); return send(res, 200, { ok: true }); }

      if (url.pathname === '/pending' && req.method === 'GET') {
        this.expire();
        const item = [...this.items.values()].filter(i => i.state === 'pending' && (i.payload.target || 'gemini') === target).sort((a, b) => b.created - a.created)[0];
        if (item) return this.claim(item, target, res);
        const wait = Math.min(Number(url.searchParams.get('wait')) || 0, MAX_WAIT_MS);
        if (!wait) return send(res, 204);
        // Long-polling: segura o pedido até chegar contexto ou acabar o tempo
        const w = { target, res, timer: null };
        const done = () => { const i = this.waiters.indexOf(w); if (i >= 0) this.waiters.splice(i, 1); this.extSeenAt[target] = Date.now(); };
        w.timer = setTimeout(() => { done(); send(res, 204); }, wait);
        res.on('close', () => { clearTimeout(w.timer); done(); });
        this.waiters.push(w);
        return;
      }

      if (url.pathname === '/ack' && req.method === 'POST') {
        const body = await readJson(req);
        const item = this.items.get(body.id);
        if (item) { item.state = 'done'; item.result = { ok: !!body.ok, error: body.error || null }; }
        for (const step of (Array.isArray(body.log) ? body.log : [])) this.log('debug', `navegador: ${String(step)}`);
        if (body.ok) this.log('info', 'colado na página com sucesso');
        else this.log('error', `falha ao colar na página: ${body.error || 'erro desconhecido'}`);
        return send(res, 200, { ok: true });
      }
      return send(res, 404);
    }

    // Rotas para as janelas do VSCode
    if (!tokenOk) return send(res, 401, { error: 'token' });

    if (url.pathname === '/log' && req.method === 'GET') {
      const since = Number(url.searchParams.get('since')) || 0;
      return send(res, 200, { serverId: this.serverId, entries: this.logEntries.filter(e => e.seq > since) });
    }

    if (url.pathname === '/health' && req.method === 'GET') {
      const now = Date.now();
      const seen = {};
      for (const t of new Set([...Object.keys(this.extSeenAt), ...this.waiters.map(w => w.target)])) seen[t] = this.seenAgo(t);
      return send(res, 200, { extSeenAgo: seen, authFailAgo: this.authFailAt ? now - this.authFailAt : null, connectedMs: CONNECTED_MS });
    }
    if (url.pathname === '/enqueue' && req.method === 'POST') {
      const payload = await readJson(req);
      // Um item novo substitui os que ainda não foram pegos
      for (const i of this.items.values()) if (i.state === 'pending') {
        i.state = 'done'; i.result = { ok: false, error: 'substituído' };
        this.log('warn', 'envio anterior ainda não pego foi substituído pelo novo');
      }
      const id = crypto.randomBytes(8).toString('hex');
      this.items.set(id, { id, payload, state: 'pending', result: null, created: Date.now() });
      const target = payload.target || 'gemini';
      const ago = this.seenAgo(target);
      this.log('info', `contexto na fila para ${target} (${kb(payload.text)}, modo ${payload.mode})` +
        (ago !== null && ago < CONNECTED_MS ? '' : ` — extensão do navegador (${target}) não conectada no momento`));
      this.flushWaiters(target);
      return send(res, 200, { id });
    }
    if (url.pathname === '/status' && req.method === 'GET') {
      const item = this.items.get(url.searchParams.get('id'));
      const now = Date.now();
      return send(res, 200, {
        state: item ? item.state : 'unknown',
        result: item ? item.result : null,
        extSeenAgo: item ? this.seenAgo(item.payload.target || 'gemini') : null,
        connectedMs: CONNECTED_MS,
        authFailAgo: this.authFailAt ? now - this.authFailAt : null
      });
    }
    if (url.pathname === '/cancel' && req.method === 'POST') {
      const { id } = await readJson(req);
      const item = this.items.get(id);
      if (item && item.state === 'pending') {
        item.state = 'done'; item.result = { ok: false, error: 'cancelado' };
        this.log('warn', 'envio cancelado (ou tempo esgotado) antes de alguma aba pegar o contexto');
      }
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

function kb(text) { return `${Math.max(1, Math.round(Buffer.byteLength(text || '') / 1024))} KB`; }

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

module.exports = { Bridge, CONNECTED_MS };
