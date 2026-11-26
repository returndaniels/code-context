# Instalação

O Code Context tem duas partes:

| Parte | O que faz | Obrigatória? |
|---|---|---|
| **Extensão do VSCode** | Gera o contexto (copiar, salvar, painel) e abre a ponte local | Sim |
| **Extensão do navegador** (`browser-extensions/gemini`) | Cola o contexto na aba do Gemini | Só para "Enviar para a IA" |

Os passos são quase iguais no Linux e no Windows. As diferenças estão marcadas com **🐧 Linux** e **🪟 Windows**.

---

## 1. Pré-requisitos

- **VSCode** 1.85 ou mais novo
- **Google Chrome** 121 ou mais novo (Chromium, Edge e Brave também devem funcionar, mas não foram testados)
- **Git** e **Node.js** (versão LTS), só para baixar e empacotar a extensão do VSCode

**🐧 Linux** (Ubuntu/Debian; em outras distros use o gerenciador de pacotes equivalente):

```bash
sudo apt install git nodejs npm
```

> Se o `nodejs` da sua distro for muito antigo (menor que 18), instale pelo [nodejs.org](https://nodejs.org) ou por um gerenciador como `mise`, `nvm` ou `fnm`.

**🪟 Windows** (PowerShell):

```powershell
winget install Git.Git
winget install OpenJS.NodeJS.LTS
```

Feche e abra o PowerShell de novo depois de instalar, para os comandos `git`, `node` e `npx` ficarem disponíveis.

## 2. Baixar o projeto

**🐧 Linux**

```bash
cd ~
git clone https://github.com/returndaniels/code-context.git
cd code-context
```

**🪟 Windows** (PowerShell)

```powershell
cd $HOME
git clone https://github.com/returndaniels/code-context.git
cd code-context
```

## 3. Instalar a extensão do VSCode

O comando é o mesmo nos dois sistemas: ele gera o arquivo `code-context-<versão>.vsix` na pasta do projeto e instala no VSCode.

```bash
npx @vscode/vsce package
code --install-extension code-context-0.8.0.vsix
```

(troque `0.8.0` pela versão do arquivo gerado)

- **🐧 Linux:** o comando `code` já vem com o VSCode, inclusive na versão snap.
- **🪟 Windows:** o comando `code` só existe se a opção **"Adicionar ao PATH"** foi marcada na instalação do VSCode (vem marcada por padrão). Se o PowerShell disser que `code` não existe, instale pela interface: no VSCode, `Ctrl+Shift+P` → **Extensions: Install from VSIX...** → escolha o arquivo `.vsix`.

Depois, no VSCode: `Ctrl+Shift+P` → **Developer: Reload Window**. O ícone **`<+>`** aparece na barra lateral esquerda.

## 4. Instalar a extensão do navegador

Igual nos dois sistemas:

1. Abra `chrome://extensions`.
2. Ative o **Modo do desenvolvedor** (canto superior direito).
3. Clique em **Carregar sem compactação** e escolha a pasta `browser-extensions/gemini` dentro do projeto:
   - **🐧 Linux:** `/home/<seu-usuário>/code-context/browser-extensions/gemini`
   - **🪟 Windows:** `C:\Users\<seu-usuário>\code-context\browser-extensions\gemini`
4. Fixe a extensão na barra: ícone de quebra-cabeça 🧩 → alfinete ao lado de **Code Context → Gemini**.

> **Não apague nem mova a pasta do projeto:** extensões carregadas "sem compactação" são lidas direto dessa pasta.

**🐧 Linux, Chrome/Chromium instalado por snap ou flatpak:** esses pacotes só enxergam parte do disco. Se a pasta não aparecer na janela de seleção, deixe o projeto dentro da sua pasta pessoal (`~/`) e fora de pastas ocultas (que começam com `.`).

**Chrome gerenciado pela empresa (Google Workspace):** o administrador pode bloquear o modo do desenvolvedor ou extensões fora da loja. Se o botão **Carregar sem compactação** não aparecer ou ficar desativado, é isso: peça liberação ao administrador.

## 5. Parear o VSCode com o navegador

1. No VSCode, copie o código de pareamento: painel **Code Context** → botão **Copiar código de pareamento**, ou `Ctrl+Shift+P` → **Code Context: Copiar código de pareamento**.
2. No Chrome, clique no ícone **`<+>`** da extensão, cole o código e clique em **Salvar e testar**.
3. Deve aparecer **"Conectado ao VSCode"**, e a bolinha do painel no VSCode fica verde.

O código fica salvo dos dois lados: só é preciso fazer isso uma vez.

**🪟 Windows:** a ponte só escuta em `127.0.0.1` (o próprio computador), então normalmente o Firewall do Windows não pergunta nada. Se aparecer um aviso do firewall para o VSCode, pode permitir apenas em **redes privadas**.

## 6. Testar

1. Abra o [Gemini](https://gemini.google.com) no Chrome (com a conta que você usa, por exemplo a do Workspace).
2. No VSCode, clique com o botão direito num arquivo → **Enviar contexto para a IA**, ou use o botão **Colar no Gemini** do painel.
3. O contexto aparece na caixa de mensagem do Gemini. Revise e aperte Enter.

Para acompanhar o que está acontecendo, abra a seção **Registro de conexão** no painel.

---

## Atualizar

```bash
cd code-context          # 🐧 ~/code-context   🪟 $HOME\code-context
git pull
npx @vscode/vsce package
code --install-extension code-context-<versão>.vsix --force
```

Depois:

- VSCode: **Developer: Reload Window**.
- Chrome: `chrome://extensions` → botão **↻** da extensão. Se o Chrome pedir permissões novas, aceite.

## Desinstalar

- VSCode: aba Extensões → **Code Context** → **Desinstalar** (ou `code --uninstall-extension local.code-context`).
- Chrome: `chrome://extensions` → **Remover** na extensão **Code Context → Gemini**.

## Problemas comuns

Abra o **Registro de conexão** no painel: ele mostra cada passo e onde parou.

| Sintoma | Causa provável | O que fazer |
|---|---|---|
| Popup mostra **"VSCode não encontrado"** | VSCode fechado, extensão não instalada ou porta diferente | Abra o VSCode, recarregue a janela e confira se a porta do popup é a mesma de **Configurações → Porta da ponte local** (padrão `39517`) |
| Popup mostra **"Código de pareamento incorreto"** | Código antigo ou incompleto | Copie o código de novo no VSCode e cole no popup |
| Painel mostra **"Ponte local desligada"** | Outro programa usando a porta `39517` | Troque a porta nas Configurações do painel **e** no popup da extensão |
| Envio fica em **"aguardando a extensão do navegador…"** | Chrome fechado ou extensão desativada | Abra o Chrome e confira em `chrome://extensions` se a extensão está ativa |
| Registro mostra **"caixa de mensagem não encontrada"** | O Google mudou a página do Gemini | O contexto foi copiado: cole com `Ctrl+V`. Abra uma issue no repositório com o registro copiado |
