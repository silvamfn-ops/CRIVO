import { sha256HexFromString } from "./crypto.js";
import { getOrCreateDeviceId } from "./db.js";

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

// Persistência do DirectoryHandle no IndexedDB dedicado para reconexão rápida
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
  const opts = { mode: "readwrite" };
  if ((await dirHandle.queryPermission(opts)) === "granted") return true;
  if (requestIfNeeded && (await dirHandle.requestPermission(opts)) === "granted") return true;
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
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-zA-Z0-9._-]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 64) || "expediente";
}

export async function syncCaseToNetworkFolder(rootHandle, pkg, options = {}) {
  const { previousFolder = null, previousFileName = null, forceOverwrite = false } = options;
  const subHandles = await ensureNetworkSubfolders(rootHandle);

  const exp = pkg.expediente || {};
  const folderInfo = mapStateToFolderInfo(exp.estado);
  const targetDir = subHandles[folderInfo.state];

  const baseId = sanitizeFileName(exp.ref_siop_d || exp.id);
  const fileName = `${baseId}__${sanitizeFileName(exp.id)}.secpol.json`;

  // Verificar conflito simultâneo na pasta de destino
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
          remoteDevice: existingPkg.exported_by_device || "outro posto"
        };
      }
    } catch {
      // Ficheiro ainda não existe na pasta de destino
    }
  }

  // Enriquecer pacote com metadados de rede e hash de integridade
  const updatedPkg = {
    ...pkg,
    exported_at: new Date().toISOString(),
    exported_by_device: getOrCreateDeviceId(),
    network_location: {
      folder: folderInfo.folder,
      state: folderInfo.state,
      fileName
    }
  };
  const payload = JSON.stringify(updatedPkg, null, 2);
  updatedPkg.package_sha256 = await sha256HexFromString(payload);
  const finalJson = JSON.stringify(updatedPkg, null, 2);

  const fh = await targetDir.getFileHandle(fileName, { create: true });
  const writable = await fh.createWritable();
  await writable.write(finalJson);
  await writable.close();

  // Se o expediente mudou de pasta de estado, remover da pasta anterior
  if (previousFolder && previousFileName && (previousFolder !== folderInfo.folder || previousFileName !== fileName)) {
    try {
      const oldDir = await rootHandle.getDirectoryHandle(previousFolder);
      await oldDir.removeEntry(previousFileName);
    } catch {
      // Ignorar se já tiver sido movido/removido
    }
  }

  await rebuildNetworkIndex(rootHandle);

  return {
    conflict: false,
    folder: folderInfo.folder,
    state: folderInfo.state,
    fileName,
    updatedAt: exp.updated_at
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
          ref_siop_d: exp.ref_siop_d || exp.id,
          nup_registo: exp.nup_registo || "",
          data_rececao: exp.data_rececao || "",
          data_envio_email: exp.data_envio_email || "",
          data_limite_resposta: exp.data_limite_resposta || "",
          prazo_dias_uteis: exp.prazo_dias_uteis || 10,
          estado: item.state,
          folder: item.folder,
          fileName: name,
          updated_at: exp.updated_at || pkg.exported_at || "",
          updated_by: pkg.exported_by_device || ""
        });
      } catch {
        // Ignorar JSON malformado
      }
    }
  }

  entries.sort((a, b) => (b.updated_at || "").localeCompare(a.updated_at || ""));

  const indexData = {
    schema: "secpolai.network.index.v1",
    updated_at: new Date().toISOString(),
    total: entries.length,
    entries
  };

  try {
    const idxHandle = await rootHandle.getFileHandle("indice_expedientes.json", { create: true });
    const writable = await idxHandle.createWritable();
    await writable.write(JSON.stringify(indexData, null, 2));
    await writable.close();
  } catch {
    // Sem bloqueio se o índice não puder ser escrito
  }

  return entries;
}

export async function readPackageFromNetworkLocation(rootHandle, folder, fileName) {
  const dirHandle = await rootHandle.getDirectoryHandle(folder);
  const fileHandle = await dirHandle.getFileHandle(fileName);
  const file = await fileHandle.getFile();
  const pkg = JSON.parse(await file.text());
  return pkg;
}
