const DB_NAME = "secpolai_db";
const DB_VERSION = 1;
const STORES = [
  "expedientes",
  "pareceres",
  "checklists",
  "minutas",
  "evidencias_meta",
  "audit_log"
];

export function getOrCreateDeviceId() {
  const key = "secpolai_device_id";
  let id = localStorage.getItem(key);
  if (!id) {
    const rand = Math.random().toString(36).substring(2, 6).toUpperCase();
    id = `PC-SEC-${rand}`;
    localStorage.setItem(key, id);
  }
  return id;
}

function openDB() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);

    req.onupgradeneeded = (event) => {
      const db = event.target.result;
      STORES.forEach((storeName) => {
        if (!db.objectStoreNames.contains(storeName)) {
          const store = db.createObjectStore(storeName, { keyPath: "id" });
          if (storeName === "expedientes") {
            store.createIndex("ref_siop_d", "ref_siop_d", { unique: false });
          } else {
            store.createIndex("expediente_id", "expediente_id", { unique: false });
          }
        }
      });
    };

    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export async function putRecord(storeName, record) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, "readwrite");
    tx.objectStore(storeName).put(record);
    tx.oncomplete = () => resolve(record);
    tx.onerror = () => reject(tx.error);
  });
}

export async function getRecord(storeName, id) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, "readonly");
    const req = tx.objectStore(storeName).get(id);
    req.onsuccess = () => resolve(req.result || null);
    req.onerror = () => reject(req.error);
  });
}

export async function getAllRecords(storeName) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, "readonly");
    const req = tx.objectStore(storeName).getAll();
    req.onsuccess = () => resolve(req.result || []);
    req.onerror = () => reject(req.error);
  });
}

export async function getByExpedienteId(storeName, expedienteId) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, "readonly");
    const index = tx.objectStore(storeName).index("expediente_id");
    const req = index.getAll(expedienteId);
    req.onsuccess = () => resolve(req.result || []);
    req.onerror = () => reject(req.error);
  });
}

export async function findExpedienteByRef(refSiopD) {
  if (!refSiopD) return null;
  const all = await getAllRecords("expedientes");
  return all.find((e) => e.ref_siop_d && e.ref_siop_d.trim() === refSiopD.trim()) || null;
}

export async function appendAuditLog(expedienteId, acao, detalheSemPii) {
  const entry = {
    id: `log-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    expediente_id: expedienteId,
    device_id: getOrCreateDeviceId(),
    timestamp: new Date().toISOString(),
    acao,
    detalhe_sem_pii: detalheSemPii
  };
  await putRecord("audit_log", entry);
  return entry;
}
