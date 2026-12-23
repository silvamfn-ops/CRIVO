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
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-zA-Z0-9._-]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 64) || "expediente";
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
  const finalJson = JSON.stringify(updatedPkg, null, 2);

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
  const finalJsonWithProof = JSON.stringify(updatedPkg, null, 2);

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
          nup_processo: exp.nup_processo || "",
          ref_siop_d: exp.ref_siop_d || exp.id,
          nup_registo: exp.nup_registo || "",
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
    // Sem bloqueio
  }

  if (entries.length === 0) {
    try {
      const idxHandle = await rootHandle.getFileHandle("indice_expedientes.json", { create: false });
      const idxFile = await idxHandle.getFile();
      const parsedIdx = JSON.parse(await idxFile.text());
      if (Array.isArray(parsedIdx?.entries) && parsedIdx.entries.length > 0) {
        return parsedIdx.entries;
      }
    } catch {
      // Sem índice prévio
    }
  }

  return entries;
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
  await rebuildNetworkIndex(rootHandle);
  return deletedCount;
}
