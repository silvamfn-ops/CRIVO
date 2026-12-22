import {
  getOrCreateDeviceId,
  getRecord,
  getByExpedienteId,
  findExpedienteByRef,
  putRecord,
  appendAuditLog
} from "./db.js";
import { sha256HexFromObject } from "./crypto.js";

export async function buildCasePackage(expedienteId) {
  const expediente = await getRecord("expedientes", expedienteId);
  if (!expediente) {
    throw new Error("Expediente não encontrado no armazenamento local.");
  }

  const pareceres = await getByExpedienteId("pareceres", expedienteId);
  const checklists = await getByExpedienteId("checklists", expedienteId);
  const minutas = await getByExpedienteId("minutas", expedienteId);
  const evidencias_meta = await getByExpedienteId("evidencias_meta", expedienteId);
  const audit_log = await getByExpedienteId("audit_log", expedienteId);

  const unsignedPayload = {
    schema_version: "1.0",
    exported_at: new Date().toISOString(),
    origin_device_id: getOrCreateDeviceId(),
    expediente,
    pareceres,
    checklists,
    minutas,
    evidencias_meta,
    audit_log
  };

  const package_sha256 = await sha256HexFromObject(unsignedPayload);
  return { ...unsignedPayload, package_sha256 };
}

export async function savePackageToDirectoryOrDownload(pkg, dirHandle = null) {
  const safeRef = (pkg.expediente.ref_siop_d || pkg.expediente.id)
    .replace(/[^a-zA-Z0-9_-]/g, "_");
  const fileName = `caso-${safeRef}-${pkg.origin_device_id}.secpol.json`;
  const jsonText = JSON.stringify(pkg, null, 2);

  if (dirHandle) {
    const fileHandle = await dirHandle.getFileHandle(fileName, { create: true });
    const writable = await fileHandle.createWritable();
    await writable.write(jsonText);
    await writable.close();
    await appendAuditLog(pkg.expediente.id, "EXPORT_SMB", `Exportado para pasta partilhada: ${fileName}`);
    return { method: "directory", fileName };
  }

  const blob = new Blob([jsonText], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = fileName;
  a.click();
  URL.revokeObjectURL(url);
  await appendAuditLog(pkg.expediente.id, "EXPORT_FILE", `Exportado ficheiro: ${fileName}`);
  return { method: "download", fileName };
}

export async function parseAndVerifyPackage(file) {
  const text = await file.text();
  const parsed = JSON.parse(text);

  if (!parsed.schema_version || !parsed.expediente || !parsed.package_sha256) {
    throw new Error("Formato de pacote .secpol.json inválido.");
  }

  const { package_sha256, ...unsignedPayload } = parsed;
  const computedHash = await sha256HexFromObject(unsignedPayload);

  if (computedHash !== package_sha256) {
    throw new Error("Falha de integridade SHA-256: o pacote foi alterado ou corrompido.");
  }

  const existing = await findExpedienteByRef(parsed.expediente.ref_siop_d);
  if (existing) {
    const diffLines = [
      `Ref. SIOP-D: ${parsed.expediente.ref_siop_d}`,
      `Posto Origem Pacote: ${parsed.origin_device_id} (${parsed.exported_at})`,
      `Estado Local: ${existing.estado} | Fase: ${existing.fase_triagem} | Atualizado: ${existing.updated_at || "---"}`,
      `Estado Pacote: ${parsed.expediente.estado} | Fase: ${parsed.expediente.fase_triagem} | Atualizado: ${parsed.expediente.updated_at || "---"}`
    ];
    return {
      conflict: true,
      existingId: existing.id,
      diffSummary: diffLines.join("\n"),
      pkg: parsed
    };
  }

  return { conflict: false, pkg: parsed };
}

export async function applyImportedPackage(pkg, targetExpedienteId = null) {
  const expId = targetExpedienteId || pkg.expediente.id;
  const importedExp = {
    ...pkg.expediente,
    id: expId,
    updated_at: new Date().toISOString()
  };

  await putRecord("expedientes", importedExp);

  for (const item of pkg.pareceres || []) {
    await putRecord("pareceres", { ...item, expediente_id: expId });
  }
  for (const item of pkg.checklists || []) {
    await putRecord("checklists", { ...item, expediente_id: expId });
  }
  for (const item of pkg.minutas || []) {
    await putRecord("minutas", { ...item, expediente_id: expId });
  }
  for (const item of pkg.evidencias_meta || []) {
    await putRecord("evidencias_meta", { ...item, expediente_id: expId });
  }
  for (const item of pkg.audit_log || []) {
    await putRecord("audit_log", { ...item, expediente_id: expId });
  }

  await appendAuditLog(
    expId,
    "IMPORT_PACKAGE",
    `Importado pacote de ${pkg.origin_device_id} (SHA-256 verificado)`
  );

  return importedExp;
}
