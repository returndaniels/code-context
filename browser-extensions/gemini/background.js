// Service worker: única parte que fala com o VSCode (127.0.0.1). As abas do Gemini perguntam
// "tem algo para mim?" e só a aba usada mais recentemente recebe o contexto.
const TARGET = 'gemini';
const DEFAULTS = { port: 39517, token: '' };
let busy = false;

async function settings() { return chrome.storage.local.get(DEFAULTS); }

async function api(path, init = {}) {
  const { port, token } = await settings();
  return fetch(`http://127.0.0.1:${port}${path}`, {
    ...init,
    headers: { 'x-bridge-token': token, 'content-type': 'application/json', ...(init.headers || {}) }
  });
}

async function setStatus(status) {
  await chrome.storage.session.set({ status: { ...status, at: Date.now() } });
  const badge = status.state === 'ok' ? '' : status.state === 'token' ? '!' : '×';
  chrome.action.setBadgeText({ text: badge });
  chrome.action.setBadgeBackgroundColor({ color: status.state === 'token' ? '#d93025' : '#80868b' });
}

async function targetTabId() {
  const tabs = await chrome.tabs.query({ url: 'https://gemini.google.com/*' });
  if (!tabs.length) return null;
  tabs.sort((a, b) => (b.lastAccessed || 0) - (a.lastAccessed || 0));
  return tabs[0].id;
}

async function poll(tab) {
  if (busy || tab.id !== await targetTabId()) return {};
  let res;
  try { res = await api(`/pending?target=${TARGET}`); } catch {
    await setStatus({ state: 'off', message: 'VSCode não encontrado (está aberto com a extensão instalada?)' });
    return {};
  }
  if (res.status === 401) { await setStatus({ state: 'token', message: 'Código de pareamento incorreto' }); return {}; }
  if (!res.ok && res.status !== 204) { await setStatus({ state: 'off', message: `Erro HTTP ${res.status}` }); return {}; }
  await setStatus({ state: 'ok', message: 'Conectado ao VSCode' });
  if (res.status === 204) return {};
  const item = await res.json();
  busy = true;
  setTimeout(() => { busy = false; }, 30000); // segurança caso o ack nunca chegue
  try {
    await chrome.tabs.update(tab.id, { active: true });
    await chrome.windows.update(tab.windowId, { focused: true });
  } catch { /* ignora */ }
  return { item };
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg.type === 'poll' && sender.tab) {
    poll(sender.tab).then(sendResponse, () => sendResponse({}));
    return true;
  }
  if (msg.type === 'ack') {
    busy = false;
    api('/ack', { method: 'POST', body: JSON.stringify({ id: msg.id, ok: msg.ok, error: msg.error }) })
      .catch(() => {}).finally(() => sendResponse({}));
    return true;
  }
  if (msg.type === 'test') {
    api(`/ping?target=${TARGET}`).then(async r => {
      if (r.status === 401) { await setStatus({ state: 'token', message: 'Código de pareamento incorreto' }); return sendResponse({ ok: false, message: 'Código de pareamento incorreto' }); }
      if (!r.ok) return sendResponse({ ok: false, message: `Erro HTTP ${r.status}` });
      await setStatus({ state: 'ok', message: 'Conectado ao VSCode' });
      sendResponse({ ok: true, message: 'Conectado ao VSCode' });
    }, async () => {
      await setStatus({ state: 'off', message: 'VSCode não encontrado' });
      sendResponse({ ok: false, message: 'VSCode não encontrado nessa porta' });
    });
    return true;
  }
});
