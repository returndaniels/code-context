'use strict';
// Painel lateral (webview) do Code Context: escolher itens, pergunta, IA e parâmetros.
// Usa as mesmas funções dos comandos; nada aqui substitui os comandos existentes.
const vscode = require('vscode');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

// Parâmetros editáveis na seção "Configurações" do painel
const SETTINGS = [
  { key: 'ai.target', label: 'IA usada', type: 'select', options: 'targets',
    help: 'Para onde vai o "Colar/Enviar". Por enquanto só o Gemini; outras IAs entram com novas extensões de navegador.' },
  { key: 'ai.mode', label: 'Como enviar', type: 'select', options: [
    { value: 'auto', label: 'Automático (texto se pequeno, arquivo .md se grande)' },
    { value: 'text', label: 'Colar como texto' },
    { value: 'file', label: 'Anexar como arquivo .md' }] },
  { key: 'ai.autoSend', label: 'Enviar a mensagem automaticamente (senão só cola)', type: 'bool' },
  { key: 'exclude', label: 'Padrões ignorados', type: 'lines', help: 'Um padrão glob por linha. Além do .gitignore.' },
  { key: 'excludeSecrets', label: 'Ignorar arquivos sensíveis (.env, chaves, credenciais)', type: 'bool' },
  { key: 'respectGitignore', label: 'Respeitar o .gitignore', type: 'bool' },
  { key: 'maxFileSizeKB', label: 'Tamanho máximo por arquivo (KB)', type: 'number', min: 1 },
  { key: 'maxFiles', label: 'Máximo de arquivos por contexto', type: 'number', min: 1 },
  { key: 'warnAboveTokens', label: 'Avisar acima de (tokens)', type: 'number', min: 0 },
  { key: 'preamble', label: 'Texto fixo no topo do contexto', type: 'text', help: 'Ex.: instruções que você sempre manda para a IA.' },
  { key: 'ai.fileAboveTokens', label: 'No modo automático, anexar como arquivo acima de (tokens)', type: 'number', min: 0 },
  { key: 'ai.timeoutSeconds', label: 'Tempo de espera pela aba da IA (segundos)', type: 'number', min: 5 },
  { key: 'ai.port', label: 'Porta da ponte local', type: 'number', min: 1024, max: 65535, help: 'A mesma configurada no popup da extensão do navegador.' }
];

class PanelProvider {
  constructor(context, api) {
    this.context = context;
    this.api = api;           // { AI_TARGETS, buildFromUris, deliver, saveText, sendToAI, displayPath, bridge, approxTokens }
    this.view = null;
    this.items = context.workspaceState.get('codeContext.panelItems', []);
    this.lastStats = null;
    this.busy = null;
    // Registro: eventos da ponte (buscados por /log) + eventos locais desta janela
    this.serverLog = [];
    this.serverId = null;
    this.serverSeq = 0;
    this.logClearedAt = 0;
    this.logSig = '';
    this.prevStatus = null;
    api.logListeners.add(() => this.pushLog());
  }

  cfg() { return vscode.workspace.getConfiguration('codeContext'); }

  resolveWebviewView(view) {
    this.view = view;
    view.webview.options = { enableScripts: true };
    view.webview.html = this.html();
    view.webview.onDidReceiveMessage(m => this.onMessage(m).catch(err => {
      this.busy = null;
      vscode.window.showErrorMessage(`Code Context: ${err.message}`);
      this.pushState();
    }));
    // A cada 1s com o painel visível: status da conexão + novos eventos do registro
    const timer = setInterval(() => { if (view.visible) this.pushStatus(); }, 1000);
    const sub = vscode.workspace.onDidChangeConfiguration(e => { if (e.affectsConfiguration('codeContext')) this.pushState(); });
    view.onDidDispose(() => { clearInterval(timer); sub.dispose(); this.view = null; });
  }

  // ---------- itens ----------
  addUris(uris) {
    for (const u of uris) if (!this.items.includes(u.fsPath)) this.items.push(u.fsPath);
    this.persistItems();
  }
  persistItems() {
    this.context.workspaceState.update('codeContext.panelItems', this.items);
    this.pushState();
  }
  targetUris() {
    if (this.items.length) {
      const uris = this.items.map(p => vscode.Uri.file(p));
      const title = uris.length === 1 ? this.api.displayPath(uris[0].fsPath) : `${uris.length} itens selecionados`;
      return { uris, title };
    }
    const folders = vscode.workspace.workspaceFolders;
    if (!folders?.length) throw new Error('adicione arquivos/pastas ou abra uma pasta no VSCode.');
    return { uris: folders.map(f => f.uri), title: folders.map(f => f.name).join(', ') };
  }

  async build() {
    const t = this.targetUris();
    const r = await this.api.buildFromUris(t.uris, t.title);
    if (!r) return null;
    this.lastStats = {
      files: r.built.included, skipped: r.built.skipped, secrets: r.skippedSecrets || 0,
      tokens: this.api.approxTokens(r.built.text), at: new Date().toLocaleTimeString()
    };
    return r;
  }

  // ---------- mensagens do webview ----------
  async onMessage(m) {
    switch (m.type) {
      case 'ready': this.logSig = ''; return this.pushState();

      case 'addFiles':
      case 'addFolders': {
        const files = m.type === 'addFiles';
        const picked = await vscode.window.showOpenDialog({
          canSelectFiles: files, canSelectFolders: !files, canSelectMany: true,
          defaultUri: vscode.workspace.workspaceFolders?.[0]?.uri,
          openLabel: files ? 'Adicionar arquivos' : 'Adicionar pastas'
        });
        if (picked) this.addUris(picked);
        return;
      }
      case 'addActive': {
        const ed = vscode.window.activeTextEditor;
        if (!ed || ed.document.uri.scheme !== 'file') { vscode.window.showWarningMessage('Nenhum arquivo aberto no editor.'); return; }
        return this.addUris([ed.document.uri]);
      }
      case 'remove': this.items.splice(m.index, 1); return this.persistItems();

      case 'listTree': {
        // Mostra exatamente os arquivos que entrariam no contexto (exclusões e .gitignore aplicados)
        const root = m.path;
        const maxFiles = this.cfg().get('maxFiles', 1500);
        let files = [], error = null;
        try {
          ({ files } = await this.api.collectFiles([vscode.Uri.file(root)], { maxFiles }));
        } catch (err) {
          error = this.api.isTooManyFiles(err) ? `mais de ${maxFiles} arquivos (limite em Configurações)` : err.message;
        }
        const rel = files.map(f => path.relative(root, f).split(path.sep).join('/')).filter(Boolean);
        return this.post({ type: 'tree', path: root, files: rel, error });
      }
      case 'openFile': {
        const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(m.path));
        return vscode.window.showTextDocument(doc, { preview: true });
      }
      case 'clear': this.items = []; return this.persistItems();

      case 'generate':
      case 'saveFile':
      case 'send': {
        if (this.busy) return;
        this.busy = m.type;
        this.pushState();
        const r = await this.build();
        this.busy = null;
        this.pushState();
        if (!r) return;
        const note = r.skippedSecrets ? `${r.skippedSecrets} arquivo(s) sensível(is) ignorado(s).` : '';
        if (m.type === 'generate') { this.api.deliver(r.built.text, r.built, note); return; }
        if (m.type === 'saveFile') { await this.api.saveText(r.built.text); return; }
        this.busy = 'sending';
        this.pushState();
        const result = await this.api.sendToAI(r.built.text, {
          target: m.target, mode: m.mode, autoSend: !!m.autoSend, question: m.question || ''
        });
        this.busy = null;
        this.post({ type: 'sent', ok: !!(result && result.ok), error: result && result.error });
        return this.pushState();
      }

      case 'setOption': {
        // IA, modo e envio automático: salvos na hora, valem também para os comandos
        await this.cfg().update(m.key, m.value, vscode.ConfigurationTarget.Global);
        return;
      }

      case 'saveSettings': {
        const target = m.scope === 'workspace' && vscode.workspace.workspaceFolders?.length
          ? vscode.ConfigurationTarget.Workspace : vscode.ConfigurationTarget.Global;
        const cfg = this.cfg();
        for (const s of SETTINGS) {
          if (!(s.key in m.values)) continue;
          let v = m.values[s.key];
          if (s.type === 'number') { v = Number(v); if (!Number.isFinite(v)) continue; }
          if (s.type === 'lines') v = String(v).split('\n').map(x => x.trim()).filter(Boolean);
          await cfg.update(s.key, v, target);
        }
        this.post({ type: 'saved' });
        this.post({ type: 'treeInvalidate' });
        return this.pushState();
      }
      case 'resetSettings': {
        const cfg = this.cfg();
        for (const s of SETTINGS) {
          await cfg.update(s.key, undefined, vscode.ConfigurationTarget.Global);
          if (vscode.workspace.workspaceFolders?.length) await cfg.update(s.key, undefined, vscode.ConfigurationTarget.Workspace);
        }
        this.post({ type: 'saved', reset: true });
        this.post({ type: 'treeInvalidate' });
        return this.pushState();
      }

      case 'copyPairing': return vscode.commands.executeCommand('codeContext.copyPairingCode');
      case 'clearLog': this.logClearedAt = Date.now(); this.logSig = ''; return this.pushLog();
      case 'copyLog': {
        const lines = this.mergedLog().map(e => `${new Date(e.t).toLocaleTimeString()} [${e.level}] ${e.msg}`);
        await vscode.env.clipboard.writeText(lines.join('\n') || '(registro vazio)');
        vscode.window.showInformationMessage('Registro de conexão copiado.');
        return;
      }
      case 'openSettingsJson': return vscode.commands.executeCommand('workbench.action.openSettings', 'codeContext');
    }
  }

  // ---------- estado para o webview ----------
  post(msg) { if (this.view) this.view.webview.postMessage(msg); }

  pushState() {
    if (!this.view) return;
    const cfg = this.cfg();
    const values = {};
    for (const s of SETTINGS) values[s.key] = cfg.get(s.key);
    this.post({
      type: 'state',
      items: this.items.map(p => {
        let isDir = false, missing = false;
        try { isDir = fs.statSync(p).isDirectory(); } catch { missing = true; }
        return { path: p, label: this.api.displayPath(p) || p, isDir, missing };
      }),
      workspace: (vscode.workspace.workspaceFolders || []).map(f => f.name).join(', '),
      targets: Object.entries(this.api.AI_TARGETS).map(([id, t]) => ({ id, label: t.label, site: t.site, browserExt: t.browserExt })),
      options: { target: cfg.get('ai.target', 'gemini'), mode: cfg.get('ai.mode', 'auto'), autoSend: cfg.get('ai.autoSend', false) },
      settings: SETTINGS, values,
      stats: this.lastStats,
      busy: this.busy
    });
    this.pushStatus();
  }

  async pushStatus() {
    if (!this.view || this.statusInFlight) return;   // evita buscas sobrepostas (registro duplicado)
    this.statusInFlight = true;
    try { await this.pushStatusNow(); } finally { this.statusInFlight = false; }
  }

  async pushStatusNow() {
    const port = this.cfg().get('ai.port', 39517);
    let status;
    try {
      await this.api.bridge.ensure(port);
      const h = await this.api.bridge.request(port, 'GET', '/health');
      status = { bridge: true, seen: h.extSeenAgo || {}, authFailAgo: h.authFailAgo, connectedMs: h.connectedMs || 40000 };
      await this.fetchServerLog(port);
    } catch (err) {
      status = { bridge: false, seen: {}, authFailAgo: null, error: err.message };
    }
    this.logTransitions(status);
    this.post({ type: 'status', status });
    this.pushLog();
  }

  async fetchServerLog(port) {
    const r = await this.api.bridge.request(port, 'GET', `/log?since=${this.serverSeq}`);
    if (r.serverId !== this.serverId) {
      // A ponte mudou (outra janela assumiu ou reiniciou): recomeça a contagem, mantém o histórico
      if (this.serverId) this.api.logLocal('warn', 'a ponte local foi reiniciada ou passou para outra janela do VSCode');
      this.serverId = r.serverId; this.serverSeq = 0;
      const full = await this.api.bridge.request(port, 'GET', '/log?since=0');
      r.entries = full.entries;
    }
    for (const e of r.entries) {
      if (e.seq <= this.serverSeq && this.serverLog.some(x => x.id === `${this.serverId}:${e.seq}`)) continue;
      this.serverLog.push({ id: `${this.serverId}:${e.seq}`, t: e.t, level: e.level, msg: e.msg });
      this.serverSeq = Math.max(this.serverSeq, e.seq);
    }
    if (this.serverLog.length > 300) this.serverLog.splice(0, this.serverLog.length - 300);
  }

  // Eventos que só o painel percebe: ponte caiu/voltou, aba do navegador sumiu
  logTransitions(status) {
    const prev = this.prevStatus;
    this.prevStatus = status;
    if (!prev) return;
    if (prev.bridge && !status.bridge) this.api.logLocal('error', `ponte local indisponível: ${status.error || 'sem resposta'}`);
    if (!prev.bridge && status.bridge) this.api.logLocal('info', 'ponte local respondendo de novo');
    const target = this.cfg().get('ai.target', 'gemini');
    const lim = status.connectedMs || 40000;
    const was = prev.seen[target], now = status.seen[target];
    const wasOn = was !== undefined && was !== null && was < lim, isOn = now !== undefined && now !== null && now < lim;
    if (!wasOn && isOn && prev.bridge) this.api.logLocal('info', `extensão do navegador (${target}) conectada e aguardando contexto`);
    if (wasOn && !isOn) {
      this.api.logLocal('warn', `extensão do navegador (${target}) sem contato há mais de ${Math.round(lim / 1000)}s: Chrome fechado ou extensão desativada/recarregada?`);
    }
  }

  mergedLog() {
    return [...this.serverLog, ...this.api.localLog]
      .filter(e => e.t > this.logClearedAt)
      .sort((a, b) => a.t - b.t)
      .slice(-200);
  }

  pushLog() {
    if (!this.view) return;
    const entries = this.mergedLog();
    const sig = entries.length + ':' + (entries.length ? entries[entries.length - 1].id : '');
    if (sig === this.logSig) return;
    this.logSig = sig;
    this.post({ type: 'log', entries });
  }

  html() {
    const nonce = crypto.randomBytes(16).toString('base64');
    return /* html */ `<!DOCTYPE html>
<html lang="pt-BR">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}';">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<style nonce="${nonce}">
  body { padding: 0 12px 16px; color: var(--vscode-foreground); font-family: var(--vscode-font-family); font-size: var(--vscode-font-size); }
  h2 { font-size: 11px; text-transform: uppercase; letter-spacing: .04em; margin: 16px 0 6px; color: var(--vscode-descriptionForeground); font-weight: 600; }
  details > summary { cursor: pointer; font-size: 11px; text-transform: uppercase; letter-spacing: .04em; margin: 16px 0 6px; color: var(--vscode-descriptionForeground); font-weight: 600; }
  label { display: block; margin: 8px 0 3px; }
  .help { color: var(--vscode-descriptionForeground); font-size: 11px; margin-top: 2px; }
  input[type=text], input[type=number], textarea, select {
    width: 100%; box-sizing: border-box; padding: 4px 6px; font: inherit;
    color: var(--vscode-input-foreground); background: var(--vscode-input-background);
    border: 1px solid var(--vscode-input-border, transparent); border-radius: 2px;
  }
  textarea { resize: vertical; min-height: 54px; font-family: var(--vscode-editor-font-family); }
  input:focus, textarea:focus, select:focus { outline: 1px solid var(--vscode-focusBorder); outline-offset: -1px; }
  .check { display: flex; align-items: flex-start; gap: 6px; margin: 8px 0; }
  .check input { margin: 2px 0 0; }
  .check label { margin: 0; }
  button {
    font: inherit; padding: 5px 10px; border: 0; border-radius: 2px; cursor: pointer;
    color: var(--vscode-button-foreground); background: var(--vscode-button-background);
  }
  button:hover { background: var(--vscode-button-hoverBackground); }
  button.secondary { color: var(--vscode-button-secondaryForeground); background: var(--vscode-button-secondaryBackground); }
  button.secondary:hover { background: var(--vscode-button-secondaryHoverBackground); }
  button:disabled { opacity: .5; cursor: default; }
  button.link { background: none; color: var(--vscode-textLink-foreground); padding: 0; }
  button.outline {
    background: transparent; color: var(--vscode-textLink-foreground);
    border: 1px solid var(--vscode-textLink-foreground); padding: 3px 10px;
    transition: background-color .12s, color .12s;
  }
  button.outline:hover { background: var(--vscode-textLink-foreground); color: var(--vscode-editor-background); }
  button.outline:active { opacity: .85; }
  button.outline:focus-visible { outline: 1px solid var(--vscode-focusBorder); outline-offset: 2px; }
  .row { display: flex; gap: 6px; flex-wrap: wrap; margin-top: 6px; }
  .row > button { flex: 1 1 auto; }
  .full { width: 100%; margin-top: 6px; }
  ul.items { list-style: none; margin: 6px 0 0; padding: 0; max-height: 360px; overflow: auto; }
  ul.items ul { list-style: none; margin: 0; padding: 0 0 0 14px; }
  .itemrow { display: flex; align-items: center; gap: 4px; padding: 1px 4px; border-radius: 2px; }
  .itemrow:hover { background: var(--vscode-list-hoverBackground); }
  .itemrow .kind { flex: none; width: 14px; text-align: center; color: var(--vscode-descriptionForeground); }
  .itemrow .kind.toggle { cursor: pointer; }
  .itemrow .kind.toggle:hover { color: var(--vscode-foreground); }
  .itemrow .name { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--vscode-foreground); }
  .itemrow .name.clickable { cursor: pointer; }
  .itemrow .name.file { color: var(--vscode-foreground); opacity: .9; }
  .itemrow .count { flex: none; font-size: 11px; color: var(--vscode-descriptionForeground); }
  .itemrow.missing .name { text-decoration: line-through; color: var(--vscode-descriptionForeground); }
  .itemrow button { flex: none; background: none; color: var(--vscode-descriptionForeground); padding: 0 4px; }
  .itemrow button:hover { color: var(--vscode-errorForeground); background: none; }
  .treeinfo { padding: 1px 4px 1px 22px; font-size: 11px; color: var(--vscode-descriptionForeground); font-style: italic; }
  .empty { color: var(--vscode-descriptionForeground); font-style: italic; margin-top: 6px; }
  .status { display: flex; align-items: center; gap: 6px; margin-top: 8px; font-size: 12px; }
  .dot { width: 8px; height: 8px; border-radius: 50%; background: var(--vscode-descriptionForeground); flex: none; }
  .dot.ok { background: var(--vscode-testing-iconPassed, #3fb950); }
  .dot.bad { background: var(--vscode-errorForeground); }
  .stats { margin-top: 8px; font-size: 12px; color: var(--vscode-descriptionForeground); }
  .msg { margin-top: 6px; font-size: 12px; min-height: 1em; }
  #log { margin-top: 6px; max-height: 240px; overflow: auto; padding: 4px 6px; border-radius: 2px;
    background: var(--vscode-textCodeBlock-background, rgba(127,127,127,.1));
    font-family: var(--vscode-editor-font-family); font-size: 11px; line-height: 1.5; }
  #log .ln { display: flex; gap: 6px; white-space: pre-wrap; word-break: break-word; }
  #log .ln .tm { flex: none; color: var(--vscode-descriptionForeground); }
  #log .ln.warn .tx { color: var(--vscode-editorWarning-foreground, #cca700); }
  #log .ln.error .tx { color: var(--vscode-errorForeground); }
  #log .ln.debug .tx { color: var(--vscode-descriptionForeground); }
  #log .none { color: var(--vscode-descriptionForeground); font-style: italic; }
  .badge { display: inline-block; min-width: 14px; padding: 0 5px; margin-left: 4px; border-radius: 8px; text-align: center;
    font-size: 10px; text-transform: none; letter-spacing: 0;
    background: var(--vscode-badge-background); color: var(--vscode-badge-foreground); }
  .badge.err { background: var(--vscode-errorForeground); color: var(--vscode-editor-background); }
  .msg.ok { color: var(--vscode-testing-iconPassed, #3fb950); }
  .msg.bad { color: var(--vscode-errorForeground); }
</style>
</head>
<body>
  <h2>1. O que incluir</h2>
  <div class="row">
    <button class="secondary" data-cmd="addFiles">+ Arquivos</button>
    <button class="secondary" data-cmd="addFolders">+ Pastas</button>
    <button class="secondary" data-cmd="addActive">+ Arquivo aberto</button>
  </div>
  <ul class="items" id="items"></ul>
  <div class="empty" id="empty"></div>
  <div class="row" id="clearRow"><button class="link" data-cmd="clear">Limpar lista</button></div>

  <h2>2. Pergunta para a IA</h2>
  <textarea id="question" rows="3" placeholder="Opcional. Ex.: explique como esse módulo funciona"></textarea>

  <h2>3. Destino</h2>
  <label for="target">IA</label>
  <select id="target"></select>
  <label for="mode">Como enviar</label>
  <select id="mode">
    <option value="auto">Automático (texto se pequeno, arquivo .md se grande)</option>
    <option value="text">Colar como texto</option>
    <option value="file">Anexar como arquivo .md</option>
  </select>
  <div class="check"><input type="checkbox" id="autoSend"><label for="autoSend">Enviar a mensagem automaticamente (senão só cola e você aperta Enter)</label></div>
  <div class="status"><span class="dot" id="dot"></span><span id="statusText">…</span></div>
  <div class="row" id="pairRow"><button class="outline" data-cmd="copyPairing">Copiar código de pareamento</button></div>

  <button class="full" id="send">Enviar</button>
  <div class="row">
    <button class="secondary" id="generate">Gerar contexto de código</button>
    <button class="secondary" id="saveFile">Salvar como arquivo</button>
  </div>
  <div class="msg" id="msg"></div>
  <div class="stats" id="stats"></div>

  <details id="logBox">
    <summary>Registro de conexão <span class="badge" id="logBadge" hidden></span></summary>
    <div id="log"><div class="none">Nada registrado ainda.</div></div>
    <div class="row">
      <button class="secondary" id="copyLog">Copiar registro</button>
      <button class="secondary" id="clearLog">Limpar</button>
    </div>
  </details>

  <details id="settingsBox">
    <summary>Configurações</summary>
    <div id="settings"></div>
    <label for="scope">Salvar em</label>
    <select id="scope">
      <option value="global">Usuário (todos os projetos)</option>
      <option value="workspace">Só neste workspace</option>
    </select>
    <div class="row">
      <button id="saveSettings">Salvar configurações</button>
      <button class="secondary" id="resetSettings">Restaurar padrões</button>
    </div>
    <div class="msg" id="settingsMsg"></div>
    <div class="row"><button class="link" data-cmd="openSettingsJson">Abrir nas configurações do VSCode</button></div>
  </details>

<script nonce="${nonce}">
  const vscode = acquireVsCodeApi();
  const $ = id => document.getElementById(id);
  const saved = vscode.getState() || {};
  let state = null, status = null, settingsDirty = false;

  $('question').value = saved.question || '';
  $('settingsBox').open = !!saved.settingsOpen;
  $('logBox').open = !!saved.logOpen;
  $('logBox').addEventListener('toggle', () => { persist(); if ($('logBox').open) { seenErrors = errorCount; renderBadge(); scrollLogEnd(); } });
  $('copyLog').addEventListener('click', () => vscode.postMessage({ type: 'copyLog' }));
  $('clearLog').addEventListener('click', () => vscode.postMessage({ type: 'clearLog' }));
  let errorCount = 0, seenErrors = 0, logCount = 0;
  function scrollLogEnd() { $('log').scrollTop = $('log').scrollHeight; }
  function renderBadge() {
    const b = $('logBadge');
    const unseen = errorCount - seenErrors;
    if ($('logBox').open || (!unseen && !logCount)) { b.hidden = true; return; }
    b.hidden = false;
    b.textContent = unseen > 0 ? unseen + (unseen === 1 ? ' erro' : ' erros') : String(logCount);
    b.className = 'badge' + (unseen > 0 ? ' err' : '');
  }
  function renderLog(entries) {
    const box = $('log');
    const atEnd = box.scrollHeight - box.scrollTop - box.clientHeight < 20;
    box.innerHTML = '';
    if (!entries.length) { box.innerHTML = '<div class="none">Nada registrado ainda.</div>'; }
    for (const e of entries) {
      const ln = document.createElement('div'); ln.className = 'ln ' + e.level;
      const tm = document.createElement('span'); tm.className = 'tm'; tm.textContent = new Date(e.t).toLocaleTimeString();
      const tx = document.createElement('span'); tx.className = 'tx'; tx.textContent = e.msg;
      ln.append(tm, tx); box.append(ln);
    }
    logCount = entries.length;
    errorCount = entries.filter(e => e.level === 'error').length;
    if ($('logBox').open) seenErrors = errorCount;
    if (seenErrors > errorCount) seenErrors = errorCount;   // registro limpo
    renderBadge();
    if (atEnd) scrollLogEnd();
  }
  $('question').addEventListener('input', () => persist());
  $('settingsBox').addEventListener('toggle', () => persist());
  function persist() { vscode.setState({ ...(vscode.getState() || {}), question: $('question').value, settingsOpen: $('settingsBox').open, logOpen: $('logBox').open }); }

  document.querySelectorAll('[data-cmd]').forEach(b => b.addEventListener('click', () => vscode.postMessage({ type: b.dataset.cmd })));

  $('target').addEventListener('change', () => { vscode.postMessage({ type: 'setOption', key: 'ai.target', value: $('target').value }); renderStatus(); renderButtons(); });
  $('mode').addEventListener('change', () => vscode.postMessage({ type: 'setOption', key: 'ai.mode', value: $('mode').value }));
  $('autoSend').addEventListener('change', () => { vscode.postMessage({ type: 'setOption', key: 'ai.autoSend', value: $('autoSend').checked }); renderButtons(); });

  $('generate').addEventListener('click', () => { msg(''); vscode.postMessage({ type: 'generate' }); });
  $('saveFile').addEventListener('click', () => { msg(''); vscode.postMessage({ type: 'saveFile' }); });
  $('send').addEventListener('click', () => {
    msg('');
    if (!$('logBox').open) { $('logBox').open = true; }
    vscode.postMessage({ type: 'send', target: $('target').value, mode: $('mode').value, autoSend: $('autoSend').checked, question: $('question').value });
  });

  $('saveSettings').addEventListener('click', () => {
    const values = {};
    for (const s of state.settings) {
      const el = $('set-' + s.key);
      values[s.key] = s.type === 'bool' ? el.checked : el.value;
    }
    vscode.postMessage({ type: 'saveSettings', values, scope: $('scope').value });
  });
  $('resetSettings').addEventListener('click', () => vscode.postMessage({ type: 'resetSettings' }));

  function msg(text, ok) { $('msg').textContent = text; $('msg').className = 'msg' + (text ? (ok ? ' ok' : ' bad') : ''); }
  function currentTarget() { return (state.targets.find(t => t.id === $('target').value) || state.targets[0]); }

  // Árvores: cache por item (lista de caminhos relativos) e pastas abertas
  const trees = {};              // path do item -> { files, error } | 'loading'
  const openSet = new Set(saved.open || []);   // chaves "itemPath::subpasta" (subpasta '' = o próprio item)
  function persistOpen() { vscode.setState({ ...(vscode.getState() || {}), open: [...openSet] }); }

  function nest(files) {
    const root = { dirs: {}, files: [], count: 0 };
    for (const f of files) {
      const parts = f.split('/');
      let node = root; node.count++;
      for (let i = 0; i < parts.length - 1; i++) {
        node = node.dirs[parts[i]] = node.dirs[parts[i]] || { dirs: {}, files: [], count: 0 };
        node.count++;
      }
      node.files.push(parts[parts.length - 1]);
    }
    return root;
  }

  function row({ kind, toggle, label, title, count, missing, onName, onRemove }) {
    const div = document.createElement('div'); div.className = 'itemrow' + (missing ? ' missing' : '');
    const k = document.createElement('span'); k.className = 'kind' + (toggle ? ' toggle' : ''); k.textContent = kind;
    if (toggle) { k.title = 'Mostrar/ocultar arquivos'; k.addEventListener('click', toggle); }
    const n = document.createElement('span'); n.className = 'name' + (onName ? ' clickable' : ''); n.textContent = label; n.title = title || label;
    if (onName) n.addEventListener('click', onName);
    div.append(k, n);
    if (count !== undefined) { const c = document.createElement('span'); c.className = 'count'; c.textContent = count; div.append(c); }
    if (onRemove) {
      const rm = document.createElement('button'); rm.textContent = '✕'; rm.title = 'Remover da lista';
      rm.addEventListener('click', onRemove); div.append(rm);
    }
    return div;
  }

  // Junta caminho do item + caminho relativo usando o separador do sistema (Windows usa barra invertida)
  function joinPath(base, rel) { const sep = base.includes(String.fromCharCode(92)) ? String.fromCharCode(92) : '/'; return base + sep + rel.split('/').join(sep); }

  function renderNode(ul, node, itemPath, prefix) {
    for (const name of Object.keys(node.dirs).sort((a, b) => a.localeCompare(b))) {
      const sub = node.dirs[name];
      const rel = prefix ? prefix + '/' + name : name;
      const key = itemPath + '::' + rel;
      const isOpen = openSet.has(key);
      const li = document.createElement('li');
      const toggle = () => { isOpen ? openSet.delete(key) : openSet.add(key); persistOpen(); renderItems(); };
      li.append(row({ kind: isOpen ? '▾' : '▸', toggle, label: name + '/', title: rel, count: sub.count, onName: toggle }));
      if (isOpen) { const child = document.createElement('ul'); renderNode(child, sub, itemPath, rel); li.append(child); }
      ul.append(li);
    }
    for (const f of node.files.sort((a, b) => a.localeCompare(b))) {
      const rel = prefix ? prefix + '/' + f : f;
      const li = document.createElement('li');
      const full = joinPath(itemPath, rel);
      li.append(row({ kind: '·', label: f, title: full, onName: () => vscode.postMessage({ type: 'openFile', path: full }) }));
      ul.append(li);
    }
  }

  function renderItems() {
    const ul = $('items'); ul.innerHTML = '';
    state.items.forEach((it, i) => {
      const li = document.createElement('li');
      const key = it.path + '::';
      const isOpen = it.isDir && openSet.has(key);
      const tree = trees[it.path];
      const toggle = it.isDir ? () => {
        if (openSet.has(key)) openSet.delete(key); else { openSet.add(key); if (!trees[it.path]) loadTree(it.path); }
        persistOpen(); renderItems();
      } : null;
      const count = tree && tree !== 'loading' && !tree.error ? tree.files.length : undefined;
      li.append(row({
        kind: it.isDir ? (isOpen ? '▾' : '▸') : '·', toggle,
        label: it.label + (it.isDir ? '/' : ''),
        title: it.path + (it.missing ? ' (não encontrado)' : ''),
        count, missing: it.missing,
        onName: it.isDir ? toggle : (it.missing ? null : () => vscode.postMessage({ type: 'openFile', path: it.path })),
        onRemove: () => vscode.postMessage({ type: 'remove', index: i })
      }));
      if (isOpen) {
        if (!tree || tree === 'loading') {
          const info = document.createElement('div'); info.className = 'treeinfo'; info.textContent = 'carregando…'; li.append(info);
        } else if (tree.error) {
          const info = document.createElement('div'); info.className = 'treeinfo'; info.textContent = tree.error; li.append(info);
        } else if (!tree.files.length) {
          const info = document.createElement('div'); info.className = 'treeinfo'; info.textContent = 'nenhum arquivo entra no contexto (tudo ignorado)'; li.append(info);
        } else {
          const child = document.createElement('ul'); renderNode(child, nest(tree.files), it.path, ''); li.append(child);
        }
      }
      ul.append(li);
    });
    $('empty').textContent = state.items.length ? '' :
      (state.workspace ? 'Lista vazia: será usado o workspace inteiro (' + state.workspace + ').' : 'Adicione arquivos ou pastas.');
    $('clearRow').style.display = state.items.length ? '' : 'none';
  }

  function loadTree(p) { trees[p] = 'loading'; vscode.postMessage({ type: 'listTree', path: p }); }

  function renderOptions() {
    const sel = $('target');
    sel.innerHTML = '';
    for (const t of state.targets) { const o = document.createElement('option'); o.value = t.id; o.textContent = t.label + ' (' + t.site + ')'; sel.append(o); }
    sel.value = state.options.target;
    $('mode').value = state.options.mode;
    $('autoSend').checked = !!state.options.autoSend;
  }

  function renderSettings() {
    if (settingsDirty) return;   // não sobrescreve o que a pessoa está digitando
    const box = $('settings'); box.innerHTML = '';
    for (const s of state.settings) {
      const v = state.values[s.key];
      const id = 'set-' + s.key;
      let wrap;
      if (s.type === 'select') {
        wrap = document.createElement('div');
        const lab = document.createElement('label'); lab.htmlFor = id; lab.textContent = s.label;
        const sel = document.createElement('select'); sel.id = id;
        const opts = s.options === 'targets'
          ? state.targets.map(t => ({ value: t.id, label: t.label + ' (' + t.site + ')' }))
          : s.options;
        for (const o of opts) { const op = document.createElement('option'); op.value = o.value; op.textContent = o.label; sel.append(op); }
        sel.value = v;
        wrap.append(lab, sel);
        if (s.help) { const h = document.createElement('div'); h.className = 'help'; h.textContent = s.help; wrap.append(h); }
        box.append(wrap);
        continue;
      }
      if (s.type === 'bool') {
        wrap = document.createElement('div'); wrap.className = 'check';
        const inp = document.createElement('input'); inp.type = 'checkbox'; inp.id = id; inp.checked = !!v;
        const lab = document.createElement('label'); lab.htmlFor = id; lab.textContent = s.label;
        wrap.append(inp, lab);
      } else {
        wrap = document.createElement('div');
        const lab = document.createElement('label'); lab.htmlFor = id; lab.textContent = s.label;
        let inp;
        if (s.type === 'lines' || s.type === 'text') {
          inp = document.createElement('textarea'); inp.rows = s.type === 'lines' ? 6 : 3;
          inp.value = s.type === 'lines' ? (v || []).join('\\n') : (v || '');
        } else {
          inp = document.createElement('input'); inp.type = 'number';
          if (s.min !== undefined) inp.min = s.min; if (s.max !== undefined) inp.max = s.max;
          inp.value = v;
        }
        inp.id = id;
        wrap.append(lab, inp);
        if (s.help) { const h = document.createElement('div'); h.className = 'help'; h.textContent = s.help; wrap.append(h); }
      }
      box.append(wrap);
    }
    box.querySelectorAll('input, textarea, select').forEach(el => el.addEventListener(el.tagName === 'SELECT' ? 'change' : 'input', () => { settingsDirty = true; $('settingsMsg').textContent = 'Alterações não salvas'; $('settingsMsg').className = 'msg'; }));
  }

  function renderButtons() {
    const busy = state.busy;
    const t = currentTarget();
    $('send').textContent = busy === 'sending' ? 'Enviando ao ' + t.label + '…'
      : busy === 'send' ? 'Gerando contexto…'
      : ($('autoSend').checked ? 'Enviar ao ' : 'Colar no ') + t.label;
    $('generate').textContent = busy === 'generate' ? 'Gerando…' : 'Gerar contexto de código';
    for (const id of ['send', 'generate', 'saveFile']) $(id).disabled = !!busy;
  }

  function renderStats() {
    const s = state.stats;
    $('stats').textContent = s ? 'Último contexto (' + s.at + '): ' + s.files + ' arquivo(s), ~' +
      (s.tokens >= 1000 ? Math.round(s.tokens / 1000) + 'k' : s.tokens) + ' tokens' +
      (s.skipped ? ', ' + s.skipped + ' omitido(s)' : '') + (s.secrets ? ', ' + s.secrets + ' sensível(is) ignorado(s)' : '') + '.' : '';
  }

  function renderStatus() {
    if (!status || !state) return;
    const t = currentTarget();
    const ago = status.seen[t.id];
    let cls = '', text;
    if (!status.bridge) { cls = 'bad'; text = 'Ponte local desligada (porta em uso por outro programa?)'; }
    else if (ago !== undefined && ago !== null && ago < (status.connectedMs || 40000)) { cls = 'ok'; text = 'Extensão do navegador conectada (' + t.label + ')'; }
    else if (status.authFailAgo !== null && status.authFailAgo < 6000) { cls = 'bad'; text = 'Extensão do navegador com código de pareamento errado'; }
    else { text = 'Extensão "' + t.browserExt + '" não conectada (Chrome aberto e extensão ativa?)'; }
    $('dot').className = 'dot ' + cls;
    $('statusText').textContent = text;
    $('pairRow').style.display = cls === 'ok' ? 'none' : '';
  }

  window.addEventListener('message', ev => {
    const m = ev.data;
    if (m.type === 'state') {
      const first = !state;
      state = m;
      for (const it of state.items) if (it.isDir && openSet.has(it.path + '::') && !trees[it.path]) loadTree(it.path);
      renderItems(); renderOptions(); renderSettings(); renderButtons(); renderStats(); renderStatus();
      if (first) persist();
    } else if (m.type === 'tree') {
      trees[m.path] = { files: m.files, error: m.error };
      renderItems();
    } else if (m.type === 'treeInvalidate') {
      for (const k of Object.keys(trees)) delete trees[k];
      if (state) for (const it of state.items) if (it.isDir && openSet.has(it.path + '::')) loadTree(it.path);
    } else if (m.type === 'log') {
      renderLog(m.entries);
    } else if (m.type === 'status') {
      status = m.status; renderStatus();
    } else if (m.type === 'sent') {
      const t = currentTarget();
      if (m.ok) msg($('autoSend').checked ? 'Enviado ao ' + t.label + '.' : 'Colado no ' + t.label + '. Revise no navegador e aperte Enter.', true);
      else if (m.error && m.error !== 'cancelado') msg('Não foi possível colar (' + m.error + '). O contexto foi copiado: cole com Ctrl+V.', false);
    } else if (m.type === 'saved') {
      settingsDirty = false;
      $('settingsMsg').textContent = m.reset ? 'Padrões restaurados.' : 'Configurações salvas.';
      $('settingsMsg').className = 'msg ok';
      renderSettings();
    }
  });

  vscode.postMessage({ type: 'ready' });
</script>
</body>
</html>`;
  }
}

module.exports = { PanelProvider, SETTINGS };
