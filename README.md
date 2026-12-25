# CRIVO — Sprint 3 (Release Final)

Aplicação web **Local-First** de triagem e análise jurídico-operacional para a **Secção Policial** (gestão de registos **FileDoc** e **Ref. SIOP-D**).

## Estrutura do Pacote
- `index.html` — Interface de 3 painéis (Árvore compacta de expedientes, Formulário técnico e Minutas/Auditoria).
- `css/style.css` — Tema escuro de alto contraste otimizado para postos de trabalho.
- `js/app.js` — Controlador principal, gestão de estado, importação por arrasto e geração de minutas.
- `js/storage.js` — Persistência `IndexedDB` + sincronização incremental em pasta partilhada via `_index.secpol.json` e controlo de concorrência (*soft-lock*).
- `js/worker.js` — *Web Worker* dedicado para cálculo assíncrono de hashes `SHA-256` e pesquisa textual instantânea.
- `js/parsers.js` — Extração automática de metadados de `.eml`, `.txt` e `.pdf`, e mascaramento de dados pessoais (PII).
- `js/templates.js` — Minutas normalizadas de encaminhamento e resposta.

## Utilização
1. Extraia o ficheiro `CRIVO_Sprint3_Final.zip` para uma pasta local.
2. Abra através de um servidor HTTP local (ex: `npx serve .` ou `python -m http.server 8080`) no Chrome ou Edge para ativar os *ES Modules*, *Web Workers* e a *File System Access API*.
3. Opcionalmente, clique em **Pasta Partilhada** para apontar para a pasta de rede da Secção Policial e ativar a sincronização incremental via `_index.secpol.json`.
