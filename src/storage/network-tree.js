import { sha256HexFromString } from "./crypto.js";
import { getOrCreateDeviceId, getRecord } from "./db.js";
import { applyImportedPackage } from "./share-package.js";

export const NETWORK_INDEX_FILENAME = "_index.secpol.json";
const LEGACY_NETWORK_INDEX_FILENAME = "indice_expedientes.json";

export const STATE_FOLDERS = [
  {
    state: "AGUARDA_RESPOSTA_EMAIL",
    folder: "01_Aguarda_Resposta_Email",
    label: "Aguarda Resposta E-mail",
    ramo: "pedido_dados"
  },
  {
    state: "ELABORAR_AUTO",
    folder: "02_Elaborado_Auto_Noticia",
    label: "Elaborado Auto de Notícia",
    ramo: "elaborar_auto"
  },
  {
    state: "ENCAMINHAMENTO",
    folder: "03_Reencaminhado",
    label: "Reencaminhado",
    ramo: "encaminhamento"
  },
  {
    state: "ARQUIVAMENTO",
    folder: "04_Arquivado_Sem_Procedimento",
    label: "Arquivado sem Procedimento",
    ramo: "arquivamento"
  },
  {
    state: "REMETIDO_MP_DIAP",
    folder: "05_Remetido_MP_DIAP",
    label: "Remetido ao MP / DIAP",
    ramo: "remetido_mp_diap"
  }
];

export function mapStateToFolderInfo(estado) {
  const found = STATE_FOLDERS.find((s) => s.state === estado);
  return found || STATE_FOLDERS[0];
}

export function addBusinessDaysISO(startDateStr, businessDays) {
  const base = startDateStr ? new Date(`${startDateStr}T12:00:00`) : new Date();
  if (Number.isNaN(base.getTime())) return "";
  let remaining = Math.max(1, Number(businessDays) || 10);
  const d = new Date(base);
  while (remaining > 0) {
    d.setDate(d.getDate() + 1);
    const day = d.getDay();
    if (day !== 0 && day !== 6) {
      remaining -= 1;
    }
  }
  return d.toISOString().slice(0, 10);
}

export function remainingBusinessDays(deadlineIso) {
  if (!deadlineIso) return null;
  const target = new Date(`${deadlineIso}T23:59:59`);
  if (Number.isNaN(target.getTime())) return null;
  const today = new Date();
  today.setHours(12, 0, 0, 0);

  if (target < today) {
    let overdue = 0;
    const cur = new Date(target);
    cur.setHours(12, 0, 0, 0);
    while (cur < today) {
      cur.setDate(cur.getDate() + 1);
      const day = cur.getDay();
      if (day !== 0 && day !== 6) overdue += 1;
    }
    return -Math.max(1, overdue);
  }

  let count = 0;
  const cur = new Date(today);
  while (cur < target) {
    cur.setDate(cur.getDate() + 1);
    const day = cur.getDay();
    if (day !== 0 && day !== 6) count += 1;
  }
  return count;
}

const HANDLE_DB_NAME = "secpolai_handles_v1";
const HANDLE_STORE = "handles";

function openHandleDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(HANDLE_DB_NAME, 1);
    req.onupgradeneeded = () => {
      if (!req.result.objectStoreNames.contains(HANDLE_STORE)) {
        req.result.createObjectStore(HANDLE_STORE);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export async function saveNetworkDirHandle(dirHandle) {
  if (!dirHandle) return;
  const db = await openHandleDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(HANDLE_STORE, "readwrite");
    tx.objectStore(HANDLE_STORE).put(dirHandle, "shared_network_root");
    tx.oncomplete = () => resolve(true);
    tx.onerror = () => reject(tx.error);
  });
}

export async function clearSavedNetworkDirHandle() {
  try {
    const db = await openHandleDb();
    return await new Promise((resolve) => {
      const tx = db.transaction(HANDLE_STORE, "readwrite");
      tx.objectStore(HANDLE_STORE).delete("shared_network_root");
      tx.oncomplete = () => resolve(true);
      tx.onerror = () => resolve(false);
    });
  } catch {
    return false;
  }
}

export async function loadSavedNetworkDirHandle() {
  try {
    const db = await openHandleDb();
    return await new Promise((resolve) => {
      const tx = db.transaction(HANDLE_STORE, "readonly");
      const req = tx.objectStore(HANDLE_STORE).get("shared_network_root");
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => resolve(null);
    });
  } catch {
    return null;
  }
}

export async function verifyDirPermission(dirHandle, requestIfNeeded = false) {
  if (!dirHandle) return false;
  try {
    if ((await dirHandle.queryPermission({ mode: "readwrite" })) === "granted") return true;
    if (!requestIfNeeded && (await dirHandle.queryPermission({ mode: "read" })) === "granted") return true;
    if (requestIfNeeded) {
      if ((await dirHandle.requestPermission({ mode: "readwrite" })) === "granted") return true;
      if ((await dirHandle.requestPermission({ mode: "read" })) === "granted") return true;
    }
  } catch {
    return false;
  }
  return false;
}

export async function ensureNetworkSubfolders(rootHandle) {
  const handles = {};
  for (const item of STATE_FOLDERS) {
    handles[item.state] = await rootHandle.getDirectoryHandle(item.folder, { create: true });
  }
  return handles;
}

function sanitizeFileName(raw) {
  return (raw || "expediente")
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^a-zA-Z0-9._-]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 64) || "expediente";
}

function isStrictlyNewerTimestamp(remoteUpdatedAt, localUpdatedAt) {
  if (!remoteUpdatedAt) return false;
  if (!localUpdatedAt) return true;
  const remoteMs = Date.parse(remoteUpdatedAt);
  const localMs = Date.parse(localUpdatedAt);
  if (!Number.isNaN(remoteMs) && !Number.isNaN(localMs)) {
    return remoteMs > localMs;
  }
  return String(remoteUpdatedAt) > String(localUpdatedAt);
}

async function readIndexFileFromRoot(rootHandle, fileName) {
  try {
    const idxHandle = await rootHandle.getFileHandle(fileName, { create: false });
    const idxFile = await idxHandle.getFile();
    const parsed = JSON.parse(await idxFile.text());
    if (Array.isArray(parsed?.entries)) {
      return parsed;
    }
  } catch {
    // Ficheiro de índice ausente ou ilegível
  }
  return null;
}

async function writeNetworkIndexFile(rootHandle, entries) {
  const sorted = [...entries].sort((a, b) => (b.updated_at || "").localeCompare(a.updated_at || ""));
  const indexData = {
    schema: "secpolai.network.index.v2",
    updated_at: new Date().toISOString(),
    total: sorted.length,
    entries: sorted
  };
  const serialized = JSON.stringify(indexData, null, 2);

  try {
    const idxHandle = await rootHandle.getFileHandle(NETWORK_INDEX_FILENAME, { create: true });
    const writable = await idxHandle.createWritable();
    await writable.write(serialized);
    await writable.close();
  } catch {
    // Sem permissão de escrita ou bloqueio temporário
  }

  // Manter espelho de retrocompatibilidade com clientes do Sprint 2
  try {
    const legacyHandle = await rootHandle.getFileHandle(LEGACY_NETWORK_INDEX_FILENAME, { create: true });
    const writableLegacy = await legacyHandle.createWritable();
    await writableLegacy.write(serialized);
    await writableLegacy.close();
  } catch {
    // Ignorar falha no espelho legado
  }

  return sorted;
}

export async function syncCaseToNetworkFolder(rootHandle, pkg, options = {}) {
  const { previousFolder = null, previousFileName = null, forceOverwrite = false, closureFile = null, attachmentBlobs = [] } = options;
  const subHandles = await ensureNetworkSubfolders(rootHandle);

  const exp = pkg.expediente || {};
  const folderInfo = mapStateToFolderInfo(exp.estado);
  const targetDir = subHandles[folderInfo.state];

  const baseId = sanitizeFileName(exp.ref_siop_d || exp.id);
  const fileName = `${baseId}__${sanitizeFileName(exp.id)}.secpol.json`;

  if (!forceOverwrite) {
    try {
      const existingHandle = await targetDir.getFileHandle(fileName);
      const existingFile = await existingHandle.getFile();
      const existingPkg = JSON.parse(await existingFile.text());
      const remoteUpdated = existingPkg?.expediente?.updated_at || "";
      const loadedRemoteAt = exp._loaded_remote_updated_at || "";
      if (remoteUpdated && loadedRemoteAt && remoteUpdated > loadedRemoteAt) {
        return {
          conflict: true,
          fileName,
          folder: folderInfo.folder,
          remoteUpdated,
          remoteDevice: existingPkg.exported_by_user || existingPkg.exported_by_device || "outro posto"
        };
      }
    } catch {
      // Ficheiro ainda não existe
    }
  }

  const updatedPkg = {
    ...pkg,
    exported_at: new Date().toISOString(),
    exported_by_device: getOrCreateDeviceId(),
    exported_by_user: exp.operador_responsavel || "",
    network_location: {
      folder: folderInfo.folder,
      state: folderInfo.state,
      fileName
    }
  };
  const payload = JSON.stringify(updatedPkg, null, 2);
  updatedPkg.package_sha256 = await sha256HexFromString(payload);

  let closureNetworkFile = exp.encerramento?.ficheiro_rede || null;
  if (closureFile) {
    const extMatch = (closureFile.name || "").match(/(\.[a-zA-Z0-9]{1,8})$/);
    const ext = extMatch ? extMatch[1].toLowerCase() : ".msg";
    closureNetworkFile = `${baseId}__${sanitizeFileName(exp.id)}_encerramento${ext}`;
    const pfh = await targetDir.getFileHandle(closureNetworkFile, { create: true });
    const pwr = await pfh.createWritable();
    await pwr.write(await closureFile.arrayBuffer());
    await pwr.close();
    updatedPkg.network_location.closureFileName = closureNetworkFile;
    if (updatedPkg.expediente?.encerramento) {
      updatedPkg.expediente.encerramento.ficheiro_rede = closureNetworkFile;
    }
  }

  if (Array.isArray(attachmentBlobs) && attachmentBlobs.length > 0) {
    const anexosDirName = `${baseId}__${sanitizeFileName(exp.id)}_anexos`;
    const anexosDir = await targetDir.getDirectoryHandle(anexosDirName, { create: true });
    for (const item of attachmentBlobs) {
      if (!item?.data_base64 || !item?.nome) continue;
      const safeName = sanitizeFileName(item.nome);
      const afh = await anexosDir.getFileHandle(safeName, { create: true });
      const awr = await afh.createWritable();
      const bin = Uint8Array.from(atob(item.data_base64), (c) => c.charCodeAt(0));
      await awr.write(bin);
      await awr.close();
      const metaEntry = (updatedPkg.evidencias_meta || []).find((m) => m.id === item.id);
      if (metaEntry) {
        metaEntry.network_subpath = `${anexosDirName}/${safeName}`;
      }
    }
    updatedPkg.network_location.anexosDir = anexosDirName;
  }

  const finalJsonWithAttachments = JSON.stringify(updatedPkg, null, 2);
  const fh = await targetDir.getFileHandle(fileName, { create: true });
  const writable = await fh.createWritable();
  await writable.write(finalJsonWithAttachments);
  await writable.close();

  if (previousFolder && previousFileName && (previousFolder !== folderInfo.folder || previousFileName !== fileName)) {
    try {
      const oldDir = await rootHandle.getDirectoryHandle(previousFolder);
      await oldDir.removeEntry(previousFileName);
    } catch {
      // Ignorar
    }
  }

  await upsertNetworkIndexEntry(rootHandle, {
    id: exp.id,
    nup_processo: exp.nup_processo || "",
    ref_siop_d: exp.ref_siop_d || exp.id,
    nup_registo: exp.nup_registo || "",
    assunto: exp.assunto || "",
    data_rececao: exp.data_rececao || "",
    data_envio_email: exp.data_envio_email || "",
    data_limite_resposta: exp.data_limite_resposta || "",
    prazo_dias_uteis: exp.prazo_dias_uteis || 10,
    operador_responsavel: exp.operador_responsavel || updatedPkg.exported_by_user || "",
    estado: folderInfo.state,
    folder: folderInfo.folder,
    fileName,
    updated_at: exp.updated_at || updatedPkg.exported_at || "",
    updated_by: updatedPkg.exported_by_user || updatedPkg.exported_by_device || ""
  });

  return {
    conflict: false,
    folder: folderInfo.folder,
    state: folderInfo.state,
    fileName,
    updatedAt: exp.updated_at
  };
}

export async function upsertNetworkIndexEntry(rootHandle, entry) {
  if (!rootHandle || !entry?.id) return [];
  const existingIdx =
    (await readIndexFileFromRoot(rootHandle, NETWORK_INDEX_FILENAME)) ||
    (await readIndexFileFromRoot(rootHandle, LEGACY_NETWORK_INDEX_FILENAME));

  if (!existingIdx || !Array.isArray(existingIdx.entries)) {
    return rebuildNetworkIndex(rootHandle);
  }

  const map = new Map();
  for (const item of existingIdx.entries) {
    if (item?.id) map.set(item.id, item);
  }
  map.set(entry.id, entry);
  return writeNetworkIndexFile(rootHandle, Array.from(map.values()));
}

/**
 * Sincronização incremental da pasta de rede:
 * 1. Lê primeiro `_index.secpol.json` (com migração automática do índice legado ou varrimento inicial se ausente).
 * 2. Compara o campo `updated_at` de cada entrada com o registo local em IndexedDB.
 * 3. Só descarrega/lê os ficheiros `.secpol.json` individuais cujo `updated_at` seja estritamente mais recente.
 */
export async function incrementalSyncFromNetwork(rootHandle) {
  if (!rootHandle) {
    return { entries: [], downloadedCount: 0, skippedCount: 0, fromIndex: false };
  }

  let indexDoc = await readIndexFileFromRoot(rootHandle, NETWORK_INDEX_FILENAME);
  let fromIndex = Boolean(indexDoc);

  if (!indexDoc) {
    const legacyDoc = await readIndexFileFromRoot(rootHandle, LEGACY_NETWORK_INDEX_FILENAME);
    if (legacyDoc) {
      indexDoc = legacyDoc;
      fromIndex = true;
      await writeNetworkIndexFile(rootHandle, legacyDoc.entries);
    }
  }

  let entries = [];
  if (indexDoc && Array.isArray(indexDoc.entries)) {
    entries = indexDoc.entries;
  } else {
    // Primeiro arranque ou índice inexistente: reconstruir índice a partir das pastas e gravar `_index.secpol.json`
    entries = await rebuildNetworkIndex(rootHandle);
    fromIndex = false;
  }

  let downloadedCount = 0;
  let skippedCount = 0;

  for (const item of entries) {
    if (!item?.id || !item?.folder || !item?.fileName) continue;
    const localExisting = await getRecord("expedientes", item.id);
    const localUpdatedAt = localExisting?.updated_at || "";

    if (!isStrictlyNewerTimestamp(item.updated_at, localUpdatedAt)) {
      skippedCount += 1;
      continue;
    }

    try {
      const pkg = await readPackageFromNetworkLocation(rootHandle, item.folder, item.fileName);
      await applyImportedPackage(pkg, localExisting ? localExisting.id : null);
      downloadedCount += 1;
    } catch {
      // Ignorar ficheiro inacessível ou corrompido individualmente
    }
  }

  return {
    entries,
    downloadedCount,
    skippedCount,
    fromIndex
  };
}

export async function rebuildNetworkIndex(rootHandle) {
  const entries = [];
  for (const item of STATE_FOLDERS) {
    let dirHandle;
    try {
      dirHandle = await rootHandle.getDirectoryHandle(item.folder, { create: true });
    } catch {
      continue;
    }

    for await (const [name, handle] of dirHandle.entries()) {
      if (handle.kind !== "file" || !name.endsWith(".secpol.json")) continue;
      try {
        const file = await handle.getFile();
        const pkg = JSON.parse(await file.text());
        const exp = pkg.expediente || {};
        entries.push({
          id: exp.id,
          nup_processo: exp.nup_processo || "",
          ref_siop_d: exp.ref_siop_d || exp.id,
          nup_registo: exp.nup_registo || "",
          assunto: exp.assunto || "",
          data_rececao: exp.data_rececao || "",
          data_envio_email: exp.data_envio_email || "",
          data_limite_resposta: exp.data_limite_resposta || "",
          prazo_dias_uteis: exp.prazo_dias_uteis || 10,
          operador_responsavel: exp.operador_responsavel || pkg.exported_by_user || "",
          estado: item.state,
          folder: item.folder,
          fileName: name,
          updated_at: exp.updated_at || pkg.exported_at || "",
          updated_by: pkg.exported_by_user || pkg.exported_by_device || ""
        });
      } catch {
        // Ignorar JSON malformado
      }
    }
  }

  const sorted = await writeNetworkIndexFile(rootHandle, entries);

  if (sorted.length === 0) {
    const fallbackIdx =
      (await readIndexFileFromRoot(rootHandle, NETWORK_INDEX_FILENAME)) ||
      (await readIndexFileFromRoot(rootHandle, LEGACY_NETWORK_INDEX_FILENAME));
    if (Array.isArray(fallbackIdx?.entries) && fallbackIdx.entries.length > 0) {
      return fallbackIdx.entries;
    }
  }

  return sorted;
}

export async function readPackageFromNetworkLocation(rootHandle, folder, fileName) {
  const dirHandle = await rootHandle.getDirectoryHandle(folder);
  const fileHandle = await dirHandle.getFileHandle(fileName);
  const file = await fileHandle.getFile();
  return JSON.parse(await file.text());
}

export async function wipeNetworkRepository(rootHandle) {
  if (!rootHandle) return 0;
  let deletedCount = 0;
  for (const item of STATE_FOLDERS) {
    try {
      const dirHandle = await rootHandle.getDirectoryHandle(item.folder, { create: false });
      const toDelete = [];
      for await (const [name, handle] of dirHandle.entries()) {
        if (handle.kind === "file" && name.endsWith(".secpol.json")) {
          toDelete.push(name);
        }
      }
      for (const fname of toDelete) {
        await dirHandle.removeEntry(fname);
        deletedCount += 1;
      }
    } catch {
      // Subpasta ainda não existe
    }
  }
  await writeNetworkIndexFile(rootHandle, []);
  return deletedCount;
}

const SOFT_LOCK_TTL_MS = 120 * 1000; // 2 minutos de validade por heartbeat

function getLockFileName(caseId) {
  return `${sanitizeFileName(caseId)}.lock.json`;
}

async function getLocksDirectory(rootHandle, create = true) {
  return rootHandle.getDirectoryHandle(".locks", { create });
}

export async function acquireOrRefreshCaseSoftLock(rootHandle, caseId, operatorName = "") {
  if (!rootHandle || !caseId) return { lockedByOther: false };
  const deviceId = getOrCreateDeviceId();
  const nowMs = Date.now();
  const lockFileName = getLockFileName(caseId);

  try {
    const locksDir = await getLocksDirectory(rootHandle, true);
    let existing = null;
    try {
      const fh = await locksDir.getFileHandle(lockFileName, { create: false });
      const file = await fh.getFile();
      existing = JSON.parse(await file.text());
    } catch {
      existing = null;
    }

    if (existing && existing.device_id && existing.device_id !== deviceId) {
      const expiresMs = Date.parse(existing.expires_at || "");
      if (!Number.isNaN(expiresMs) && expiresMs > nowMs) {
        return {
          lockedByOther: true,
          lock: existing
        };
      }
    }

    const lockPayload = {
      case_id: caseId,
      device_id: deviceId,
      operator: operatorName || existing?.operator || "Operador",
      acquired_at: existing?.device_id === deviceId && existing?.acquired_at ? existing.acquired_at : new Date(nowMs).toISOString(),
      heartbeat_at: new Date(nowMs).toISOString(),
      expires_at: new Date(nowMs + SOFT_LOCK_TTL_MS).toISOString()
    };

    const wfHandle = await locksDir.getFileHandle(lockFileName, { create: true });
    const writable = await wfHandle.createWritable();
    await writable.write(JSON.stringify(lockPayload, null, 2));
    await writable.close();

    return {
      lockedByOther: false,
      lock: lockPayload
    };
  } catch {
    // Em pasta apenas de leitura ou bloqueio transitório, não impedir o acesso local
    return { lockedByOther: false };
  }
}

export async function releaseCaseSoftLock(rootHandle, caseId) {
  if (!rootHandle || !caseId) return;
  const deviceId = getOrCreateDeviceId();
  const lockFileName = getLockFileName(caseId);
  try {
    const locksDir = await getLocksDirectory(rootHandle, false);
    const fh = await locksDir.getFileHandle(lockFileName, { create: false });
    const file = await fh.getFile();
    const existing = JSON.parse(await file.text());
    if (!existing?.device_id || existing.device_id === deviceId) {
      await locksDir.removeEntry(lockFileName);
    }
  } catch {
    // Lock já removido ou inexistente
  }
}
