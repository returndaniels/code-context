// Roda nas páginas do gemini.google.com: pergunta ao service worker se há contexto e cola na
// caixa de mensagem. Não lê nem envia nada da conversa.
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

function findFirst(selectors) {
  for (const s of selectors) {
    const el = [...document.querySelectorAll(s)].find(visible);
    if (el) return el;
  }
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
  // Se o Gemini não tratou o paste sintético, insere como digitação
  if (!handled && textLength(el) <= before) document.execCommand('insertText', false, text);
}

async function attachFile(el, text, fileName) {
  caretToEnd(el);
  const dt = new DataTransfer();
  dt.items.add(new File([text], fileName, { type: 'text/markdown' }));
  if (!pasteEvent(el, dt)) {
    // Alternativa: soltar o arquivo (drag and drop) na caixa de mensagem
    for (const type of ['dragenter', 'dragover', 'drop']) {
      el.dispatchEvent(new DragEvent(type, { dataTransfer: dt, bubbles: true, cancelable: true }));
    }
  }
  await sleep(800);
}

async function handle(item) {
  const el = findFirst(INPUT_SELECTORS);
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
      if (btn) { btn.click(); return; }
      await sleep(500);
    }
    throw new Error('colado, mas o botão de enviar não ficou disponível');
  }
}

async function loop() {
  if (!chrome.runtime?.id) return;           // extensão recarregada: este script morreu
  try {
    const res = await chrome.runtime.sendMessage({ type: 'poll' });
    if (res && res.item) {
      let ok = true, error = null;
      try { await handle(res.item); } catch (e) { ok = false; error = e.message; }
      await chrome.runtime.sendMessage({ type: 'ack', id: res.item.id, ok, error });
    }
  } catch { /* service worker reiniciando; tenta de novo */ }
  setTimeout(loop, document.visibilityState === 'visible' ? 1000 : 2500);
}

loop();
