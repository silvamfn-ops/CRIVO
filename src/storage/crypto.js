export async function sha256HexFromBufferSyncFallback(buffer) {
  const hashBuffer = await crypto.subtle.digest("SHA-256", buffer);
  const hashArray = Array.from(new Uint8Array(hashBuffer));
  return hashArray.map((b) => b.toString(16).padStart(2, "0")).join("");
}

export function filterTreeEntriesSyncFallback(entries, query) {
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

let workerInstance = null;
let workerUnavailable = false;
let nextMsgId = 1;
const pendingRequests = new Map();

function getCryptoSearchWorker() {
  if (workerUnavailable) return null;
  if (workerInstance) return workerInstance;

  if (typeof Worker === "undefined" || (typeof location !== "undefined" && location.protocol === "file:")) {
    workerUnavailable = true;
    return null;
  }

  try {
    const workerUrl = new URL("../workers/crypto-search.worker.js", import.meta.url);
    const w = new Worker(workerUrl);

    w.addEventListener("message", (event) => {
      const { id, ok, result, error } = event.data || {};
      const pending = pendingRequests.get(id);
      if (!pending) return;
      pendingRequests.delete(id);
      if (ok) {
        pending.resolve(result);
      } else {
        pending.reject(new Error(error || "Erro interno no crypto-search.worker.js"));
      }
    });

    w.addEventListener("error", () => {
      workerUnavailable = true;
      workerInstance = null;
      for (const [id, pending] of pendingRequests.entries()) {
        pendingRequests.delete(id);
        pending.reject(new Error("WORKER_BLOCKED"));
      }
    });

    workerInstance = w;
    return workerInstance;
  } catch {
    workerUnavailable = true;
    return null;
  }
}

function postToWorker(type, payload, transfer = []) {
  const worker = getCryptoSearchWorker();
  if (!worker) {
    return Promise.reject(new Error("WORKER_UNAVAILABLE"));
  }
  const id = nextMsgId++;
  return new Promise((resolve, reject) => {
    pendingRequests.set(id, { resolve, reject });
    try {
      worker.postMessage({ id, type, ...payload }, transfer);
    } catch (err) {
      pendingRequests.delete(id);
      workerUnavailable = true;
      reject(err);
    }
  });
}

export async function sha256HexFromBuffer(buffer) {
  try {
    // Copiar apenas um slice leve se necessario para nao invalidar o buffer do chamador
    const copy = buffer instanceof ArrayBuffer ? buffer.slice(0) : new Uint8Array(buffer).buffer;
    return await postToWorker("SHA256_BUFFER", { buffer: copy }, [copy]);
  } catch {
    return sha256HexFromBufferSyncFallback(buffer);
  }
}

export async function searchTreeEntriesAsync(entries, query) {
  const q = String(query || "").trim();
  if (!q) return Array.isArray(entries) ? entries : [];
  try {
    return await postToWorker("SEARCH_TREE", { entries, query: q });
  } catch {
    return filterTreeEntriesSyncFallback(entries, q);
  }
}

function canonicalize(value) {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return "[" + value.map((item) => canonicalize(item)).join(",") + "]";
  }
  const keys = Object.keys(value).sort();
  return (
    "{" +
    keys
      .map((k) => JSON.stringify(k) + ":" + canonicalize(value[k]))
      .join(",") +
    "}"
  );
}

export async function sha256HexFromObject(obj) {
  const canonical = canonicalize(obj);
  const encoder = new TextEncoder();
  return sha256HexFromBuffer(encoder.encode(canonical).buffer);
}

export async function sha256HexFromString(text) {
  const encoder = new TextEncoder();
  const data = encoder.encode(String(text ?? ""));
  return sha256HexFromBuffer(data.buffer);
}
