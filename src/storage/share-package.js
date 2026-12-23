import { openDb, getRecord, getAllRecords, getByExpedienteId, putRecord, appendAuditLog, clearAllLocalRecords } from "./db.js";
import { sha256HexFromObject } from "./crypto.js";

export async function buildCasePackage(expedienteId) {
  await openDb();
  const expediente = await getRecord("expedientes", expedienteId);
  if (!expediente) {
    throw new Error("Expediente não encontrado para exportação.");
  }
  const checklists = await getByExpedienteId("checklists", expedienteId);
  const evidencias = await getByExpedienteId("evidencias_meta", expedienteId);
  const evidenciaBlobs = await getByExpedienteId("evidencias_blobs", expedienteId);
  const pareceres = await getByExpedienteId("pareceres", expedienteId);
  const minutas = await getByExpedienteId("minutas", expedienteId);
  const auditLogs = await getByExpedienteId("audit_log", expedienteId);

  const pkg = {
    schema: "secpolai.case.package.v1",
    exported_at: new Date().toISOString(),
    expediente,
    checklists,
    evidencias_meta: evidencias,
    evidencias_blobs: evidenciaBlobs,
    pareceres,
    minutas,
    audit_log: auditLogs
  };
  pkg.package_sha256 = await sha256HexFromObject(pkg);
  return pkg;
}

export async function savePackageToDirectoryOrDownload(pkg, dirHandle) {
  const ref = (pkg?.expediente?.ref_siop_d || pkg?.expediente?.id || "caso").replace(/[^a-zA-Z0-9._-]+/g, "_");
  const fileName = `${ref}.secpol.json`;
  const json = JSON.stringify(pkg, null, 2);

  if (dirHandle) {
    try {
      const fh = await dirHandle.getFileHandle(fileName, { create: true });
      const writable = await fh.createWritable();
      await writable.write(json);
      await writable.close();
      return { method: "pasta_partilhada", fileName };
    } catch {
      // Fallback para download
    }
  }

  const blob = new Blob([json], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = fileName;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  return { method: "download", fileName };
}

export async function parseAndVerifyPackage(file) {
  const text = await file.text();
  const pkg = JSON.parse(text);
  if (!pkg || !pkg.expediente || !pkg.expediente.id) {
    throw new Error("Ficheiro .secpol.json inválido.");
  }

  const existing = await getRecord("expedientes", pkg.expediente.id);
  if (existing && existing.updated_at && pkg.expediente.updated_at && existing.updated_at !== pkg.expediente.updated_at) {
    const diffSummary = [
      `ID: ${pkg.expediente.id}`,
      `Ref SIOP-D: ${pkg.expediente.ref_siop_d || "-"}`,
      `Local updated_at: ${existing.updated_at} (estado: ${existing.estado || "-"})`,
      `Pacote updated_at: ${pkg.expediente.updated_at} (estado: ${pkg.expediente.estado || "-"})`
    ].join("\n");
    return { conflict: true, pkg, existingId: existing.id, diffSummary };
  }

  return { conflict: false, pkg, existingId: existing ? existing.id : null };
}

export async function applyImportedPackage(pkg, targetId = null) {
  const exp = { ...pkg.expediente };
  if (targetId) exp.id = targetId;

  await putRecord("expedientes", exp);
  for (const c of pkg.checklists || []) {
    await putRecord("checklists", { ...c, expediente_id: exp.id });
  }
  for (const ev of pkg.evidencias_meta || []) {
    await putRecord("evidencias_meta", { ...ev, expediente_id: exp.id });
  }
  for (const bl of pkg.evidencias_blobs || []) {
    await putRecord("evidencias_blobs", { ...bl, expediente_id: exp.id });
  }
  for (const p of pkg.pareceres || []) {
    await putRecord("pareceres", { ...p, expediente_id: exp.id });
  }
  for (const m of pkg.minutas || []) {
    await putRecord("minutas", { ...m, expediente_id: exp.id });
  }
  await appendAuditLog(exp.id, "IMPORTADO_PACOTE", `Estado: ${exp.estado || "-"}`);
  return exp;
}


export async function buildFullBackupSnapshot(includeBlobs = true) {
  await openDb();
  const expedientes = await getAllRecords("expedientes");
  const checklists = await getAllRecords("checklists");
  const evidenciasMeta = await getAllRecords("evidencias_meta");
  const evidenciasBlobs = includeBlobs ? await getAllRecords("evidencias_blobs") : [];
  const pareceres = await getAllRecords("pareceres");
  const minutas = await getAllRecords("minutas");
  const auditLog = await getAllRecords("audit_log");

  const snapshot = {
    schema: "crivo.full.backup.v1",
    created_at: new Date().toISOString(),
    include_blobs: Boolean(includeBlobs),
    counts: {
      expedientes: expedientes.length,
      evidencias: evidenciasMeta.length,
      blobs: evidenciasBlobs.length
    },
    stores: {
      expedientes,
      checklists,
      evidencias_meta: evidenciasMeta,
      evidencias_blobs: evidenciasBlobs,
      pareceres,
      minutas,
      audit_log: auditLog
    }
  };
  snapshot.backup_sha256 = await sha256HexFromObject(snapshot);
  return snapshot;
}

export async function restoreFullBackupSnapshot(file, mode = "merge") {
  const text = await file.text();
  const data = JSON.parse(text);

  if (!data || data.schema !== "crivo.full.backup.v1" || !data.stores || !Array.isArray(data.stores.expedientes)) {
    throw new Error("Ficheiro de cópia de segurança CRIVO inválido ou incompatível.");
  }

  await openDb();
  if (mode === "replace") {
    await clearAllLocalRecords();
  }

  const stores = data.stores;
  let restoredCases = 0;
  let skippedOlder = 0;

  for (const exp of stores.expedientes || []) {
    if (!exp?.id) continue;
    if (mode === "merge") {
      const existing = await getRecord("expedientes", exp.id);
      if (existing && existing.updated_at && exp.updated_at && existing.updated_at > exp.updated_at) {
        skippedOlder++;
        continue;
      }
    }
    await putRecord("expedientes", exp);
    restoredCases++;
  }

  const simpleStores = ["checklists", "evidencias_meta", "evidencias_blobs", "pareceres", "minutas", "audit_log"];
  for (const storeName of simpleStores) {
    for (const item of stores[storeName] || []) {
      if (!item?.id) continue;
      await putRecord(storeName, item);
    }
  }

  return {
    totalInFile: (stores.expedientes || []).length,
    restoredCases,
    skippedOlder,
    restoredBlobs: (stores.evidencias_blobs || []).length
  };
}
