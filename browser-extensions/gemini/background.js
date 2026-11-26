// Service worker: mantém a conexão com o VSCode (long-polling em 127.0.0.1) e, quando chega
// contexto, cola na aba do Gemini usada mais recentemente. Não depende das abas estarem
// visíveis: o Chrome desacelera timers de abas em segundo plano, mas não este pedido aberto.
const TARGET = 'gemini';
const SITE = 'https://gemini.google.com/';
const DEFAULTS = { port: 39517, token: '' };
const WAIT_MS = 25000;

let loopRunning = false;
let abortCurrent = null;

async function settings() { return chrome.storage.local.get(DEFAULTS); }
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function api(path, init = {}) {
  const { port, token } = await settings();
  return fetch(`http://127.0.0.1:${port}${path}`, {
    ...init,
    headers: { 'x-bridge-token': token, 'content-type': 'application/json', ...(init.headers || {}) }
  });
}

async function setStatus(status) {
  // Chamada de API da extensão: também mantém o service worker vivo entre os pedidos
  await chrome.storage.session.set({ status: { ...status, at: Date.now() } });
  const badge = status.state === 'ok' ? '' : status.state === 'token' ? '!' : '×';
  chrome.action.setBadgeText({ text: badge });
  chrome.action.setBadgeBackgroundColor({ color: status.state === 'token' ? '#d93025' : '#80868b' });
}

// ---------- conexão com o VSCode ----------
async function loop() {
  if (loopRunning) return;
  loopRunning = true;
  try {
    for (;;) {
      const { token } = await settings();
      if (!token) { await setStatus({ state: 'token', message: 'Cole o código de pareamento' }); return; }
      const ctrl = new AbortController();
      abortCurrent = ctrl;
      const guard = setTimeout(() => ctrl.abort(), WAIT_MS + 5000);
      let res;
      try {
        res = await api(`/pending?target=${TARGET}&wait=${WAIT_MS}`, { signal: ctrl.signal });
      } catch {
        clearTimeout(guard);
        if (ctrl.signal.aborted && abortCurrent !== ctrl) continue;     // reiniciado por mudança de configuração
        await setStatus({ state: 'off', message: 'VSCode não encontrado (está aberto com a extensão Code Context?)' });
        await sleep(3000);
        continue;
      }
      clearTimeout(guard);
      if (res.status === 401) { await setStatus({ state: 'token', message: 'Código de pareamento incorreto' }); await sleep(5000); continue; }
      if (res.status !== 200 && res.status !== 204) { await setStatus({ state: 'off', message: `Erro HTTP ${res.status}` }); await sleep(3000); continue; }
      await setStatus({ state: 'ok', message: 'Conectado ao VSCode' });
      if (res.status === 200) {
        const item = await res.json();
        deliver(item);           // não espera: já volta a escutar
      }
    }
  } finally {
    loopRunning = false;
  }
}

// ---------- colagem na aba ----------
async function geminiTab() {
  const tabs = await chrome.tabs.query({ url: SITE + '*' });
  if (tabs.length) {
    tabs.sort((a, b) => (b.lastAccessed || 0) - (a.lastAccessed || 0));
    return { tab: tabs[0], created: false };
  }
  const tab = await chrome.tabs.create({ url: SITE + 'app', active: true });
  await new Promise(resolve => {
    const onUpd = (id, info) => { if (id === tab.id && info.status === 'complete') { chrome.tabs.onUpdated.removeListener(onUpd); resolve(); } };
    chrome.tabs.onUpdated.addListener(onUpd);
    setTimeout(() => { chrome.tabs.onUpdated.removeListener(onUpd); resolve(); }, 20000);
  });
  return { tab, created: true };
}

// Garante que o script da página está ativo (reinjeta se a aba ficou com um script órfão)
async function ensureContentScript(tabId, log) {
  try {
    const r = await chrome.tabs.sendMessage(tabId, { type: 'ping' });
    if (r && r.pong) return;
  } catch { /* sem script ativo */ }
  log.push('script da página inativo: reinjetando');
  await chrome.scripting.executeScript({ target: { tabId }, files: ['content.js'] });
}

async function deliver(item) {
  const log = [];
  let ok = false, error = null;
  try {
    const { tab, created } = await geminiTab();
    log.push(created ? 'nenhuma aba do Gemini aberta: abri uma nova' : `usando a aba do Gemini "${(tab.title || '').slice(0, 60)}"`);
    await chrome.tabs.update(tab.id, { active: true });
    await chrome.windows.update(tab.windowId, { focused: true }).catch(() => {});
    await ensureContentScript(tab.id, log);
    let r = null;
    for (let i = 0; i < (created ? 15 : 1); i++) {     // aba nova: espera a página montar a caixa de mensagem
      r = await chrome.tabs.sendMessage(tab.id, { type: 'paste', item });
      if (r && (r.ok || !/não encontrada/.test(r.error || ''))) break;
      await sleep(1000);
    }
    ok = !!(r && r.ok);
    error = r ? r.error : 'sem resposta da página';
    if (r && Array.isArray(r.log)) log.push(...r.log);
  } catch (e) {
    error = e.message;
  }
  await api(`/ack?target=${TARGET}`, { method: 'POST', body: JSON.stringify({ id: item.id, ok, error, log }) }).catch(() => {});
}

// ---------- ciclo de vida ----------
// Se o Chrome desligar o service worker, o alarme o acorda e a conexão é retomada.
chrome.alarms.create('keepalive', { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener(() => loop());
chrome.runtime.onStartup.addListener(() => loop());
chrome.runtime.onInstalled.addListener(() => loop());
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && (changes.token || changes.port)) {
    const c = abortCurrent; abortCurrent = null;
    if (c) c.abort();
    setTimeout(() => loop(), 100);
  }
});

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg.type === 'test') {
    api(`/ping?target=${TARGET}`).then(async r => {
      if (r.status === 401) { await setStatus({ state: 'token', message: 'Código de pareamento incorreto' }); return sendResponse({ ok: false, message: 'Código de pareamento incorreto' }); }
      if (!r.ok) return sendResponse({ ok: false, message: `Erro HTTP ${r.status}` });
      await setStatus({ state: 'ok', message: 'Conectado ao VSCode' });
      loop();
      sendResponse({ ok: true, message: 'Conectado ao VSCode' });
    }, async () => {
      await setStatus({ state: 'off', message: 'VSCode não encontrado' });
      sendResponse({ ok: false, message: 'VSCode não encontrado nessa porta' });
    });
    return true;
  }
});

loop();
