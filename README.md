# Copiar contexto em Markdown

Junta arquivos e pastas do VSCode num único texto em Markdown (árvore de pastas + conteúdo) para colar ou anexar em qualquer chat de IA (Gemini, ChatGPT, Claude...).

## Como usar

- **Explorer → botão direito → "Copiar contexto em Markdown"**: um ou vários arquivos/pastas (Ctrl/Shift+clique).
- **Editor → botão direito → "Copiar arquivo/seleção em Markdown"**: copia a seleção ou, sem seleção, o arquivo inteiro.
- **Paleta (Ctrl+Shift+P) → "Contexto: Copiar workspace inteiro em Markdown"**.
- Depois de copiar, a notificação oferece **"Salvar como arquivo"** (.md), melhor para contextos grandes: anexe o arquivo em vez de colar.

## O que fica de fora

- Tudo que está no `.gitignore` (quando a pasta é um repositório git).
- `node_modules`, `.git`, `dist`, `build`, lockfiles, `*.min.js` etc. (`mdContext.exclude`).
- Arquivos sensíveis: `.env*`, `*.pem`, `*.key`, chaves SSH, `credentials*.json`... (`mdContext.excludeSecrets`).
- Binários e arquivos acima de `mdContext.maxFileSizeKB` (só aparecem na árvore e numa lista de omitidos).
- Mais de `mdContext.maxFiles` arquivos (padrão 1500): a cópia é interrompida com aviso.

## Privacidade

Confira se o serviço de IA usa suas conversas para treinar modelos. No Gemini, desligue a atividade em https://myactivity.google.com/product/gemini.
