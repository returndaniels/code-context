# Code Context

Extensão do VSCode que gera **contexto do seu código** (árvore de pastas + conteúdo dos arquivos, em Markdown) para copiar, salvar ou **enviar direto ao chat de IA aberto no navegador**, sem API, sem CLI e sem faturamento extra: usa a sua sessão normal da IA.

**Instalação (Linux e Windows): veja [INSTALACAO.md](INSTALACAO.md).**

Hoje a IA suportada para envio direto é o **Gemini** (gemini.google.com, incluindo contas Google Workspace). Outras IAs entram como novas extensões de navegador em `browser-extensions/<ia>/`.

## Comandos

Botão direito no explorer (um ou vários arquivos/pastas) ou no editor (arquivo ou seleção):

- **Gerar contexto de código**: copia para a área de transferência. A notificação oferece **Copiar** (de novo), **Salvar como arquivo** (.md) e **Enviar ao Gemini**.
- **Painel Code Context** (ícone `<+>` na barra lateral): monta a lista de arquivos/pastas (com árvore expansível mostrando exatamente o que entra no contexto), escreve a pergunta, escolhe a IA e o modo, acompanha a conexão no **Registro de conexão** e edita todas as configurações num formulário. No explorer, **Adicionar ao painel do Code Context** joga a seleção na lista.
- **Enviar contexto para a IA**: pede uma pergunta opcional e cola tudo na aba da IA usada mais recentemente, na conversa atual. Você revisa e aperta Enter.

Na paleta (Ctrl+Shift+P), categoria **Code Context**: versões para o workspace inteiro, **Escolher IA de destino** e **Copiar código de pareamento**.

## Como funciona o envio direto

O VSCode abre uma ponte local (`127.0.0.1:39517`) que só aceita a extensão do navegador com o código de pareamento. O service worker da extensão mantém um pedido aberto com a ponte (long-polling), então funciona mesmo com o Chrome em segundo plano. Quando chega contexto, ele cola na aba da IA usada mais recentemente (reinjetando o script na página se for preciso, ou abrindo uma aba se não houver nenhuma). Nada da conversa é lido de volta. Se a colagem falhar (por exemplo, se a página da IA mudar), o contexto é copiado para a área de transferência.

Configurações `codeContext.ai.*`: `target` (IA), `mode` (auto/texto/arquivo), `fileAboveTokens`, `autoSend`, `port`, `timeoutSeconds`.

## O que fica de fora do contexto

- Tudo que está no `.gitignore` (quando a pasta é um repositório git).
- `node_modules`, `.git`, `dist`, `build`, lockfiles, `*.min.js` etc. (`codeContext.exclude`).
- Arquivos sensíveis: `.env*`, `*.pem`, `*.key`, chaves SSH, `credentials*.json`... (`codeContext.excludeSecrets`).
- Binários e arquivos acima de `codeContext.maxFileSizeKB` (só aparecem na árvore e numa lista de omitidos).
- Mais de `codeContext.maxFiles` arquivos (padrão 1500): a geração é interrompida com aviso.

## Estrutura do projeto

| Caminho | Conteúdo |
|---|---|
| `extension.js` | Comandos, geração do contexto, envio à IA |
| `ui.js` | Painel lateral (webview) |
| `bridge.js` | Ponte local VSCode ↔ extensão do navegador |
| `browser-extensions/gemini/` | Extensão do Chrome para o Gemini |
| `media/` | Ícones e logo (`logo.svg` é a fonte dos PNGs) |

## Privacidade

Confira se o serviço de IA usa suas conversas para treinar modelos. No Gemini do Google Workspace, as conversas não são usadas para treino; numa conta pessoal, desligue a atividade em https://myactivity.google.com/product/gemini.
