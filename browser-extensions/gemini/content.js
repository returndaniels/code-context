// Roda nas páginas do gemini.google.com
(() => {
// Cola o contexto na caixa de mensagem quando o service worker pede. Não lê nem envia nada da conversa.
const INPUT_SELECTORS = [
  'rich-textarea .ql-editor[contenteditable="true"]',
  'div.ql-editor[contenteditable="true"]',
  'div[contenteditable="true"][role="textbox"]',
  'textarea'
];
const SEND_SELECTORS = [
  'button.send-button:not([disabled]):not([aria-disabled="true"])',
  'button[aria-label*="Send" i]:not([disabled]):not([aria-disabled="true"])',
  'button[aria-label*="Enviar" i]:not([disabled]):not([aria-disabled="true"])'
];
const sleep = ms => new Promise(r => setTimeout(r, ms));
const visible = el => !!(el.offsetWidth || el.offsetHeight || el.getClientRects().length);

let steps = [];   // passo a passo da colagem, enviado ao VSCode junto com o resultado
const step = msg => steps.push(msg);

function findFirst(selectors, what) {
  for (const s of selectors) {
    const el = [...document.querySelectorAll(s)].find(visible);
    if (el) { if (what) step(`${what} encontrado(a) com o seletor "${s}"`); return el; }
  }
  if (what) step(`${what} não encontrado(a) com nenhum seletor`);
  return null;
}

function caretToEnd(el) {
  el.focus();
  if (el.tagName === 'TEXTAREA') { el.selectionStart = el.selectionEnd = el.value.length; return; }
  const range = document.createRange();
  range.selectNodeContents(el);
  range.collapse(false);
  const sel = window.getSelection();
  sel.removeAllRanges();
  sel.addRange(range);
}

function textLength(el) { return el.tagName === 'TEXTAREA' ? el.value.length : el.innerText.length; }

function pasteEvent(el, dt) {
  const ev = new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true });
  el.dispatchEvent(ev);
  return ev.defaultPrevented;
}

async function insertText(el, text) {
  caretToEnd(el);
  const before = textLength(el);
  const dt = new DataTransfer();
  dt.setData('text/plain', text);
  const handled = pasteEvent(el, dt);
  await sleep(300);
  const after = textLength(el);
  step(`colagem simulada: ${handled ? 'tratada pela página' : 'ignorada pela página'}; texto na caixa ${before} → ${after} caracteres`);
  // Se o Gemini não tratou o paste sintético, insere como digitação
  if (!handled && after <= before) {
    const ok = document.execCommand('insertText', false, text);
    step(`alternativa "insertText": ${ok ? 'ok' : 'falhou'}; texto na caixa agora ${textLength(el)} caracteres`);
  }
}

async function attachFile(el, text, fileName) {
  caretToEnd(el);
  const dt = new DataTransfer();
  dt.items.add(new File([text], fileName, { type: 'text/markdown' }));
  const handled = pasteEvent(el, dt);
  step(`anexo por colagem: ${handled ? 'tratado pela página' : 'ignorado pela página'}`);
  if (!handled) {
    step('tentando anexar arrastando o arquivo (drag and drop)');
    // Alternativa: soltar o arquivo (drag and drop) na caixa de mensagem
    for (const type of ['dragenter', 'dragover', 'drop']) {
      el.dispatchEvent(new DragEvent(type, { dataTransfer: dt, bubbles: true, cancelable: true }));
    }
  }
  await sleep(800);
}

async function handle(item) {
  step(`recebido: ${Math.round(item.text.length / 1024)} KB, modo ${item.mode}${item.question ? ', com pergunta' : ''}`);
  const el = findFirst(INPUT_SELECTORS, 'caixa de mensagem');
  if (!el) throw new Error('caixa de mensagem do Gemini não encontrada na página');
  if (item.mode === 'file') {
    await attachFile(el, item.text, item.fileName || 'contexto.md');
    if (item.question) await insertText(el, item.question);
  } else {
    await insertText(el, item.question ? `${item.text}\n\n---\n\n${item.question}` : item.text);
  }
  if (item.autoSend) {
    for (let i = 0; i < 20; i++) {           // espera upload/processamento liberar o botão
      const btn = findFirst(SEND_SELECTORS);
      if (btn) { btn.click(); step(`botão de enviar clicado (após ${i * 0.5}s)`); return; }
      await sleep(500);
    }
    throw new Error('colado, mas o botão de enviar não ficou disponível');
  }
}

// O service worker pede a colagem por mensagem (não depende de timers da aba, que o Chrome
// desacelera quando a aba fica em segundo plano). Este script pode ser reinjetado pelo service
// worker; o ouvinte anterior, se ainda existir, é trocado pelo novo.
async function onMessage(msg, sender, sendResponse) {
  if (msg.type === 'ping') { sendResponse({ pong: true }); return; }
  if (msg.type === 'paste') {
    steps = [];
    let ok = true, error = null;
    try { await handle(msg.item); } catch (e) { ok = false; error = e.message; }
    sendResponse({ ok, error, log: steps });
  }
}
const listener = (msg, sender, sendResponse) => { onMessage(msg, sender, sendResponse); return true; };
try { if (globalThis.__codeContextListener) chrome.runtime.onMessage.removeListener(globalThis.__codeContextListener); } catch { /* script antigo órfão */ }
globalThis.__codeContextListener = listener;
chrome.runtime.onMessage.addListener(listener);
})();
