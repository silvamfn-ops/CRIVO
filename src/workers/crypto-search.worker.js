/**
 * CRIVO — Web Worker para Hashing SHA-256 e Pesquisa Textual em Árvore
 * Suporta execucao em background sem bloquear a main thread.
 */

async function computeSha256Hex(buffer) {
  const hashBuffer = await crypto.subtle.digest("SHA-256", buffer);
  const hashArray = Array.from(new Uint8Array(hashBuffer));
  return hashArray.map((b) => b.toString(16).padStart(2, "0")).join("");
}

function filterTreeEntries(entries, query) {
  if (!Array.isArray(entries)) return [];
  const q = String(query || "").trim().toLowerCase();
  if (!q) return entries;

  const terms = q.split(/\s+/).filter(Boolean);
  return entries.filter((e) => {
    const hay = [
      e.nup_processo || "",
      e.ref_siop_d || "",
      e.nup_registo || "",
      e.assunto || "",
      e.operador_responsavel || "",
      e.estado || "",
      e.data_rececao || "",
      e.data_limite_resposta || "",
      e.id || ""
    ]
      .join(" ")
      .toLowerCase();

    return terms.every((term) => hay.includes(term));
  });
}

self.addEventListener("message", async (event) => {
  const msg = event.data || {};
  const { id, type } = msg;

  try {
    if (type === "SHA256_BUFFER") {
      const hex = await computeSha256Hex(msg.buffer);
      self.postMessage({ id, ok: true, result: hex });
      return;
    }

    if (type === "SEARCH_TREE") {
      const filtered = filterTreeEntries(msg.entries, msg.query);
      self.postMessage({ id, ok: true, result: filtered });
      return;
    }

    self.postMessage({ id, ok: false, error: `Tipo de mensagem desconhecido: ${type}` });
  } catch (err) {
    self.postMessage({
      id,
      ok: false,
      error: err instanceof Error ? err.message : String(err)
    });
  }
});
