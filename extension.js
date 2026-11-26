'use strict';
const vscode = require('vscode');
const path = require('path');
const os = require('os');
const fs = require('fs/promises');
const { execFile } = require('child_process');
const { Bridge } = require('./bridge');
const { PanelProvider } = require('./ui');

const SECRET_PATTERNS = [
  '**/.env', '**/.env.*', '**/*.pem', '**/*.key', '**/*.p12', '**/*.pfx', '**/*.ppk',
  '**/id_rsa*', '**/id_ed25519*', '**/id_ecdsa*', '**/*.keystore', '**/*.jks',
  '**/credentials*.json', '**/*secret*', '**/.npmrc', '**/.pypirc', '**/.netrc',
  '**/service-account*.json', '**/.aws/**', '**/.ssh/**'
];

const LANG_BY_EXT = {
  js: 'javascript', mjs: 'javascript', cjs: 'javascript', jsx: 'jsx', ts: 'typescript', tsx: 'tsx',
  py: 'python', rb: 'ruby', go: 'go', rs: 'rust', java: 'java', kt: 'kotlin', c: 'c', h: 'c',
  cpp: 'cpp', cc: 'cpp', hpp: 'cpp', cs: 'csharp', php: 'php', swift: 'swift', sh: 'bash',
  bash: 'bash', zsh: 'bash', ps1: 'powershell', sql: 'sql', html: 'html', css: 'css', scss: 'scss',
  json: 'json', yml: 'yaml', yaml: 'yaml', toml: 'toml', xml: 'xml', md: 'markdown', jl: 'julia',
  lua: 'lua', dart: 'dart', vue: 'vue', svelte: 'svelte', ino: 'cpp', r: 'r', m: 'matlab'
};

let lastOutput = null;
let bridge = null;

// IAs suportadas. Cada uma precisa de uma extensão de navegador que entenda o "target".
const AI_TARGETS = {
  gemini: { label: 'Gemini', site: 'gemini.google.com', browserExt: 'Code Context → Gemini' }
};

function currentAI() {
  const id = vscode.workspace.getConfiguration('codeContext').get('ai.target', 'gemini');
  return { id: AI_TARGETS[id] ? id : 'gemini', ...(AI_TARGETS[id] || AI_TARGETS.gemini) };
}

// ---------- glob ----------
function globToRegExp(glob) {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*') {
      if (glob[i + 1] === '*') {
        i++;
        if (glob[i + 1] === '/') { i++; re += '(?:.*/)?'; } else { re += '.*'; }
      } else re += '[^/]*';
    } else if (c === '?') re += '[^/]';
    else if (c === '{') {
      const end = glob.indexOf('}', i);
      re += '(?:' + glob.slice(i + 1, end).split(',').map(s => s.replace(/[.+^$()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*')).join('|') + ')';
      i = end;
    } else re += c.replace(/[.+^$()|[\]\\]/g, '\\$&');
  }
  return new RegExp('^' + re + '$', 'i');
}

function makeMatcher(patterns) {
  const res = patterns.map(globToRegExp);
  // Teste no caminho e também com "/" no fim (para padrões de pasta tipo **/node_modules/**)
  return rel => res.some(r => r.test(rel) || r.test(rel + '/'));
}

// ---------- coleta de arquivos ----------
function run(cmd, args, cwd) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { cwd, maxBuffer: 64 * 1024 * 1024 }, (err, stdout) => err ? reject(err) : resolve(stdout));
  });
}

async function gitRoot(dir) {
  try { return (await run('git', ['rev-parse', '--show-toplevel'], dir)).trim(); } catch { return null; }
}

async function gitListFiles(root, absPath) {
  const out = await run('git', ['ls-files', '-co', '--exclude-standard', '-z', '--', path.relative(root, absPath) || '.'], root);
  return out.split('\0').filter(Boolean).map(p => path.join(root, p));
}

class TooManyFiles extends Error {}

async function walk(absPath, isExcluded, base, acc, ctl) {
  if (ctl.token?.isCancellationRequested) throw new vscode.CancellationError();
  if (acc.length >= ctl.maxFiles) throw new TooManyFiles();
  let st;
  try { st = await fs.lstat(absPath); } catch { return; }
  if (st.isSymbolicLink()) return;
  const rel = path.relative(base, absPath).split(path.sep).join('/');
  if (rel && isExcluded(rel)) return;
  if (st.isDirectory()) {
    for (const name of (await fs.readdir(absPath)).sort()) await walk(path.join(absPath, name), isExcluded, base, acc, ctl);
  } else if (st.isFile()) {
    acc.push(absPath);
    ctl.onFile?.(acc.length);
  }
}

async function collectFiles(uris, ctl) {
  const cfg = vscode.workspace.getConfiguration('codeContext');
  const patterns = [...cfg.get('exclude', [])];
  if (cfg.get('excludeSecrets', true)) patterns.push(...SECRET_PATTERNS);
  const isExcluded = makeMatcher(patterns);

  const files = new Set();
  let skippedSecrets = 0;
  for (const uri of uris) {
    const abs = uri.fsPath;
    const stat = await fs.stat(abs).catch(() => null);
    if (!stat) continue;
    const dir = stat.isDirectory() ? abs : path.dirname(abs);
    const root = cfg.get('respectGitignore', true) ? await gitRoot(dir) : null;

    let list = [];
    if (root) {
      try { list = await gitListFiles(root, abs); } catch { list = []; }
    }
    if (!root || (list.length === 0 && stat.isFile())) {
      // fora de git (ou arquivo único ignorado pelo git mas escolhido explicitamente)
      if (stat.isFile()) list = [abs];
      else await walk(abs, isExcluded, abs, list, ctl);
    }

    const base = root || (vscode.workspace.getWorkspaceFolder(uri)?.uri.fsPath) || dir;
    for (const f of list) {
      const rel = path.relative(base, f).split(path.sep).join('/');
      if (isExcluded(rel)) {
        if (cfg.get('excludeSecrets', true) && makeMatcher(SECRET_PATTERNS)(rel)) skippedSecrets++;
        continue;
      }
      files.add(f);
      if (files.size > ctl.maxFiles) throw new TooManyFiles();
    }
  }
  return { files: [...files].sort(), skippedSecrets };
}

// ---------- montagem do texto ----------
function displayPath(abs) {
  const folders = vscode.workspace.workspaceFolders || [];
  const folder = folders.find(f => abs === f.uri.fsPath || abs.startsWith(f.uri.fsPath + path.sep));
  if (!folder) return abs;
  const rel = path.relative(folder.uri.fsPath, abs).split(path.sep).join('/');
  if (!rel) return folder.name;   // a própria raiz do workspace
  return folders.length > 1 ? `${folder.name}/${rel}` : rel;
}

function renderTree(paths) {
  const root = {};
  for (const p of paths) {
    let node = root;
    for (const part of p.split('/')) node = node[part] = node[part] || {};
  }
  const lines = [];
  const rec = (node, prefix) => {
    const keys = Object.keys(node).sort((a, b) => {
      const da = Object.keys(node[a]).length > 0, db = Object.keys(node[b]).length > 0;
      return da === db ? a.localeCompare(b) : da ? -1 : 1;
    });
    keys.forEach((k, i) => {
      const last = i === keys.length - 1;
      const isDir = Object.keys(node[k]).length > 0;
      lines.push(prefix + (last ? '└── ' : '├── ') + k + (isDir ? '/' : ''));
      if (isDir) rec(node[k], prefix + (last ? '    ' : '│   '));
    });
  };
  rec(root, '');
  return lines.join('\n');
}

function fenceFor(content) {
  const runs = content.match(/`{3,}/g) || [];
  const longest = runs.reduce((m, r) => Math.max(m, r.length), 2);
  return '`'.repeat(longest + 1);
}

function langOf(p) {
  const ext = path.extname(p).slice(1).toLowerCase();
  if (LANG_BY_EXT[ext]) return LANG_BY_EXT[ext];
  const base = path.basename(p).toLowerCase();
  if (base === 'dockerfile') return 'dockerfile';
  if (base === 'makefile') return 'makefile';
  return '';
}

function isBinary(buf) {
  const n = Math.min(buf.length, 8000);
  for (let i = 0; i < n; i++) if (buf[i] === 0) return true;
  return false;
}

async function buildContext(absFiles, title) {
  const cfg = vscode.workspace.getConfiguration('codeContext');
  const maxBytes = cfg.get('maxFileSizeKB', 200) * 1024;
  const entries = absFiles.map(f => ({ abs: f, rel: displayPath(f) }));
  const sections = [];
  const skipped = [];

  for (const e of entries) {
    let buf;
    try { buf = await fs.readFile(e.abs); } catch { skipped.push(`${e.rel} (erro ao ler)`); continue; }
    if (buf.length > maxBytes) { skipped.push(`${e.rel} (${Math.round(buf.length / 1024)} KB, acima do limite)`); continue; }
    if (isBinary(buf)) { skipped.push(`${e.rel} (binário)`); continue; }
    const text = buf.toString('utf8');
    const fence = fenceFor(text);
    sections.push(`### ${e.rel}\n${fence}${langOf(e.rel)}\n${text}${text.endsWith('\n') ? '' : '\n'}${fence}`);
  }

  const preamble = cfg.get('preamble', '').trim();
  let out = '';
  if (preamble) out += preamble + '\n\n';
  out += `# Contexto: ${title}\n\n`;
  out += `## Estrutura\n\`\`\`text\n${renderTree(entries.map(e => e.rel))}\n\`\`\`\n\n`;
  out += `## Arquivos (${sections.length})\n\n${sections.join('\n\n')}\n`;
  if (skipped.length) out += `\n## Conteúdo omitido\n${skipped.map(s => `- ${s}`).join('\n')}\n`;
  return { text: out, included: sections.length, skipped: skipped.length };
}

// ---------- saída ----------
function approxTokens(text) { return Math.round(text.length / 4); }
function tokStr(text) { const t = approxTokens(text); return t >= 1000 ? `~${Math.round(t / 1000)}k` : `~${t}`; }

async function deliver(text, info, extra = '') {
  lastOutput = text;
  await vscode.env.clipboard.writeText(text);
  const cfg = vscode.workspace.getConfiguration('codeContext');
  let msg = `Contexto gerado e copiado: ${info.included} arquivo(s), ${tokStr(text)} tokens.`;
  if (info.skipped) msg += ` ${info.skipped} omitido(s).`;
  if (extra) msg += ` ${extra}`;
  const big = approxTokens(text) > cfg.get('warnAboveTokens', 200000);
  if (big) msg += ' É grande para colar: melhor salvar como arquivo e anexar no chat.';
  const copy = 'Copiar';
  const save = 'Salvar como arquivo';
  const ai = `Enviar ao ${currentAI().label}`;
  // "Copiar" copia de novo (caso a área de transferência tenha sido sobrescrita) e mostra o aviso outra vez
  for (;;) {
    const pick = big
      ? await vscode.window.showWarningMessage(msg, copy, save, ai)
      : await vscode.window.showInformationMessage(msg, copy, save, ai);
    if (pick === save) { await saveLast(); return; }
    if (pick === ai) { await sendToAI(text); return; }
    if (pick !== copy) return;
    await vscode.env.clipboard.writeText(text);
    if (!msg.startsWith('Copiado de novo')) msg = msg.replace(/^Contexto gerado e copiado:/, 'Copiado de novo:');
  }
}

async function saveLast() {
  if (!lastOutput) { vscode.window.showInformationMessage('Nenhum contexto gerado ainda.'); return; }
  const folder = vscode.workspace.workspaceFolders?.[0]?.name || 'contexto';
  const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
  const defaultUri = vscode.Uri.file(path.join(os.homedir(), 'Downloads', `contexto-${folder}-${stamp}.md`));
  const uri = await vscode.window.showSaveDialog({ defaultUri, filters: { Markdown: ['md'], Texto: ['txt'] } });
  if (!uri) return;
  await fs.writeFile(uri.fsPath, lastOutput, 'utf8');
  const open = 'Abrir pasta';
  if (await vscode.window.showInformationMessage(`Salvo em ${uri.fsPath}. Anexe esse arquivo no chat da IA.`, open) === open) {
    await vscode.commands.executeCommand('revealFileInOS', uri);
  }
}

// Registro local (eventos desta janela); o painel junta com o registro da ponte
const localLog = [];
let localSeq = 0;
const logListeners = new Set();
function logLocal(level, msg) {
  localLog.push({ id: 'l' + (++localSeq), t: Date.now(), level, msg });
  if (localLog.length > 300) localLog.splice(0, localLog.length - 300);
  for (const fn of logListeners) { try { fn(); } catch { /* ignora */ } }
}

async function saveText(text) { lastOutput = text; await saveLast(); }

// ---------- envio à IA (via extensão do navegador) ----------
const sleep = ms => new Promise(r => setTimeout(r, ms));

// opts (vindos do painel): { target, question, mode, autoSend }. Sem opts, usa as configurações
// e pergunta a instrução numa caixa de entrada, como nos comandos.
async function sendToAI(text, opts = {}) {
  lastOutput = text;
  const cfg = vscode.workspace.getConfiguration('codeContext');
  const port = cfg.get('ai.port', 39517);
  const ai = opts.target && AI_TARGETS[opts.target] ? { id: opts.target, ...AI_TARGETS[opts.target] } : currentAI();
  let question = opts.question;
  if (question === undefined) {
    question = await vscode.window.showInputBox({
      title: `Enviar ao ${ai.label} (${tokStr(text)} tokens)`,
      prompt: 'Pergunta ou instrução (opcional). Enter envia, Esc cancela.',
      placeHolder: 'Ex.: explique como esse módulo funciona',
      ignoreFocusOut: true
    });
    if (question === undefined) return { ok: false, error: 'cancelado' };
  }

  let mode = opts.mode || cfg.get('ai.mode', 'auto');
  if (mode === 'auto') mode = approxTokens(text) > cfg.get('ai.fileAboveTokens', 30000) ? 'file' : 'text';
  const folder = vscode.workspace.workspaceFolders?.[0]?.name || 'contexto';
  const autoSend = opts.autoSend !== undefined ? !!opts.autoSend : cfg.get('ai.autoSend', false);
  const payload = { target: ai.id, text, question: question.trim(), mode, fileName: `contexto-${folder}.md`, autoSend };

  logLocal('info', `enviando ${tokStr(text)} tokens ao ${ai.label} (modo ${mode}${payload.question ? ', com pergunta' : ''}${autoSend ? ', envio automático' : ''})`);
  await bridge.ensure(port);
  let id;
  try {
    ({ id } = await bridge.request(port, 'POST', '/enqueue', payload));
  } catch (err) {
    logLocal('error', `não foi possível falar com a ponte local na porta ${port}: ${err.message}`);
    await vscode.env.clipboard.writeText(text);
    vscode.window.showErrorMessage(`Não foi possível usar a ponte local na porta ${port} (${err.message}). O contexto foi copiado para a área de transferência.`);
    return { ok: false, error: err.message };
  }

  const timeoutMs = cfg.get('ai.timeoutSeconds', 60) * 1000;
  const result = await vscode.window.withProgress({
    location: vscode.ProgressLocation.Notification, title: `Enviando ao ${ai.label}`, cancellable: true
  }, async (progress, token) => {
    const start = Date.now();
    let lastMsg = '';
    while (Date.now() - start < timeoutMs) {
      if (token.isCancellationRequested) {
        logLocal('warn', 'envio cancelado por você');
        await bridge.request(port, 'POST', '/cancel', { id }).catch(() => {});
        return { ok: false, error: 'cancelado' };
      }
      let st;
      try { st = await bridge.request(port, 'GET', `/status?id=${id}`); } catch { st = null; }
      if (st && st.state === 'done') return st.result;
      let msg;
      const connMs = (st && st.connectedMs) || 40000;
      const connected = st && st.extSeenAgo !== null && st.extSeenAgo < connMs;
      if (st && st.authFailAgo !== null && st.authFailAgo < 5000 && !connected) {
        msg = 'a extensão do navegador está com o código de pareamento errado (comando "Code Context: Copiar código de pareamento").';
      } else if (!connected) {
        msg = `aguardando uma aba do ${ai.site} com a extensão "${ai.browserExt}"…`;
      } else if (st.state === 'claimed') {
        msg = `extensão do navegador pegou o contexto; colando na aba do ${ai.label}…`;
      } else {
        msg = `aguardando a extensão do navegador pegar o contexto…`;
      }
      if (msg !== lastMsg) { progress.report({ message: msg }); logLocal('info', msg); lastMsg = msg; }
      await sleep(400);
    }
    logLocal('error', `tempo esgotado (${timeoutMs / 1000}s): nenhuma aba do ${ai.label} pegou o contexto`);
    await bridge.request(port, 'POST', '/cancel', { id }).catch(() => {});
    return { ok: false, error: 'tempo esgotado' };
  });

  if (result && result.ok) logLocal('info', `concluído: ${payload.autoSend ? 'enviado' : 'colado'} no ${ai.label}`);
  else if (result && result.error !== 'cancelado') logLocal('error', `não concluído: ${result.error}; contexto copiado para a área de transferência`);
  if (result && result.ok) {
    vscode.window.showInformationMessage(payload.autoSend ? `Enviado ao ${ai.label}.` : `Colado no ${ai.label}. Revise no navegador e aperte Enter.`);
  } else if (result && result.error !== 'cancelado') {
    await vscode.env.clipboard.writeText(question ? `${text}\n\n---\n\n${question}` : text);
    vscode.window.showWarningMessage(`Não foi possível colar no ${ai.label} (${result.error}). O contexto foi copiado: cole manualmente com Ctrl+V.`);
  }
  return result;
}

// ---------- construção a partir da seleção ----------
async function buildFromUris(uris, title) {
  const cfg = vscode.workspace.getConfiguration('codeContext');
  const maxFiles = cfg.get('maxFiles', 1500);
  let result;
  try {
    result = await vscode.window.withProgress({
      location: vscode.ProgressLocation.Notification,
      title: 'Montando contexto em Markdown',
      cancellable: true
    }, async (progress, token) => {
      const ctl = { token, maxFiles, onFile: n => { if (n % 200 === 0) progress.report({ message: `${n} arquivos encontrados…` }); } };
      const { files, skippedSecrets } = await collectFiles(uris, ctl);
      if (token.isCancellationRequested) throw new vscode.CancellationError();
      progress.report({ message: `lendo ${files.length} arquivos…` });
      const built = files.length ? await buildContext(files, title) : null;
      return { built, skippedSecrets };
    });
  } catch (err) {
    if (err instanceof TooManyFiles) {
      vscode.window.showWarningMessage(`Mais de ${maxFiles} arquivos: selecione uma pasta menor (ou aumente "codeContext.maxFiles" / adicione exclusões).`);
      return null;
    }
    if (err instanceof vscode.CancellationError) return null;
    throw err;
  }
  if (!result.built) { vscode.window.showWarningMessage('Nenhum arquivo para copiar (tudo ignorado?).'); return null; }
  return result;
}

function buildFromEditor() {
  const ed = vscode.window.activeTextEditor;
  if (!ed) { vscode.window.showWarningMessage('Nenhum editor aberto.'); return null; }
  const doc = ed.document;
  const rel = displayPath(doc.uri.fsPath);
  const sel = ed.selection;
  const text = sel.isEmpty ? doc.getText() : doc.getText(sel);
  const title = sel.isEmpty ? rel : `${rel} (linhas ${sel.start.line + 1}-${sel.end.line + 1})`;
  const fence = fenceFor(text);
  return `### ${title}\n${fence}${langOf(rel) || doc.languageId}\n${text}${text.endsWith('\n') ? '' : '\n'}${fence}\n`;
}

function selectedUris(uri, uris) { return uris && uris.length ? uris : uri ? [uri] : []; }
function titleFor(list) { return list.length === 1 ? displayPath(list[0].fsPath) : `${list.length} itens selecionados`; }
function workspaceTarget() {
  const folders = vscode.workspace.workspaceFolders;
  if (!folders?.length) { vscode.window.showWarningMessage('Abra uma pasta primeiro.'); return null; }
  return { uris: folders.map(f => f.uri), title: folders.map(f => f.name).join(', ') };
}
const secretsNote = r => r.skippedSecrets ? `${r.skippedSecrets} arquivo(s) sensível(is) ignorado(s).` : '';

// ---------- comandos ----------
function activate(context) {
  bridge = new Bridge(context);
  // Sobe o servidor logo, para a extensão do Chrome mostrar "conectado" (se a porta estiver livre)
  bridge.ensure(vscode.workspace.getConfiguration('codeContext').get('ai.port', 39517));
  context.subscriptions.push({ dispose: () => bridge.dispose() });

  const reg = (id, fn) => context.subscriptions.push(vscode.commands.registerCommand(id, fn));

  // Painel lateral com a interface de parâmetros
  const panel = new PanelProvider(context, {
    AI_TARGETS, buildFromUris, deliver, saveText, sendToAI, displayPath, bridge, approxTokens,
    collectFiles, isTooManyFiles: err => err instanceof TooManyFiles,
    localLog, logListeners, logLocal
  });
  context.subscriptions.push(vscode.window.registerWebviewViewProvider('codeContext.panel', panel, { webviewOptions: { retainContextWhenHidden: true } }));
  reg('codeContext.openPanel', () => vscode.commands.executeCommand('workbench.view.extension.codeContext'));
  reg('codeContext.addToPanel', async (uri, uris) => {
    const list = selectedUris(uri, uris);
    if (!list.length) return;
    panel.addUris(list);
    await vscode.commands.executeCommand('workbench.view.extension.codeContext');
  });

  reg('codeContext.copyResources', async (uri, uris) => {
    const list = selectedUris(uri, uris);
    if (!list.length) return vscode.commands.executeCommand('codeContext.copyWorkspace');
    const r = await buildFromUris(list, titleFor(list));
    if (r) await deliver(r.built.text, r.built, secretsNote(r));
  });
  reg('codeContext.copyWorkspace', async () => {
    const t = workspaceTarget(); if (!t) return;
    const r = await buildFromUris(t.uris, t.title);
    if (r) await deliver(r.built.text, r.built, secretsNote(r));
  });
  reg('codeContext.copyEditor', async () => {
    const out = buildFromEditor();
    if (out) await deliver(out, { included: 1, skipped: 0 });
  });
  reg('codeContext.saveLast', saveLast);

  reg('codeContext.sendResources', async (uri, uris) => {
    const list = selectedUris(uri, uris);
    if (!list.length) return vscode.commands.executeCommand('codeContext.sendWorkspace');
    const r = await buildFromUris(list, titleFor(list));
    if (r) await sendToAI(r.built.text);
  });
  reg('codeContext.sendWorkspace', async () => {
    const t = workspaceTarget(); if (!t) return;
    const r = await buildFromUris(t.uris, t.title);
    if (r) await sendToAI(r.built.text);
  });
  reg('codeContext.sendEditor', async () => {
    const out = buildFromEditor();
    if (out) await sendToAI(out);
  });
  reg('codeContext.selectAI', async () => {
    const cur = currentAI().id;
    const pick = await vscode.window.showQuickPick(
      Object.entries(AI_TARGETS).map(([id, t]) => ({ label: t.label, description: id === cur ? 'atual' : t.site, id })),
      { title: 'IA de destino do "Enviar para a IA"' });
    if (pick) await vscode.workspace.getConfiguration('codeContext').update('ai.target', pick.id, vscode.ConfigurationTarget.Global);
  });
  reg('codeContext.copyPairingCode', async () => {
    await vscode.env.clipboard.writeText(bridge.token());
    vscode.window.showInformationMessage('Código de pareamento copiado. Cole no popup da extensão "Code Context" no navegador.');
  });
}

function deactivate() { if (bridge) bridge.dispose(); }

module.exports = { activate, deactivate, _test: { globToRegExp, makeMatcher, renderTree, fenceFor } };
