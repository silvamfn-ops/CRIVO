# SecPolAI — PWA Local-First de Análise e Triagem Jurídico-Operacional (GNR / SIOP-D)

Aplicação Web Progressiva (PWA) **Local-First** em JavaScript puro (ES Modules, sem dependências externas) para triagem de expediente digital SIOP-D, verificação de suficiência probatória e geração controlada de minutas operacionais.

## Estrutura do Projeto
- `index.html`: Interface com barra lateral recolhível, KPIs e Cockpit de 3 colunas (adaptável a monitor vertical).
- `manifest.webmanifest` & `sw.js`: Suporte PWA instalável e funcionamento *offline*.
- `src/config/prompt.js`: Prompt jurídico-operacional PT-PT e parâmetros de contexto.
- `src/storage/db.js`: Persistência local independente em IndexedDB (`secpolai_db`) + `device_id` único por posto.
- `src/storage/crypto.js`: Cálculo de hashes SHA-256 (Web Crypto API) para cadeia de custódia e pacotes.
- `src/storage/share-package.js`: Exportação/importação `.secpol.json` para partilha via pasta de rede local (SMB) com deteção de conflitos.
- `src/ai/gemini-client.js`: Cliente REST para Gemini API com timeout e separação JSON/Markdown.
- `src/validators/guardrails.js`: Bloqueio determinístico de travessões, termos proibidos e validação de marcadores.
- `src/ui/styles.css`, `src/ui/checklist.js`, `src/ui/drafts-editor.js`: Componentes visuais e editor de minutas.
- `src/app.js`: Orquestração da máquina de estados SIOP-D e gestão da chave API em memória.

## Como Executar Localmente (PC1 / PC2)
1. Abrir um terminal na pasta `secpolai` e iniciar um servidor HTTP local:
   - Python: `python -m http.server 8080`
   - Node: `npx serve -p 8080`
2. Aceder no Microsoft Edge ou Google Chrome a `http://localhost:8080`.
3. Opcionalmente, instalar como aplicação (*Instalar SecPolAI* na barra de endereço).
4. Introduzir a chave API do Gemini no cabeçalho (mantida apenas em memória de sessão; nunca gravada em disco nem no GitHub).
