// CRIVO Sprint 3 — Camada de Persistência Local-First (IndexedDB + Pasta Partilhada)
// Suporta sincronização incremental via _index.secpol.json e soft-lock multi-posto

const DB_NAME = 'crivo_secpol_db';
const DB_VERSION = 1;
const STORE_RECORDS = 'records';
const STORE_AUDIT = 'audit';
const INDEX_FILENAME = '_index.secpol.json';
const LOCK_TTL_MS = 10 * 60 * 1000; // 10 minutos

export class CrivoStorage {
  constructor() {
    this.db = null;
    this.dirHandle = null;
  }

  async init() {
    return new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = (e) => {
        const db = e.target.result;
        if (!db.objectStoreNames.contains(STORE_RECORDS)) {
          db.createObjectStore(STORE_RECORDS, { keyPath: 'id' });
        }
        if (!db.objectStoreNames.contains(STORE_AUDIT)) {
          db.createObjectStore(STORE_AUDIT, { keyPath: 'id', autoIncrement: true });
        }
      };
      req.onsuccess = (e) => {
        this.db = e.target.result;
        resolve();
      };
      req.onerror = () => reject(req.error);
    });
  }

  async getAllRecords() {
    return new Promise((resolve, reject) => {
      const tx = this.db.transaction(STORE_RECORDS, 'readonly');
      const store = tx.objectStore(STORE_RECORDS);
      const req = store.getAll();
      req.onsuccess = () => resolve(req.result || []);
      req.onerror = () => reject(req.error);
    });
  }

  async getRecord(id) {
    return new Promise((resolve, reject) => {
      const tx = this.db.transaction(STORE_RECORDS, 'readonly');
      const req = tx.objectStore(STORE_RECORDS).get(id);
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => reject(req.error);
    });
  }

  async saveRecord(record) {
    record.updatedAt = new Date().toISOString();
    await new Promise((resolve, reject) => {
      const tx = this.db.transaction(STORE_RECORDS, 'readwrite');
      tx.objectStore(STORE_RECORDS).put(record);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });

    if (this.dirHandle) {
      await this.writeRecordToFolder(record);
      await this.writeIncrementalIndex();
    }
    return record;
  }

  async deleteRecord(id) {
    await new Promise((resolve, reject) => {
      const tx = this.db.transaction(STORE_RECORDS, 'readwrite');
      tx.objectStore(STORE_RECORDS).delete(id);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });

    if (this.dirHandle) {
      try {
        await this.dirHandle.removeEntry(`${id}.json`);
      } catch (_) {
        // Ficheiro pode ainda não existir na pasta
      }
      await this.writeIncrementalIndex();
    }
  }

  async logAudit(operator, action, detail) {
    const entry = {
      timestamp: new Date().toISOString(),
      operator: operator || 'Operador Local',
      action,
      detail
    };
    return new Promise((resolve, reject) => {
      const tx = this.db.transaction(STORE_AUDIT, 'readwrite');
      tx.objectStore(STORE_AUDIT).add(entry);
      tx.oncomplete = () => resolve(entry);
      tx.onerror = () => reject(tx.error);
    });
  }

  async getRecentAudit(limit = 30) {
    return new Promise((resolve, reject) => {
      const tx = this.db.transaction(STORE_AUDIT, 'readonly');
      const req = tx.objectStore(STORE_AUDIT).getAll();
      req.onsuccess = () => {
        const all = req.result || [];
        resolve(all.slice(-limit).reverse());
      };
      req.onerror = () => reject(req.error);
    });
  }

  // Ligação a Pasta Partilhada de Rede (File System Access API)
  async connectSharedFolder() {
    if (!window.showDirectoryPicker) {
      throw new Error('O navegador atual não suporta File System Access API (use Chrome/Edge).');
    }
    this.dirHandle = await window.showDirectoryPicker({ mode: 'readwrite' });
    await this.syncWithFolder();
    return this.dirHandle.name;
  }

  async writeRecordToFolder(record) {
    if (!this.dirHandle) return;
    const fileHandle = await this.dirHandle.getFileHandle(`${record.id}.json`, { create: true });
    const writable = await fileHandle.createWritable();
    await writable.write(JSON.stringify(record, null, 2));
    await writable.close();
  }

  // Índice incremental leve (_index.secpol.json) para evitar leitura integral da rede
  async writeIncrementalIndex() {
    if (!this.dirHandle) return;
    const records = await this.getAllRecords();
    const indexPayload = {
      schemaVersion: '3.0',
      generatedAt: new Date().toISOString(),
      records: records.map((r) => ({
        id: r.id,
        fileDoc: r.fileDoc,
        refSiopd: r.refSiopd,
        assunto: r.assunto,
        status: r.status,
        updatedAt: r.updatedAt,
        sha256: r.sha256 || '',
        lock: r.lock || null
      }))
    };
    const fileHandle = await this.dirHandle.getFileHandle(INDEX_FILENAME, { create: true });
    const writable = await fileHandle.createWritable();
    await writable.write(JSON.stringify(indexPayload, null, 2));
    await writable.close();
  }

  // Sincronização incremental bidirecional
  async syncWithFolder() {
    if (!this.dirHandle) return { pulled: 0, pushed: 0 };

    let remoteIndex = { records: [] };
    try {
      const idxHandle = await this.dirHandle.getFileHandle(INDEX_FILENAME);
      const file = await idxHandle.getFile();
      remoteIndex = JSON.parse(await file.text());
    } catch (_) {
      // Ainda não existe _index.secpol.json na pasta
    }

    const localRecords = await this.getAllRecords();
    const localMap = new Map(localRecords.map((r) => [r.id, r]));
    const remoteMap = new Map((remoteIndex.records || []).map((r) => [r.id, r]));

    let pulled = 0;
    let pushed = 0;

    // 1. Puxar apenas registos remotos mais recentes ou inexistentes localmente
    for (const [id, remoteMeta] of remoteMap.entries()) {
      const localRec = localMap.get(id);
      if (!localRec || new Date(remoteMeta.updatedAt) > new Date(localRec.updatedAt)) {
        try {
          const recHandle = await this.dirHandle.getFileHandle(`${id}.json`);
          const recFile = await recHandle.getFile();
          const fullRemoteRec = JSON.parse(await recFile.text());
          await new Promise((resolve, reject) => {
            const tx = this.db.transaction(STORE_RECORDS, 'readwrite');
            tx.objectStore(STORE_RECORDS).put(fullRemoteRec);
            tx.oncomplete = () => resolve();
            tx.onerror = () => reject(tx.error);
          });
          pulled++;
        } catch (err) {
          console.warn('Falha ao ler registo remoto:', id, err);
        }
      }
    }

    // 2. Enviar registos locais mais recentes para a pasta partilhada
    for (const [id, localRec] of localMap.entries()) {
      const remoteMeta = remoteMap.get(id);
      if (!remoteMeta || new Date(localRec.updatedAt) > new Date(remoteMeta.updatedAt)) {
        await this.writeRecordToFolder(localRec);
        pushed++;
      }
    }

    await this.writeIncrementalIndex();
    return { pulled, pushed };
  }

  // Soft-lock multi-posto
  isLockActive(record) {
    if (!record || !record.lock || !record.lock.expiresAt) return false;
    return new Date(record.lock.expiresAt).getTime() > Date.now();
  }

  async toggleSoftLock(recordId, operator) {
    const rec = await this.getRecord(recordId);
    if (!rec) return null;

    const op = operator || 'Operador Local';
    const active = this.isLockActive(rec);

    if (active && rec.lock.owner !== op) {
      throw new Error(`Registo bloqueado por "${rec.lock.owner}" até ${new Date(rec.lock.expiresAt).toLocaleTimeString('pt-PT')}.`);
    }

    if (active && rec.lock.owner === op) {
      rec.lock = null;
    } else {
      rec.lock = {
        owner: op,
        acquiredAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + LOCK_TTL_MS).toISOString()
      };
    }

    await this.saveRecord(rec);
    return rec;
  }
}
