const DB_NAME = "secpolai_db_v1";
const DB_VERSION = 2;

const STORES = [
  "expedientes",
  "checklists",
  "evidencias_meta",
  "evidencias_blobs",
  "pareceres",
  "minutas",
  "audit_log"
];

let dbPromise = null;

export function getOrCreateDeviceId() {
  let id = localStorage.getItem("secpolai_device_id");
  if (!id) {
    id = "posto-" + Math.random().toString(36).slice(2, 8).toUpperCase();
    localStorage.setItem("secpolai_device_id", id);
  }
  return id;
}

export function openDb() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = (event) => {
      const db = event.target.result;
      for (const name of STORES) {
        if (!db.objectStoreNames.contains(name)) {
          const store = db.createObjectStore(name, { keyPath: "id" });
          if (name === "expedientes") {
            store.createIndex("by_ref", "ref_siop_d", { unique: false });
          } else if (name !== "expedientes") {
            store.createIndex("by_expediente", "expediente_id", { unique: false });
          }
        }
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbPromise;
}

export async function putRecord(storeName, record) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, "readwrite");
    tx.objectStore(storeName).put(record);
    tx.oncomplete = () => resolve(record);
    tx.onerror = () => reject(tx.error);
  });
}

export async function getRecord(storeName, id) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, "readonly");
    const req = tx.objectStore(storeName).get(id);
    req.onsuccess = () => resolve(req.result || null);
    req.onerror = () => reject(req.error);
  });
}

export async function getAllRecords(storeName) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, "readonly");
    const req = tx.objectStore(storeName).getAll();
    req.onsuccess = () => resolve(req.result || []);
    req.onerror = () => reject(req.error);
  });
}

export async function getByExpedienteId(storeName, expedienteId) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, "readonly");
    const index = tx.objectStore(storeName).index("by_expediente");
    const req = index.getAll(expedienteId);
    req.onsuccess = () => resolve(req.result || []);
    req.onerror = () => reject(req.error);
  });
}

export async function appendAuditLog(expedienteId, acao, detalheSemPii, operatorName = "") {
  const entry = {
    id: `log-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    expediente_id: expedienteId,
    timestamp: new Date().toISOString(),
    device_id: getOrCreateDeviceId(),
    operador: operatorName || localStorage.getItem("secpolai_active_user") || "",
    acao,
    detalhe_sem_pii: detalheSemPii
  };
  await putRecord("audit_log", entry);
  return entry;
}

export async function clearAllLocalRecords() {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORES, "readwrite");
    for (const storeName of STORES) {
      tx.objectStore(storeName).clear();
    }
    tx.oncomplete = () => resolve(true);
    tx.onerror = () => reject(tx.error);
  });
}

export async function deleteRecord(storeName, id) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, "readwrite");
    tx.objectStore(storeName).delete(id);
    tx.oncomplete = () => resolve(true);
    tx.onerror = () => reject(tx.error);
  });
}
