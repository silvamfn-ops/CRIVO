// CRIVO Sprint 3 — Web Worker
// Responsável por cálculo assíncrono de hashes SHA-256 e indexação/pesquisa textual

let searchCorpus = [];

async function computeSha256(text) {
  const encoder = new TextEncoder();
  const data = encoder.encode(text || '');
  const hashBuffer = await crypto.subtle.digest('SHA-256', data);
  const hashArray = Array.from(new Uint8Array(hashBuffer));
  return hashArray.map((b) => b.toString(16).padStart(2, '0')).join('');
}

function normalize(str) {
  return (str || '')
    .toString()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();
}

self.onmessage = async (event) => {
  const { type, requestId, payload } = event.data || {};

  if (type === 'HASH_RECORD') {
    const canonical = JSON.stringify({
      fileDoc: payload.fileDoc || '',
      refSiopd: payload.refSiopd || '',
      assunto: payload.assunto || '',
      conteudo: payload.conteudo || '',
      analiseJuridica: payload.analiseJuridica || ''
    });
    const hash = await computeSha256(canonical);
    self.postMessage({ type: 'HASH_RESULT', requestId, hash });
    return;
  }

  if (type === 'INDEX_RECORDS') {
    searchCorpus = (payload.records || []).map((rec) => ({
      id: rec.id,
      status: rec.status || 'PENDENTE',
      haystack: normalize([
        rec.fileDoc,
        rec.refSiopd,
        rec.assunto,
        rec.origem,
        rec.categoria,
        rec.conteudo,
        rec.analiseJuridica
      ].join(' '))
    }));
    self.postMessage({ type: 'INDEX_READY', count: searchCorpus.length });
    return;
  }

  if (type === 'SEARCH') {
    const query = normalize(payload.query || '').trim();
    const statusFilter = payload.status || 'ALL';

    const matchedIds = searchCorpus
      .filter((item) => {
        if (statusFilter !== 'ALL' && item.status !== statusFilter) return false;
        if (!query) return true;
        const tokens = query.split(/\s+/);
        return tokens.every((tok) => item.haystack.includes(tok));
      })
      .map((item) => item.id);

    self.postMessage({ type: 'SEARCH_RESULT', requestId, matchedIds });
  }
};
