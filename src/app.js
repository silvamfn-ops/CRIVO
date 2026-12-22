import { SYSTEM_PROMPT_SECPOL, buildUserPrompt } from "./config/prompt.js";
import {
  getOrCreateDeviceId,
  putRecord,
  getRecord,
  getAllRecords,
  getByExpedienteId,
  appendAuditLog
} from "./storage/db.js";
import { sha256HexFromBuffer } from "./storage/crypto.js";
import {
  buildCasePackage,
  savePackageToDirectoryOrDownload,
  parseAndVerifyPackage,
  applyImportedPackage
} from "./storage/share-package.js";
import { analyzeExpediente, listAvailableModels } from "./ai/gemini-client.js";
import { getDefaultChecklist, renderChecklist } from "./ui/checklist.js";
import { DraftsEditor } from "./ui/drafts-editor.js";
import { parseDroppedMessageFile } from "./utils/email-parser.js";

const RAMO_TO_STATE = {
  pedido_dados: "AGUARDA_RESPOSTA_EMAIL",
  elaborar_auto: "ELABORAR_AUTO",
  encaminhamento: "ENCAMINHAMENTO",
  arquivamento: "ARQUIVAMENTO"
};

const RAMO_TO_TAB = {
  pedido_dados: "email",
  elaborar_auto: "auto_noticia",
  encaminhamento: "oficio_envio",
  arquivamento: "arquivamento"
};

let currentCaseId = null;
let currentChecklist = getDefaultChecklist();
let currentEvidences = [];
let sharedDirHandle = null;
let pendingImport = null;

const deviceBadge = document.getElementById("deviceBadge");
const networkBadge = document.getElementById("networkBadge");
const apiKeyInput = document.getElementById("apiKeyInput");
const modelSelect = document.getElementById("modelSelect");
const statusBanner = document.getElementById("statusBanner");
const savedCasesSelect = document.getElementById("savedCasesSelect");

const refSiopInput = document.getElementById("refSiopInput");
const nupInput = document.getElementById("nupInput");
const dataRececaoInput = document.getElementById("dataRececaoInput");
const faseTriagemSelect = document.getElementById("faseTriagemSelect");
const prazoDiasInput = document.getElementById("prazoDiasInput");
const assinaturaInput = document.getElementById("assinaturaInput");
const emailBodyInput = document.getElementById("emailBodyInput");
const evidenceList = document.getElementById("evidenceList");
const checklistContainer = document.getElementById("checklistContainer");
const stateBadge = document.getElementById("stateBadge");

const confidenceBadge = document.getElementById("confidenceBadge");
const outClassificacao = document.getElementById("outClassificacao");
const outNatureza = document.getElementById("outNatureza");
const outEnquadramento = document.getElementById("outEnquadramento");
const outSintese = document.getElementById("outSintese");
const outRiscos = document.getElementById("outRiscos");
const ramoDecisaoSelect = document.getElementById("ramoDecisaoSelect");
const outFullMarkdown = document.getElementById("outFullMarkdown");
const auditLogList = document.getElementById("auditLogList");

const draftsEditor = new DraftsEditor(
  document.getElementById("draftsEditorContainer"),
  document.getElementById("guardrailStatusBadge"),
  () => {}
);

function showBanner(msg, isError = false) {
  statusBanner.textContent = msg;
  statusBanner.className = isError ? "banner error" : "banner";
  setTimeout(() => {
    statusBanner.className = "banner hidden";
  }, 6000);
}

function updateNetworkStatus() {
  if (navigator.onLine) {
    networkBadge.textContent = "Online";
    networkBadge.className = "meta-pill ok";
  } else {
    networkBadge.textContent = "Offline";
    networkBadge.className = "meta-pill";
  }
}

function syncTopbarKpis() {
  const kpiChk = document.getElementById("kpiChecklist");
  const kpiConf = document.getElementById("kpiConfidence");
  const kpiGuard = document.getElementById("kpiGuardrails");
  if (kpiChk) {
    const total = currentChecklist.length || 6;
    const done = currentChecklist.filter((i) => i.presente).length;
    kpiChk.textContent = `${done}/${total}`;
  }
  if (kpiConf) {
    kpiConf.textContent = (confidenceBadge.textContent || "Confiança: ---").replace("Confiança: ", "");
  }
  if (kpiGuard) {
    const badge = document.getElementById("guardrailStatusBadge");
    kpiGuard.textContent = badge ? badge.textContent : "---";
  }
}

function createNewCaseState() {
  currentCaseId = `exp-${Date.now()}`;
  currentChecklist = getDefaultChecklist();
  currentEvidences = [];

  refSiopInput.value = "";
  nupInput.value = "";
  dataRececaoInput.value = new Date().toISOString().slice(0, 10);
  faseTriagemSelect.value = "inicial";
  prazoDiasInput.value = "10";
  assinaturaInput.value = "";
  emailBodyInput.value = "";
  stateBadge.textContent = "INGESTAO_SIOP_D";

  outClassificacao.textContent = "Aguarda análise";
  outNatureza.textContent = "---";
  outEnquadramento.textContent = "---";
  confidenceBadge.textContent = "Confiança: ---";
  outSintese.textContent = "Sem parecer gerado.";
  outRiscos.innerHTML = '<li class="muted">Nenhum risco assinalado.</li>';
  outFullMarkdown.textContent = "O relatório estruturado aparecerá aqui após execução.";
  auditLogList.innerHTML = "";

  renderEvidences();
  refreshChecklist();
  draftsEditor.setDrafts({});
  syncTopbarKpis();
}

function renderEvidences() {
  if (!currentEvidences.length) {
    evidenceList.innerHTML = '<li class="muted">Nenhum anexo associado.</li>';
    return;
  }
  evidenceList.innerHTML = currentEvidences
    .map((ev) => `<li><strong>${ev.nome}</strong> — SHA-256: <code>${ev.sha256}</code></li>`)
    .join("");
}

function refreshChecklist() {
  renderChecklist(checklistContainer, currentChecklist, (idx, checked) => {
    currentChecklist[idx].presente = checked;
    refreshChecklist();
    syncTopbarKpis();
  });
}

async function refreshSavedCasesDropdown() {
  const cases = await getAllRecords("expedientes");
  cases.sort((a, b) => (b.updated_at || "").localeCompare(a.updated_at || ""));
  savedCasesSelect.innerHTML = '<option value="">-- IndexedDB --</option>';
  cases.forEach((c) => {
    const opt = document.createElement("option");
    opt.value = c.id;
    opt.textContent = `${c.ref_siop_d || c.id} [${c.estado}] (${c.fase_triagem})`;
    if (c.id === currentCaseId) opt.selected = true;
    savedCasesSelect.appendChild(opt);
  });
}

async function refreshAuditLogs() {
  if (!currentCaseId) return;
  const logs = await getByExpedienteId("audit_log", currentCaseId);
  logs.sort((a, b) => b.timestamp.localeCompare(a.timestamp));
  auditLogList.innerHTML = logs
    .map((l) => `<li><code>${l.timestamp.slice(0, 19)}</code> [${l.device_id}] <strong>${l.acao}</strong>: ${l.detalhe_sem_pii}</li>`)
    .join("");
}

async function saveCurrentCase(estadoOverride = null) {
  const ramo = ramoDecisaoSelect.value;
  const estado = estadoOverride || stateBadge.textContent || "INGESTAO_SIOP_D";

  const expRecord = {
    id: currentCaseId,
    ref_siop_d: refSiopInput.value.trim(),
    nup_registo: nupInput.value.trim(),
    data_rececao: dataRececaoInput.value,
    fase_triagem: faseTriagemSelect.value,
    prazo_dias_uteis: Number(prazoDiasInput.value) || 10,
    assinatura_seccao: assinaturaInput.value.trim(),
    texto_expediente: emailBodyInput.value,
    ramo_decisao: ramo,
    estado,
    updated_at: new Date().toISOString()
  };

  await putRecord("expedientes", expRecord);
  await putRecord("checklists", {
    id: `chk-${currentCaseId}`,
    expediente_id: currentCaseId,
    items: currentChecklist
  });

  for (const ev of currentEvidences) {
    await putRecord("evidencias_meta", { ...ev, expediente_id: currentCaseId });
  }

  const drafts = draftsEditor.getDrafts();
  await putRecord("minutas", {
    id: `min-${currentCaseId}`,
    expediente_id: currentCaseId,
    ...drafts
  });

  await appendAuditLog(currentCaseId, "GUARDADO_LOCAL", `Estado: ${estado} | Fase: ${expRecord.fase_triagem}`);
  await refreshSavedCasesDropdown();
  await refreshAuditLogs();
  syncTopbarKpis();
  return expRecord;
}

async function loadCaseById(id) {
  const exp = await getRecord("expedientes", id);
  if (!exp) return;

  currentCaseId = exp.id;
  refSiopInput.value = exp.ref_siop_d || "";
  nupInput.value = exp.nup_registo || "";
  dataRececaoInput.value = exp.data_rececao || "";
  faseTriagemSelect.value = exp.fase_triagem || "inicial";
  prazoDiasInput.value = exp.prazo_dias_uteis || 10;
  assinaturaInput.value = exp.assinatura_seccao || "";
  emailBodyInput.value = exp.texto_expediente || "";
  stateBadge.textContent = exp.estado || "INGESTAO_SIOP_D";
  if (exp.ramo_decisao) ramoDecisaoSelect.value = exp.ramo_decisao;

  const chk = await getRecord("checklists", `chk-${id}`);
  currentChecklist = chk?.items || getDefaultChecklist();
  refreshChecklist();

  currentEvidences = await getByExpedienteId("evidencias_meta", id);
  renderEvidences();

  const parecer = await getRecord("pareceres", `par-${id}`);
  if (parecer) {
    applyParecerToUI(parecer.structured, parecer.markdownReport);
  }

  const minutas = await getRecord("minutas", `min-${id}`);
  draftsEditor.setDrafts(minutas || {}, RAMO_TO_TAB[exp.ramo_decisao] || "email");

  await refreshAuditLogs();
  syncTopbarKpis();
}

function stripForbiddenSectionName(text) {
  if (!text) return "";
  return text
    .replace(/^(?:Com os melhores cumprimentos,?[\r\n]+)?(?:A\s+)?Sec[çc][ãa]o\s+de\s+Policiamento\s+e\s+Justi[çc]a\.?[\r\n]*/gim, "")
    .replace(/(?:A\s+)?Sec[çc][ãa]o\s+de\s+Policiamento\s+e\s+Justi[çc]a/gi, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function applyParecerToUI(structured, markdownReport) {
  outClassificacao.textContent = structured.classificacao || "---";
  outNatureza.textContent = structured.natureza_ilicito || "---";
  outEnquadramento.textContent = structured.enquadramento_provisorio || "---";
  confidenceBadge.textContent = `Confiança: ${structured.grau_confianca || "---"}`;
  outSintese.textContent = structured.sintese_factos || "---";

  const riscos = structured.riscos_prazos || [];
  outRiscos.innerHTML = riscos.length
    ? riscos.map((r) => `<li>${r}</li>`).join("")
    : '<li class="muted">Nenhum risco assinalado.</li>';

  if (structured.checklist && structured.checklist.length) {
    currentChecklist = structured.checklist;
    refreshChecklist();
  }

  if (structured.ramo_decisao && RAMO_TO_STATE[structured.ramo_decisao]) {
    ramoDecisaoSelect.value = structured.ramo_decisao;
    stateBadge.textContent = RAMO_TO_STATE[structured.ramo_decisao];
  }

  outFullMarkdown.textContent = markdownReport || "";
  syncTopbarKpis();
}

// Eventos
document.getElementById("btnClearKey").addEventListener("click", () => {
  apiKeyInput.value = "";
  showBanner("Chave API removida da memória.");
});

document.getElementById("btnNewCase").addEventListener("click", () => {
  createNewCaseState();
  showBanner("Novo expediente iniciado localmente.");
});

document.getElementById("btnLoadFixture").addEventListener("click", async () => {
  const res = await fetch("./tests/fixtures-anonimizadas.json");
  const fixtures = await res.json();
  const sample = fixtures[0];
  createNewCaseState();
  refSiopInput.value = sample.ref_siop_d;
  dataRececaoInput.value = sample.data_rececao;
  faseTriagemSelect.value = sample.fase_triagem;
  emailBodyInput.value = sample.texto_expediente;
  showBanner("Caso exemplo anonimizado carregado.");
});

savedCasesSelect.addEventListener("change", async () => {
  if (savedCasesSelect.value) {
    await loadCaseById(savedCasesSelect.value);
  }
});

document.getElementById("evidenceFileInput").addEventListener("change", async (e) => {
  for (const file of e.target.files) {
    const buffer = await file.arrayBuffer();
    const sha256 = await sha256HexFromBuffer(buffer);
    currentEvidences.push({
      id: `ev-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      nome: file.name,
      mime: file.type || "application/octet-stream",
      tamanho_bytes: file.size,
      sha256
    });
  }
  renderEvidences();
  e.target.value = "";
});

document.getElementById("btnSaveLocal").addEventListener("click", async () => {
  await saveCurrentCase();
  showBanner("Expediente guardado no IndexedDB local.");
});

document.getElementById("btnAnalyze").addEventListener("click", async () => {
  const texto = emailBodyInput.value.trim();
  if (!texto) {
    showBanner("Cole o conteúdo da mensagem antes de analisar.", true);
    return;
  }

  const btn = document.getElementById("btnAnalyze");
  btn.disabled = true;
  btn.textContent = "A analisar...";
  stateBadge.textContent = "TRIAGEM_IA";

  try {
    const context = await saveCurrentCase("TRIAGEM_IA");
    context.anexos_meta = currentEvidences;

    const userPrompt = buildUserPrompt(context);
    const { structured, markdownReport } = await analyzeExpediente({
      apiKey: apiKeyInput.value,
      model: modelSelect.value,
      systemPrompt: SYSTEM_PROMPT_SECPOL,
      userPrompt
    });

    const cleanedReport = stripForbiddenSectionName(markdownReport);
    const rawMinutas = structured.minutas || {};
    const cleanedMinutas = {
      email: stripForbiddenSectionName(rawMinutas.email),
      auto_noticia: stripForbiddenSectionName(rawMinutas.auto_noticia),
      oficio_envio: stripForbiddenSectionName(rawMinutas.oficio_envio),
      arquivamento: stripForbiddenSectionName(rawMinutas.arquivamento)
    };
    structured.minutas = cleanedMinutas;

    applyParecerToUI(structured, cleanedReport);

    await putRecord("pareceres", {
      id: `par-${currentCaseId}`,
      expediente_id: currentCaseId,
      structured,
      markdownReport: cleanedReport,
      created_at: new Date().toISOString()
    });

    const preferredTab = RAMO_TO_TAB[structured.ramo_decisao] || "email";
    draftsEditor.setDrafts(cleanedMinutas, preferredTab);

    const nextState = RAMO_TO_STATE[structured.ramo_decisao] || "REVISAO_HUMANA";
    await saveCurrentCase(nextState);
    await appendAuditLog(currentCaseId, "TRIAGEM_IA_CONCLUIDA", `Classificação: ${structured.classificacao}`);
    await refreshAuditLogs();
    showBanner("Triagem jurídico-operacional concluída.");
  } catch (err) {
    await saveCurrentCase("AGUARDA_ANALISE_IA");
    showBanner(err.message, true);
  } finally {
    btn.disabled = false;
    btn.textContent = "Analisar Triagem (IA)";
  }
});

ramoDecisaoSelect.addEventListener("change", () => {
  const ramo = ramoDecisaoSelect.value;
  stateBadge.textContent = RAMO_TO_STATE[ramo] || "REVISAO_HUMANA";
  draftsEditor.activeTab = RAMO_TO_TAB[ramo] || "email";
  draftsEditor.render();
});

document.getElementById("btnShareDir").addEventListener("click", async () => {
  if (!window.showDirectoryPicker) {
    showBanner("O navegador atual não suporta seleção direta de pasta. Use Exportar/Importar Pacote.", true);
    return;
  }
  try {
    sharedDirHandle = await window.showDirectoryPicker({ mode: "readwrite" });
    showBanner(`Pasta partilhada ligada: ${sharedDirHandle.name}`);
  } catch {
    showBanner("Seleção de pasta cancelada.");
  }
});

document.getElementById("btnExportPackage").addEventListener("click", async () => {
  try {
    await saveCurrentCase();
    const pkg = await buildCasePackage(currentCaseId);
    const res = await savePackageToDirectoryOrDownload(pkg, sharedDirHandle);
    await refreshAuditLogs();
    showBanner(`Pacote exportado (${res.method}): ${res.fileName}`);
  } catch (err) {
    showBanner(err.message, true);
  }
});

document.getElementById("fileImportPackage").addEventListener("change", async (e) => {
  const file = e.target.files[0];
  if (!file) return;
  try {
    const result = await parseAndVerifyPackage(file);
    if (result.conflict) {
      pendingImport = result;
      document.getElementById("diffDetails").textContent = result.diffSummary;
      document.getElementById("diffModal").showModal();
    } else {
      const imported = await applyImportedPackage(result.pkg);
      await refreshSavedCasesDropdown();
      await loadCaseById(imported.id);
      showBanner("Pacote importado e verificado com sucesso.");
    }
  } catch (err) {
    showBanner(err.message, true);
  } finally {
    e.target.value = "";
  }
});

document.getElementById("btnCancelImport").addEventListener("click", () => {
  pendingImport = null;
  document.getElementById("diffModal").close();
});

document.getElementById("btnConfirmMerge").addEventListener("click", async () => {
  if (!pendingImport) return;
  const imported = await applyImportedPackage(pendingImport.pkg, pendingImport.existingId);
  pendingImport = null;
  document.getElementById("diffModal").close();
  await refreshSavedCasesDropdown();
  await loadCaseById(imported.id);
  showBanner("Registo local atualizado com o pacote importado.");
});

// Gestão de orientação e vista vertical/horizontal
const btnLayoutMode = document.getElementById("btnLayoutMode");
const LAYOUT_MODES = ["auto", "vertical", "horizontal"];
const LAYOUT_LABELS = {
  auto: "Vista: Auto",
  vertical: "Vista: Vertical",
  horizontal: "Vista: 3 Colunas"
};

function applyLayoutMode(mode) {
  document.body.classList.remove("layout-vertical", "layout-horizontal");
  if (mode === "vertical") document.body.classList.add("layout-vertical");
  if (mode === "horizontal") document.body.classList.add("layout-horizontal");
  localStorage.setItem("secpolai_layout_mode", mode);
  if (btnLayoutMode) {
    btnLayoutMode.textContent = LAYOUT_LABELS[mode] || "Vista: Auto";
  }
}

if (btnLayoutMode) {
  const savedMode = localStorage.getItem("secpolai_layout_mode") || "auto";
  applyLayoutMode(savedMode);
  btnLayoutMode.addEventListener("click", () => {
    const current = localStorage.getItem("secpolai_layout_mode") || "auto";
    const next = LAYOUT_MODES[(LAYOUT_MODES.indexOf(current) + 1) % LAYOUT_MODES.length];
    applyLayoutMode(next);
  });
}

document.querySelectorAll(".btn-collapse").forEach((btn) => {
  btn.addEventListener("click", () => {
    const panel = btn.closest(".panel");
    if (!panel) return;
    const collapsed = panel.classList.toggle("is-collapsed");
    btn.textContent = collapsed ? "▸" : "▾";
  });
});

// Barra lateral recolhível, navegação por foco e FAB
const btnToggleSidebar = document.getElementById("btnToggleSidebar");
if (btnToggleSidebar) {
  btnToggleSidebar.addEventListener("click", () => {
    const collapsed = document.body.classList.toggle("sidebar-collapsed");
    btnToggleSidebar.textContent = collapsed ? "⟩" : "⟨";
  });
}

document.querySelectorAll(".nav-item").forEach((item) => {
  item.addEventListener("click", () => {
    document.querySelectorAll(".nav-item").forEach((n) => n.classList.remove("active"));
    item.classList.add("active");
    const focus = item.dataset.focus || "all";
    document.body.classList.remove("focus-col1", "focus-col2", "focus-col3");
    if (focus !== "all") {
      document.body.classList.add(`focus-${focus}`);
    }
  });
});

const btnFabAnalyze = document.getElementById("btnFabAnalyze");
if (btnFabAnalyze) {
  btnFabAnalyze.addEventListener("click", () => {
    document.getElementById("btnAnalyze")?.click();
  });
}


// Arrastar e largar mensagem de e-mail diretamente para o campo Conteúdo da Mensagem
const emailDropZone = document.getElementById("emailDropZone");
const emailFilePicker = document.getElementById("emailFilePicker");
const btnPickEmailFile = document.getElementById("btnPickEmailFile");

async function ingestEmailFile(file) {
  const parsed = await parseDroppedMessageFile(file);
  const currentText = emailBodyInput.value.trim();

  if (parsed.text) {
    emailBodyInput.value = currentText
      ? `${currentText}\n\n--- Mensagem importada (${parsed.name}) ---\n${parsed.text}`
      : parsed.text;
  }

  if (parsed.date && !dataRececaoInput.value) {
    dataRececaoInput.value = parsed.date;
  }

  if (!refSiopInput.value.trim()) {
    const baseName = file.name.replace(/\.[^.]+$/, "");
    if (baseName) refSiopInput.value = baseName.slice(0, 40);
  }

  const alreadyExists = currentEvidences.some((ev) => ev.sha256 === parsed.sha256);
  if (!alreadyExists) {
    currentEvidences.push({
      id: `ev-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      nome: parsed.name,
      mime: file.type || "message/rfc822",
      tamanho_bytes: parsed.size,
      sha256: parsed.sha256
    });
    renderEvidences();
  }

  if (parsed.warning) {
    showBanner(`${parsed.format}: ${parsed.warning}`, true);
  } else if (parsed.text) {
    showBanner(`E-mail carregado (${parsed.format}): ${parsed.name}`);
  } else {
    showBanner(`Ficheiro ${parsed.name} anexado com SHA-256, mas sem texto legível automático. Cole o conteúdo manualmente.`, true);
  }
}

if (emailDropZone) {
  ["dragenter", "dragover"].forEach((evtName) => {
    emailDropZone.addEventListener(evtName, (e) => {
      e.preventDefault();
      e.stopPropagation();
      emailDropZone.classList.add("is-dragover");
    });
  });

  ["dragleave", "dragend"].forEach((evtName) => {
    emailDropZone.addEventListener(evtName, (e) => {
      e.preventDefault();
      e.stopPropagation();
      emailDropZone.classList.remove("is-dragover");
    });
  });

  emailDropZone.addEventListener("drop", async (e) => {
    e.preventDefault();
    e.stopPropagation();
    emailDropZone.classList.remove("is-dragover");

    const dt = e.dataTransfer;
    if (!dt) return;

    if (dt.files && dt.files.length > 0) {
      for (const file of dt.files) {
        await ingestEmailFile(file);
      }
      return;
    }

    const droppedText = dt.getData("text/plain") || dt.getData("text/uri-list") || "";
    if (droppedText.trim()) {
      const cur = emailBodyInput.value.trim();
      emailBodyInput.value = cur ? `${cur}\n\n${droppedText.trim()}` : droppedText.trim();
      showBanner("Conteúdo arrastado inserido no expediente.");
    }
  });
}

if (btnPickEmailFile && emailFilePicker) {
  btnPickEmailFile.addEventListener("click", () => emailFilePicker.click());
  emailFilePicker.addEventListener("change", async (e) => {
    const files = Array.from(e.target.files || []);
    for (const file of files) {
      await ingestEmailFile(file);
    }
    e.target.value = "";
  });
}


const btnListModels = document.getElementById("btnListModels");
if (btnListModels) {
  btnListModels.addEventListener("click", async () => {
    btnListModels.disabled = true;
    btnListModels.textContent = "...";
    try {
      const models = await listAvailableModels(apiKeyInput.value);
      if (!models.length) {
        showBanner("Nenhum modelo Gemini com generateContent foi devolvido pela API.", true);
        return;
      }
      const currentVal = modelSelect.value;
      modelSelect.innerHTML = "";
      models.forEach((m) => {
        const opt = document.createElement("option");
        opt.value = m.name;
        opt.textContent = m.name;
        if (m.name === currentVal) opt.selected = true;
        modelSelect.appendChild(opt);
      });
      const preferred = models.find((m) => /flash/i.test(m.name)) || models[0];
      if (!models.some((m) => m.name === currentVal) && preferred) {
        modelSelect.value = preferred.name;
      }
      showBanner(`Modelos atualizados (${models.length}): selecionado ${modelSelect.value}.`);
    } catch (err) {
      showBanner(err.message, true);
    } finally {
      btnListModels.disabled = false;
      btnListModels.textContent = "Modelos";
    }
  });
}

// Inicialização
window.addEventListener("online", updateNetworkStatus);
window.addEventListener("offline", updateNetworkStatus);

if ("serviceWorker" in navigator) {
  navigator.serviceWorker.register("./sw.js").catch(() => {});
}

deviceBadge.textContent = `Posto: ${getOrCreateDeviceId()}`;
updateNetworkStatus();
createNewCaseState();
refreshSavedCasesDropdown();
syncTopbarKpis();
