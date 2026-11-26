'use strict';
const vscode = require('vscode');
const path = require('path');
const os = require('os');
const fs = require('fs/promises');
const { execFile } = require('child_process');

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
  const cfg = vscode.workspace.getConfiguration('mdContext');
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
  const cfg = vscode.workspace.getConfiguration('mdContext');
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

async function deliver(text, info, extra = '') {
  lastOutput = text;
  await vscode.env.clipboard.writeText(text);
  const cfg = vscode.workspace.getConfiguration('mdContext');
  const tokens = approxTokens(text);
  const tokStr = tokens >= 1000 ? `~${Math.round(tokens / 1000)}k` : `~${tokens}`;
  let msg = `Copiado: ${info.included} arquivo(s), ${tokStr} tokens.`;
  if (info.skipped) msg += ` ${info.skipped} omitido(s).`;
  if (extra) msg += ` ${extra}`;
  const big = tokens > cfg.get('warnAboveTokens', 200000);
  if (big) msg += ' É grande para colar: melhor salvar como arquivo e anexar no chat.';
  const copy = 'Copiar';
  const save = 'Salvar como arquivo';
  // "Copiar" copia de novo (caso a área de transferência tenha sido sobrescrita) e mostra o aviso outra vez
  for (;;) {
    const pick = big
      ? await vscode.window.showWarningMessage(msg, copy, save)
      : await vscode.window.showInformationMessage(msg, copy, save);
    if (pick === save) { await saveLast(); return; }
    if (pick !== copy) return;
    await vscode.env.clipboard.writeText(text);
    if (!msg.startsWith('Copiado de novo')) msg = msg.replace(/^Copiado:/, 'Copiado de novo:');
  }
}

async function saveLast() {
  if (!lastOutput) { vscode.window.showInformationMessage('Nada copiado ainda.'); return; }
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

// ---------- comandos ----------
async function copyUris(uris, title) {
  const cfg = vscode.workspace.getConfiguration('mdContext');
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
      vscode.window.showWarningMessage(`Mais de ${maxFiles} arquivos: selecione uma pasta menor (ou aumente "mdContext.maxFiles" / adicione exclusões).`);
      return;
    }
    if (err instanceof vscode.CancellationError) return;
    throw err;
  }
  // Fora do withProgress: a notificação final não pode segurar o indicador de progresso
  if (!result.built) { vscode.window.showWarningMessage('Nenhum arquivo para copiar (tudo ignorado?).'); return; }
  await deliver(result.built.text, result.built, result.skippedSecrets ? `${result.skippedSecrets} arquivo(s) sensível(is) ignorado(s).` : '');
}

function activate(context) {
  context.subscriptions.push(
    vscode.commands.registerCommand('mdContext.copyResources', async (uri, uris) => {
      const list = (uris && uris.length ? uris : uri ? [uri] : []);
      if (!list.length) return vscode.commands.executeCommand('mdContext.copyWorkspace');
      const title = list.length === 1 ? displayPath(list[0].fsPath) : `${list.length} itens selecionados`;
      await copyUris(list, title);
    }),

    vscode.commands.registerCommand('mdContext.copyWorkspace', async () => {
      const folders = vscode.workspace.workspaceFolders;
      if (!folders?.length) { vscode.window.showWarningMessage('Abra uma pasta primeiro.'); return; }
      await copyUris(folders.map(f => f.uri), folders.map(f => f.name).join(', '));
    }),

    vscode.commands.registerCommand('mdContext.copyEditor', async () => {
      const ed = vscode.window.activeTextEditor;
      if (!ed) { vscode.window.showWarningMessage('Nenhum editor aberto.'); return; }
      const doc = ed.document;
      const rel = displayPath(doc.uri.fsPath);
      const sel = ed.selection;
      let text, title;
      if (!sel.isEmpty) {
        text = doc.getText(sel);
        title = `${rel} (linhas ${sel.start.line + 1}-${sel.end.line + 1})`;
      } else {
        text = doc.getText();
        title = rel;
      }
      const fence = fenceFor(text);
      const out = `### ${title}\n${fence}${langOf(rel) || doc.languageId}\n${text}${text.endsWith('\n') ? '' : '\n'}${fence}\n`;
      await deliver(out, { included: 1, skipped: 0 });
    }),

    vscode.commands.registerCommand('mdContext.saveLast', saveLast)
  );
}

function deactivate() {}

module.exports = { activate, deactivate, _test: { globToRegExp, makeMatcher, renderTree, fenceFor } };
