import { SYSTEM_PROMPT_SECPOL, buildUserPrompt } from "./config/prompt.js";
import {
  getOrCreateDeviceId,
  putRecord,
  getRecord,
  getAllRecords,
  getByExpedienteId,
  appendAuditLog,
  deleteRecord,
  clearAllLocalRecords
} from "./storage/db.js";
import { sha256HexFromBuffer, searchTreeEntriesAsync } from "./storage/crypto.js";
import {
  buildCasePackage,
  savePackageToDirectoryOrDownload,
  parseAndVerifyPackage,
  applyImportedPackage,
  buildFullBackupSnapshot,
  restoreFullBackupSnapshot
} from "./storage/share-package.js";
import {
  STATE_FOLDERS,
  mapStateToFolderInfo,
  addBusinessDaysISO,
  remainingBusinessDays,
  saveNetworkDirHandle,
  clearSavedNetworkDirHandle,
  loadSavedNetworkDirHandle,
  verifyDirPermission,
  syncCaseToNetworkFolder,
  incrementalSyncFromNetwork,
  rebuildNetworkIndex,
  readPackageFromNetworkLocation,
  wipeNetworkRepository,
  acquireOrRefreshCaseSoftLock,
  releaseCaseSoftLock
} from "./storage/network-tree.js";
import { analyzeExpediente, listAvailableModels } from "./ai/gemini-client.js";
import { getDefaultChecklist, renderChecklist } from "./ui/checklist.js";
import { DraftsEditor } from "./ui/drafts-editor.js";
import { parseDroppedMessageFile } from "./utils/email-parser.js";
import { extractPdfTextOffline } from "./utils/pdf-extractor.js";
import { sortCronologiaMensagens, hasPedidoDadosEnviado, avaliarSugestaoArquivamento } from "./utils/sugestao-arquivamento.js";
import {
  carregarBaseDadosMP,
  determinarServicoMP,
  listarConcelhosDisponiveis
} from "./utils/mp-resolver.js";

const MAX_INLINE_ATTACHMENT_BYTES = 5 * 1024 * 1024; // 5 MB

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

const STORAGE_KEYS = {
  USERS: "secpolai_users_list_v1",
  ACTIVE_USER: "secpolai_active_user",
  ONLY_MY_RECORDS: "secpolai_only_my_records",
  SAVED_API_KEY: "secpolai_saved_api_key",
  SAVED_MODEL: "secpolai_saved_model"
};

let currentCaseId = null;
let currentChecklist = getDefaultChecklist();
let currentEvidences = [];
let currentClosureFile = null;
let currentMessages = [];
let currentUltimaMensagemIgnoradaId = null;
let currentDecisoesArquivamento = [];
let activeArchiveSuggestion = null;
let analysisStale = false;
let removedEvidenceIds = [];
let sharedDirHandle = null;
let pendingImport = null;
let currentNetworkMeta = { folder: null, fileName: null, loadedRemoteUpdatedAt: null };
let activeSoftLockCaseId = null;
let mpDatabaseCache = null;
let currentMpResolution = null;
let softLockHeartbeatTimer = null;

function stopSoftLockHeartbeat() {
  if (softLockHeartbeatTimer) {
    clearInterval(softLockHeartbeatTimer);
    softLockHeartbeatTimer = null;
  }
}

async function releaseActiveSoftLockIfAny() {
  stopSoftLockHeartbeat();
  if (activeSoftLockCaseId && sharedDirHandle) {
    const prevId = activeSoftLockCaseId;
    activeSoftLockCaseId = null;
    await releaseCaseSoftLock(sharedDirHandle, prevId);
  } else {
    activeSoftLockCaseId = null;
  }
}

async function startOrVerifyCaseSoftLock(caseId) {
  if (!caseId || !sharedDirHandle) return { lockedByOther: false };
  if (!(await verifyDirPermission(sharedDirHandle, false))) return { lockedByOther: false };

  if (activeSoftLockCaseId && activeSoftLockCaseId !== caseId) {
    await releaseActiveSoftLockIfAny();
  }

  const res = await acquireOrRefreshCaseSoftLock(sharedDirHandle, caseId, getActiveUser());
  if (res.lockedByOther) {
    stopSoftLockHeartbeat();
    activeSoftLockCaseId = null;
    const who = res.lock?.operator || res.lock?.device_id || "outro posto";
    const dev = res.lock?.device_id ? ` (${res.lock.device_id})` : "";
    showBanner(`Aviso de edição simultânea: expediente aberto por ${who}${dev}. Evite sobrepor alterações.`, true);
    return res;
  }

  activeSoftLockCaseId = caseId;
  stopSoftLockHeartbeat();
  softLockHeartbeatTimer = setInterval(async () => {
    if (!activeSoftLockCaseId || !sharedDirHandle) {
      stopSoftLockHeartbeat();
      return;
    }
    await acquireOrRefreshCaseSoftLock(sharedDirHandle, activeSoftLockCaseId, getActiveUser());
  }, 45 * 1000);

  return res;
}
const collapsedGroups = new Set();

const deviceBadge = document.getElementById("deviceBadge");
const networkBadge = document.getElementById("networkBadge");
const networkFolderStatus = document.getElementById("networkFolderStatus");
const caseTreeContainer = document.getElementById("caseTreeContainer");
const apiKeyInput = document.getElementById("apiKeyInput");
const modelSelect = document.getElementById("modelSelect");
const statusBanner = document.getElementById("statusBanner");

const activeUserSelect = document.getElementById("activeUserSelect");
const chkOnlyMyRecords = document.getElementById("chkOnlyMyRecords");
const chkSettingsOnlyMyRecords = document.getElementById("chkSettingsOnlyMyRecords");
const chkRememberApiKey = document.getElementById("chkRememberApiKey");

const cockpitView = document.getElementById("cockpitView");
const settingsView = document.getElementById("settingsView");

const nupProcessoInput = document.getElementById("nupProcessoInput");
const refSiopInput = document.getElementById("refSiopInput");
const nupInput = document.getElementById("nupInput");
const dataRececaoInput = document.getElementById("dataRececaoInput");
const faseTriagemSelect = document.getElementById("faseTriagemSelect");
const prazoDiasInput = document.getElementById("prazoDiasInput");
const dataEnvioEmailInput = document.getElementById("dataEnvioEmailInput");
const dataLimiteInput = document.getElementById("dataLimiteInput");
const operadorInput = document.getElementById("operadorInput");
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

// --- GESTÃO DE UTILIZADORES E ISOLAMENTO DE REGISTOS ---
function getUsersList() {
  try {
    const raw = JSON.parse(localStorage.getItem(STORAGE_KEYS.USERS) || "[]");
    if (Array.isArray(raw) && raw.length > 0) return raw;
  } catch {
    // fallback
  }
  const defaultUser = `Operador (${getOrCreateDeviceId()})`;
  localStorage.setItem(STORAGE_KEYS.USERS, JSON.stringify([defaultUser]));
  return [defaultUser];
}

function saveUsersList(list) {
  localStorage.setItem(STORAGE_KEYS.USERS, JSON.stringify(list));
}

function getActiveUser() {
  const users = getUsersList();
  const saved = localStorage.getItem(STORAGE_KEYS.ACTIVE_USER);
  if (saved && users.includes(saved)) return saved;
  localStorage.setItem(STORAGE_KEYS.ACTIVE_USER, users[0]);
  return users[0];
}

function setActiveUser(userName) {
  localStorage.setItem(STORAGE_KEYS.ACTIVE_USER, userName);
  if (operadorInput && (!operadorInput.value || currentCaseId?.startsWith("exp-"))) {
    operadorInput.value = userName;
  }
  renderUsersUI();
  syncTopbarKpis();
}

function isOnlyMyRecordsEnabled() {
  const val = localStorage.getItem(STORAGE_KEYS.ONLY_MY_RECORDS);
  return val === "true";
}

function setOnlyMyRecordsEnabled(enabled) {
  localStorage.setItem(STORAGE_KEYS.ONLY_MY_RECORDS, enabled ? "true" : "false");
  if (chkOnlyMyRecords) chkOnlyMyRecords.checked = enabled;
  if (chkSettingsOnlyMyRecords) chkSettingsOnlyMyRecords.checked = enabled;
}

function renderUsersUI() {
  const users = getUsersList();
  const active = getActiveUser();

  if (activeUserSelect) {
    activeUserSelect.innerHTML = users
      .map((u) => `<option value="${u.replace(/"/g, "&quot;")}" ${u === active ? "selected" : ""}>${u}</option>`)
      .join("");
  }

  const usersCountChip = document.getElementById("settingsUsersCountChip");
  if (usersCountChip) {
    usersCountChip.textContent = `${users.length} ${users.length === 1 ? "utilizador" : "utilizadores"}`;
  }

  const settingsUsersList = document.getElementById("settingsUsersList");
  if (settingsUsersList) {
    settingsUsersList.innerHTML = "";
    users.forEach((u) => {
      const li = document.createElement("li");
      if (u === active) li.className = "is-active-user";
      li.innerHTML = `
        <span><strong>${u}</strong> ${u === active ? '<span class="chip chip-ok" style="margin-left:6px;">Ativo</span>' : ""}</span>
        <div style="display:flex; gap:6px;">
          ${u !== active ? `<button type="button" class="btn btn-secondary btn-small btn-select-user">Selecionar</button>` : ""}
          ${users.length > 1 ? `<button type="button" class="btn btn-ghost btn-small btn-del-user">Remover</button>` : ""}
        </div>
      `;
      const btnSel = li.querySelector(".btn-select-user");
      if (btnSel) {
        btnSel.addEventListener("click", async () => {
          setActiveUser(u);
          await refreshCaseTree();
          showBanner(`Utilizador ativo alterado para: ${u}`);
        });
      }
      const btnDel = li.querySelector(".btn-del-user");
      if (btnDel) {
        btnDel.addEventListener("click", async () => {
          const updated = getUsersList().filter((item) => item !== u);
          saveUsersList(updated);
          if (getActiveUser() === u) {
            setActiveUser(updated[0]);
          } else {
            renderUsersUI();
          }
          await refreshCaseTree();
          showBanner(`Utilizador "${u}" removido.`);
        });
      }
      settingsUsersList.appendChild(li);
    });
  }
}

// --- NAVEGAÇÃO ENTRE COCKPIT E CONFIGURAÇÕES ---
function switchMainView(viewName, focusCol = "all") {
  document.querySelectorAll(".nav-item").forEach((n) => n.classList.remove("active"));
  if (viewName === "settings") {
    cockpitView.classList.add("hidden");
    settingsView.classList.remove("hidden");
    document.querySelector('.nav-item[data-view="settings"]')?.classList.add("active");
    syncSettingsPanelStatus();
  } else {
    settingsView.classList.add("hidden");
    cockpitView.classList.remove("hidden");
    document.body.classList.remove("focus-col1", "focus-col2", "focus-col3");
    if (focusCol !== "all") {
      document.body.classList.add(`focus-${focusCol}`);
    }
    document
      .querySelector(`.nav-item[data-view="cockpit"][data-focus="${focusCol}"]`)
      ?.classList.add("active");
  }
}

async function syncSettingsPanelStatus() {
  const folderNameEl = document.getElementById("settingsFolderName");
  const folderPermEl = document.getElementById("settingsFolderPerm");
  const netChip = document.getElementById("settingsNetStatusChip");

  if (sharedDirHandle) {
    const hasPerm = await verifyDirPermission(sharedDirHandle, false);
    if (folderNameEl) folderNameEl.textContent = sharedDirHandle.name;
    if (folderPermEl) {
      folderPermEl.textContent = hasPerm
        ? "Ativa (Leitura e Escrita autorizadas)"
        : "Pendente de reautorização nesta sessão (clique em Reativar Permissão)";
    }
    if (netChip) {
      netChip.textContent = hasPerm ? "Ligada" : "Reativar";
      netChip.className = hasPerm ? "chip chip-ok" : "chip chip-warn";
    }
  } else {
    if (folderNameEl) folderNameEl.textContent = "Nenhuma pasta de rede selecionada (Modo Local)";
    if (folderPermEl) folderPermEl.textContent = "Sem pasta associada";
    if (netChip) {
      netChip.textContent = "Não ligada";
      netChip.className = "chip chip-warn";
    }
  }

  const hasKey = Boolean(apiKeyInput.value.trim());
  const apiChip = document.getElementById("settingsApiChip");
  const topApiChip = document.getElementById("topbarApiStatus");
  const topModelChip = document.getElementById("topbarModelBadge");

  if (apiChip) {
    apiChip.textContent = hasKey ? "Chave configurada" : "Sem chave";
    apiChip.className = hasKey ? "chip chip-ok" : "chip chip-warn";
  }
  if (topApiChip) {
    topApiChip.textContent = hasKey ? "API: Configurada" : "API: Sem chave";
    topApiChip.className = hasKey ? "chip chip-ok" : "chip chip-warn";
  }
  if (topModelChip) {
    topModelChip.textContent = modelSelect.value;
  }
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

function updateNetworkFolderBadge(connected, label = "") {
  if (!networkFolderStatus) return;
  if (connected) {
    networkFolderStatus.textContent = `Rede ligada: ${label}`;
    networkFolderStatus.className = "net-folder-pill";
    networkFolderStatus.title = "Sincronização ativa com subpastas na pasta de rede";
  } else {
    networkFolderStatus.textContent = label || "Rede: Clique para ligar pasta";
    networkFolderStatus.className = "net-folder-pill warn";
    networkFolderStatus.title = "Clique para ligar ou reautorizar a pasta partilhada da rede";
  }
  syncSettingsPanelStatus();
}

function recalculateDeadlineIfNeeded(force = false) {
  const days = Number(prazoDiasInput.value) || 10;
  const baseDate = dataEnvioEmailInput.value || dataRececaoInput.value || new Date().toISOString().slice(0, 10);
  if (force || !dataLimiteInput.value) {
    dataLimiteInput.value = addBusinessDaysISO(baseDate, days);
  }
  syncTopbarKpis();
}

function syncTopbarKpis() {
  const kpiOp = document.getElementById("kpiOperator");
  const kpiChk = document.getElementById("kpiChecklist");
  const kpiConf = document.getElementById("kpiConfidence");
  const kpiDeadline = document.getElementById("kpiDeadline");

  if (kpiOp) {
    kpiOp.textContent = getActiveUser();
  }
  if (kpiChk) {
    const total = currentChecklist.length || 6;
    const done = currentChecklist.filter((i) => i.presente).length;
    kpiChk.textContent = `${done}/${total}`;
  }
  if (kpiConf) {
    kpiConf.textContent = (confidenceBadge.textContent || "Confiança: ---").replace("Confiança: ", "");
  }
  if (kpiDeadline) {
    const estado = stateBadge.textContent || "";
    if (estado === "AGUARDA_RESPOSTA_EMAIL" && dataLimiteInput.value) {
      const rem = remainingBusinessDays(dataLimiteInput.value);
      if (rem === null) {
        kpiDeadline.textContent = dataLimiteInput.value;
      } else if (rem < 0) {
        kpiDeadline.textContent = `Expirado (${Math.abs(rem)} d.u.)`;
      } else {
        kpiDeadline.textContent = `${rem} d.u. (${dataLimiteInput.value.slice(5)})`;
      }
    } else {
      kpiDeadline.textContent = "---";
    }
  }
}

function createNewCaseState() {
  releaseActiveSoftLockIfAny().catch(() => {});
  currentCaseId = `exp-${Date.now()}`;
  currentChecklist = getDefaultChecklist();
  currentEvidences = [];
  currentClosureFile = null;
  currentMessages = [];
  currentUltimaMensagemIgnoradaId = null;
  currentDecisoesArquivamento = [];
  activeArchiveSuggestion = null;
  analysisStale = false;
  removedEvidenceIds = [];
  updateAnalysisStaleBadge();
  renderThreadUI();
  const clDt = document.getElementById("closureDateTimeInput");
  const clTg = document.getElementById("closureTargetInput");
  if (clDt) clDt.value = "";
  if (clTg) clTg.value = "";
  renderClosureUI();
  renderMpCompetenciaUI(null, false);
  currentNetworkMeta = { folder: null, fileName: null, loadedRemoteUpdatedAt: null };

  const today = new Date().toISOString().slice(0, 10);
  if (nupProcessoInput) nupProcessoInput.value = "";
  refSiopInput.value = "";
  nupInput.value = "";
  dataRececaoInput.value = today;
  faseTriagemSelect.value = "inicial";
  prazoDiasInput.value = "10";
  dataEnvioEmailInput.value = "";
  dataLimiteInput.value = addBusinessDaysISO(today, 10);
  if (operadorInput) operadorInput.value = getActiveUser();
  assinaturaInput.value = "";
  emailBodyInput.value = "";
  ramoDecisaoSelect.value = "pedido_dados";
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

function arrayBufferToBase64(buffer) {
  const bytes = new Uint8Array(buffer);
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

async function openOrDownloadAttachment(evId) {
  const ev = currentEvidences.find((item) => item.id === evId);
  if (!ev) return;

  let blobRecord = await getRecord("evidencias_blobs", evId);
  if (!blobRecord && sharedDirHandle && ev.network_subpath && (await verifyDirPermission(sharedDirHandle, false))) {
    try {
      const folderName = currentNetworkMeta.folder || mapStateToFolderInfo(stateBadge.textContent).folder;
      const stDir = await sharedDirHandle.getDirectoryHandle(folderName);
      const [subDirName, fileName] = ev.network_subpath.split("/");
      const subDir = await stDir.getDirectoryHandle(subDirName);
      const fh = await subDir.getFileHandle(fileName);
      const f = await fh.getFile();
      const buf = await f.arrayBuffer();
      blobRecord = {
        id: evId,
        expediente_id: currentCaseId,
        nome: ev.nome,
        mime: ev.mime || f.type || "application/octet-stream",
        data_base64: arrayBufferToBase64(buf)
      };
      await putRecord("evidencias_blobs", blobRecord);
    } catch {
      // fallback abaixo
    }
  }

  if (!blobRecord?.data_base64) {
    showBanner("Este anexo excede o limite de 5 MB ou não tem cópia armazenada (apenas SHA-256).", true);
    return;
  }

  const bin = Uint8Array.from(atob(blobRecord.data_base64), (c) => c.charCodeAt(0));
  const blob = new Blob([bin], { type: blobRecord.mime || ev.mime || "application/octet-stream" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = ev.nome || "anexo";
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}


function renderThreadUI() {
  const ordered = sortCronologiaMensagens(currentMessages);
  const countBadge = document.getElementById("threadCountBadge");
  const previewList = document.getElementById("threadPreviewList");
  const fullList = document.getElementById("threadFullList");

  if (countBadge) countBadge.textContent = String(ordered.length);

  if (previewList) {
    if (!ordered.length) {
      previewList.innerHTML = '<li class="muted">Sem mensagens cronológicas registadas.</li>';
    } else {
      previewList.innerHTML = ordered
        .slice(-3)
        .map((m) => {
          const dirLabel = m.direcao === "saida_seccao" ? "SAÍDA" : "ENTRADA";
          const dt = (m.timestampIso || "").replace("T", " ").slice(0, 16);
          const rawBody = String(m.corpo || "").trim();
          const isBinaryPdf = /^%PDF-\d\.\d/i.test(rawBody) || /[\x00-\x08\x0E-\x1F]/.test(rawBody.slice(0, 120));
          const cleanText = isBinaryPdf
            ? (m.assunto || m.origemImportacao || "Documento PDF anexo (conteúdo binário protegido)")
            : rawBody.replace(/\s+/g, " ");
          const esc = (s) => String(s || "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
          const snippet = esc(cleanText.slice(0, 72));
          return `<li><strong>[${dirLabel}]</strong> <code>${esc(dt)}</code> — ${snippet}${cleanText.length > 72 ? "…" : ""}</li>`;
        })
        .join("");
    }
  }

  if (fullList) {
    if (!ordered.length) {
      fullList.innerHTML = '<p class="muted">Nenhuma mensagem registada nesta thread.</p>';
    } else {
      fullList.innerHTML = ordered
        .map((m) => {
          const isOut = m.direcao === "saida_seccao";
          const badge = isOut ? "Saída da Secção" : "Entrada / Denunciante";
          const dt = (m.timestampIso || "").replace("T", " ").slice(0, 19);
          const esc = (s) => String(s || "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
          return `
            <div style="border:1px solid #cbd5e1; border-radius:8px; padding:10px; background:${isOut ? "#f0fdf4" : "#f8fafc"};">
              <div style="display:flex; justify-content:space-between; font-size:12px; margin-bottom:4px;">
                <strong>${badge} ${m.remetente ? `(${esc(m.remetente)})` : ""}</strong>
                <code>${esc(dt)}</code>
              </div>
              ${m.assunto ? `<div style="font-size:12px; margin-bottom:4px;"><strong>Assunto:</strong> ${esc(m.assunto)}</div>` : ""}
              <pre style="white-space:pre-wrap; font-family:inherit; font-size:12px; margin:0;">${esc(m.corpo)}</pre>
            </div>
          `;
        })
        .join("");
    }
  }
}

function getCurrentPedidoDadosStatus() {
  return hasPedidoDadosEnviado({
    data_envio_email: dataEnvioEmailInput?.value || "",
    mensagens_cronologicas: currentMessages
  });
}

function checkAndPromptArchiveSuggestion({ forceOpen = false } = {}) {
  const modal = document.getElementById("archiveSuggestionModal");
  if (!modal) return null;

  const currentEstado = stateBadge?.textContent || "INGESTAO_SIOP_D";
  const sugestao = avaliarSugestaoArquivamento({
    mensagens: currentMessages,
    textoFallback: emailBodyInput?.value || "",
    dataRececaoFallback: dataRececaoInput?.value || "",
    pedidoDadosEnviado: getCurrentPedidoDadosStatus(),
    estadoAtual: currentEstado,
    ultimaMensagemIgnoradaId: forceOpen ? null : currentUltimaMensagemIgnoradaId
  });

  if (!sugestao.elegivel) {
    activeArchiveSuggestion = null;
    return sugestao;
  }

  activeArchiveSuggestion = sugestao;
  const chip = document.getElementById("archSugConfidenceChip");
  const metaLine = document.getElementById("archSugMetaLine");
  const motivoEl = document.getElementById("archSugMotivo");
  const excertoEl = document.getElementById("archSugExcerto");
  const justEl = document.getElementById("archSugJustificacao");

  if (chip) {
    chip.textContent = `Confiança: ${sugestao.confianca.toUpperCase()}`;
    chip.className = sugestao.confianca === "alta" ? "chip chip-ok" : "chip chip-warn";
  }
  if (metaLine) {
    const dt = (sugestao.dataUltimaMensagemIso || "").replace("T", " ").slice(0, 16) || "-";
    metaLine.textContent = `FileDoc: ${nupInput?.value?.trim() || "N/D"} · Última entrada: ${dt} · Pedido de dados prévio: Não registado`;
  }
  if (motivoEl) motivoEl.textContent = sugestao.motivoCurto;
  if (excertoEl) excertoEl.textContent = sugestao.excerto || "";
  if (justEl) justEl.value = "";

  if (!modal.open) {
    modal.showModal();
  }
  return sugestao;
}


function updateAnalysisStaleBadge() {
  const btnAnalyze = document.getElementById("btnAnalyze");
  const badge = document.getElementById("confidenceBadge");
  if (analysisStale) {
    if (btnAnalyze) btnAnalyze.textContent = "Reanalisar Triagem (IA)";
    if (badge && !badge.textContent.includes("Desatualizado")) {
      badge.className = "chip chip-warn";
      badge.title = "Foram alterados ou removidos anexos após a última análise.";
    }
  } else {
    if (btnAnalyze && btnAnalyze.textContent === "Reanalisar Triagem (IA)") {
      btnAnalyze.textContent = "Analisar Triagem (IA)";
    }
  }
}

async function removeAttachment(evId, { reanalyze = false } = {}) {
  const ev = currentEvidences.find((item) => item.id === evId);
  if (!ev) return;

  const confirmMsg = reanalyze
    ? `Remover o anexo "${ev.nome}" e executar uma nova análise de triagem (IA)?`
    : `Remover o anexo "${ev.nome}" deste expediente?`;
  if (!window.confirm(confirmMsg)) return;

  currentEvidences = currentEvidences.filter((item) => item.id !== evId);
  if (ev.categoria === "peca_encerramento") {
    currentClosureFile = null;
    renderClosureUI();
  }
  removedEvidenceIds.push(evId);

  try {
    await deleteRecord("evidencias_meta", evId);
    await deleteRecord("evidencias_blobs", evId);
  } catch {
    // Ignorar se não existir no IndexedDB
  }

  analysisStale = true;
  renderEvidences();
  updateAnalysisStaleBadge();

  await appendAuditLog(
    currentCaseId,
    "ANEXO_REMOVIDO",
    `Removido: ${ev.nome} (SHA-256: ${(ev.sha256 || "").slice(0, 12)})`,
    getActiveUser()
  );

  await saveCurrentCase(null, true);
  await refreshAuditLogs();

  if (reanalyze) {
    showBanner(`Anexo "${ev.nome}" removido. A iniciar nova análise...`);
    document.getElementById("btnAnalyze")?.click();
  } else {
    showBanner(`Anexo "${ev.nome}" removido. Clique em "Reanalisar Triagem (IA)" para atualizar o parecer.`, true);
  }
}

function renderEvidences() {
  if (!currentEvidences.length) {
    evidenceList.innerHTML = '<li class="muted">Nenhum anexo associado.</li>';
    return;
  }
  evidenceList.innerHTML = currentEvidences
    .map((ev) => {
      const sizeKb = ev.tamanho_bytes ? ` (${Math.max(1, Math.round(ev.tamanho_bytes / 1024))} KB)` : "";
      const pdfBadge = ev.pdf_is_image_only
        ? ` <span class="chip chip-warn" style="font-size:10px; padding:1px 6px;" title="PDF sem camada de texto selecionável (requer OCR ou transcrição manual)">PDF Imagem (sem texto)</span>`
        : ev.pdf_has_text
          ? ` <span class="chip chip-ok" style="font-size:10px; padding:1px 6px;" title="Texto extraído offline e anonimizado para triagem IA">PDF Texto OK</span>`
          : "";
      const openBtn = ev.has_blob || ev.network_subpath
        ? `<button type="button" class="link-btn btn-open-ev" data-ev-id="${ev.id}" style="margin-left:8px;">Abrir</button>`
        : `<span class="muted" style="margin-left:6px; font-size:11px;">(só hash &gt;5MB)</span>`;
      const removeBtn = `<button type="button" class="link-btn btn-del-ev" data-ev-id="${ev.id}" style="margin-left:6px; color:#b91c1c;">Remover</button>`;
      const removeReanalyzeBtn = `<button type="button" class="link-btn btn-del-reanalyze-ev" data-ev-id="${ev.id}" style="margin-left:6px;">Remover e Reanalisar</button>`;
      return `<li><strong>${ev.nome}</strong>${sizeKb}${pdfBadge} — SHA-256: <code>${(ev.sha256 || "").slice(0, 16)}…</code>${openBtn}${removeBtn}${removeReanalyzeBtn}</li>`;
    })
    .join("");

  evidenceList.querySelectorAll(".btn-open-ev").forEach((btn) => {
    btn.addEventListener("click", () => openOrDownloadAttachment(btn.dataset.evId));
  });
  evidenceList.querySelectorAll(".btn-del-ev").forEach((btn) => {
    btn.addEventListener("click", () => removeAttachment(btn.dataset.evId, { reanalyze: false }));
  });
  evidenceList.querySelectorAll(".btn-del-reanalyze-ev").forEach((btn) => {
    btn.addEventListener("click", () => removeAttachment(btn.dataset.evId, { reanalyze: true }));
  });
}

function refreshChecklist() {
  renderChecklist(checklistContainer, currentChecklist, (idx, checked) => {
    currentChecklist[idx].presente = checked;
    refreshChecklist();
    syncTopbarKpis();
  });
}

function normalizeStateForTree(rawEstado, ramoDecisao) {
  if (STATE_FOLDERS.some((s) => s.state === rawEstado)) return rawEstado;
  if (ramoDecisao && RAMO_TO_STATE[ramoDecisao]) return RAMO_TO_STATE[ramoDecisao];
  return "AGUARDA_RESPOSTA_EMAIL";
}

async function refreshCaseTree() {
  let entries = [];
  let networkReadOk = false;

  if (sharedDirHandle) {
    let hasPerm = await verifyDirPermission(sharedDirHandle, false);
    if (!hasPerm) {
      // Tentar pedir reautorização silenciosa se houver ativação do utilizador
      hasPerm = await verifyDirPermission(sharedDirHandle, true);
    }
    if (hasPerm) {
      networkReadOk = true;
      updateNetworkFolderBadge(true, sharedDirHandle.name);
      const syncResult = await incrementalSyncFromNetwork(sharedDirHandle);
      entries = syncResult.entries;
      // Garantir que registos criados localmente e ainda não escritos na rede também aparecem
      const netIds = new Set(entries.map((e) => e.id));
      const localCases = await getAllRecords("expedientes");
      for (const c of localCases) {
        if (!netIds.has(c.id)) {
          const st = normalizeStateForTree(c.estado, c.ramo_decisao);
          const fInfo = mapStateToFolderInfo(st);
          entries.push({
            id: c.id,
            nup_processo: c.nup_processo || "",
            ref_siop_d: c.ref_siop_d || c.id,
            nup_registo: c.nup_registo || "",
            data_rececao: c.data_rececao || "",
            data_envio_email: c.data_envio_email || "",
            data_limite_resposta: c.data_limite_resposta || "",
            prazo_dias_uteis: c.prazo_dias_uteis || 10,
            operador_responsavel: c.operador_responsavel || "",
            estado: st,
            folder: fInfo.folder,
            fileName: c.network_file_name || null,
            updated_at: c.updated_at || ""
          });
        }
      }
      entries.sort((a, b) => (b.updated_at || "").localeCompare(a.updated_at || ""));
    } else {
      updateNetworkFolderBadge(false, `Clique em "Pasta Rede" p/ ler: ${sharedDirHandle.name}`);
    }
  }

  if (!networkReadOk) {
    const localCases = await getAllRecords("expedientes");
    entries = localCases.map((c) => {
      const st = normalizeStateForTree(c.estado, c.ramo_decisao);
      const fInfo = mapStateToFolderInfo(st);
      return {
        id: c.id,
        nup_processo: c.nup_processo || "",
        ref_siop_d: c.ref_siop_d || c.id,
        nup_registo: c.nup_registo || "",
        data_rececao: c.data_rececao || "",
        data_envio_email: c.data_envio_email || "",
        data_limite_resposta: c.data_limite_resposta || "",
        prazo_dias_uteis: c.prazo_dias_uteis || 10,
        operador_responsavel: c.operador_responsavel || "",
        estado: st,
        folder: fInfo.folder,
        fileName: c.network_file_name || null,
        updated_at: c.updated_at || ""
      };
    });
    entries.sort((a, b) => (b.updated_at || "").localeCompare(a.updated_at || ""));
  }

  const totalBeforeFilter = entries.length;

  // Filtrar registos por utilizador ativo apenas se a opção estiver explicitamente ativa
  if (isOnlyMyRecordsEnabled()) {
    const activeNorm = getActiveUser().trim().toLowerCase();
    entries = entries.filter((e) => {
      const ownerNorm = (e.operador_responsavel || "").trim().toLowerCase();
      return !ownerNorm || ownerNorm === activeNorm;
    });
  }

  const searchQ = (document.getElementById("treeSearchInput")?.value || "").trim();
  if (searchQ) {
    entries = await searchTreeEntriesAsync(entries, searchQ);
  }

  renderCaseTree(entries, { totalBeforeFilter, networkReadOk });
}

const WIN_FOLDER_CLOSED_SVG = `<svg class="win-folder-icon" viewBox="0 0 16 16" fill="none" stroke="#94a3b8" stroke-width="1.35" aria-hidden="true"><path d="M1.75 3.5A1.25 1.25 0 0 1 3 2.25h3.1l1.3 1.4H13A1.25 1.25 0 0 1 14.25 4.9v7.35A1.25 1.25 0 0 1 13 13.5H3a1.25 1.25 0 0 1-1.25-1.25V3.5Z"/></svg>`;
const WIN_FOLDER_OPEN_SVG = `<svg class="win-folder-icon" viewBox="0 0 16 16" fill="none" stroke="#10b981" stroke-width="1.4" aria-hidden="true"><path d="M1.75 3.5A1.25 1.25 0 0 1 3 2.25h3.1l1.3 1.4H13A1.25 1.25 0 0 1 14.25 4.9v1.35H2.4l-.65 6V3.5Z"/><path d="M2.2 6.25h12.1l-1.15 6.3a1 1 0 0 1-.98.82H2.85a1 1 0 0 1-.98-.82l-.32-1.8"/></svg>`;
const WIN_DOC_SVG = `<svg class="win-file-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.35" aria-hidden="true"><path d="M3.25 1.75h6l3.5 3.5v8.5a.75.75 0 0 1-.75.75h-8.75a.75.75 0 0 1-.75-.75v-11.25a.75.75 0 0 1 .75-.75Z"/><path d="M9.25 1.75v3.5h3.5"/><path d="M5.25 8h5.5M5.25 10.75h3.75"/></svg>`;
const WIN_ROOT_SVG = `<svg class="win-folder-icon" viewBox="0 0 16 16" fill="none" stroke="#10b981" stroke-width="1.4" aria-hidden="true"><rect x="2" y="2.5" width="12" height="4.25" rx="1"/><rect x="2" y="9.25" width="12" height="4.25" rx="1"/><circle cx="11.5" cy="4.6" r="0.7" fill="#10b981"/><circle cx="11.5" cy="11.4" r="0.7" fill="#10b981"/></svg>`;

function extractYearMonthParts(item) {
  const raw = (item.data_rececao || item.data_limite_resposta || item.updated_at || "").trim();
  const m = raw.match(/^(\d{4})-(\d{2})/);
  if (m) {
    return { year: m[1], month: m[2], ymKey: `${m[1]}-${m[2]}` };
  }
  return { year: "Sem data", month: "00", ymKey: "sem-data" };
}

function formatMonthLabel(month) {
  const map = {
    "01": "01 · Jan",
    "02": "02 · Fev",
    "03": "03 · Mar",
    "04": "04 · Abr",
    "05": "05 · Mai",
    "06": "06 · Jun",
    "07": "07 · Jul",
    "08": "08 · Ago",
    "09": "09 · Set",
    "10": "10 · Out",
    "11": "11 · Nov",
    "12": "12 · Dez"
  };
  return map[month] || month;
}

function buildLeafButton(item, groupState) {
  const leafBtn = document.createElement("button");
  leafBtn.type = "button";
  leafBtn.className = `tree-leaf ${item.id === currentCaseId ? "active" : ""}`;
  leafBtn.setAttribute("role", "treeitem");

  const nupPrimary = (item.nup_processo || item.nup_registo || "").trim() || item.id;
  const fileDocLabel = (item.nup_registo || "").trim() || nupPrimary;
  const assuntoText = (item.ref_siop_d || "").trim();

  let metaSuffix = "";
  let slaClass = "";
  if (groupState === "AGUARDA_RESPOSTA_EMAIL" && item.data_limite_resposta) {
    const rem = remainingBusinessDays(item.data_limite_resposta);
    if (rem !== null) {
      metaSuffix = String(rem);
      if (rem < 0) slaClass = "sla-exp";
      else if (rem <= 2) slaClass = "sla-warn";
      else slaClass = "sla-ok";
    } else {
      metaSuffix = item.data_limite_resposta.slice(5);
    }
  } else {
    metaSuffix = (item.data_rececao || item.updated_at || "").slice(5, 10) || "-";
  }

  leafBtn.title = `FileDoc: ${fileDocLabel}${item.nup_processo ? ` | NUP: ${item.nup_processo}` : ""}${assuntoText ? ` | Assunto: ${assuntoText}` : ""}
Receção: ${item.data_rececao || "-"} | Limite: ${item.data_limite_resposta || "-"}`;

  leafBtn.innerHTML = `
    <span class="win-tree-branch" aria-hidden="true"></span>
    <span class="win-leaf-main">
      ${WIN_DOC_SVG}
      <span class="tree-leaf-label">${fileDocLabel}</span>
    </span>
    <span class="tree-leaf-right"><span class="tree-leaf-sep">|</span> <span class="tree-leaf-meta ${slaClass}">${metaSuffix}</span></span>
  `;

  leafBtn.addEventListener("click", async () => {
    switchMainView("cockpit", "all");
    await openCaseFromTree(item);
  });

  return leafBtn;
}

function renderCaseTree(entries, meta = {}) {
  if (!caseTreeContainer) return;
  caseTreeContainer.innerHTML = "";

  const totalBeforeFilter = meta.totalBeforeFilter ?? entries.length;
  const hiddenByFilter = Math.max(0, totalBeforeFilter - entries.length);

  const rootName = sharedDirHandle ? sharedDirHandle.name : "Repositório Local (SIOP-D)";
  const rootHeader = document.createElement("div");
  rootHeader.className = "win-tree-root";
  rootHeader.innerHTML = `${WIN_ROOT_SVG}<span class="tree-leaf-ref" title="${rootName}">${rootName}</span><span class="tree-count">${entries.length}</span>`;
  caseTreeContainer.appendChild(rootHeader);

  if (sharedDirHandle && meta.networkReadOk === false) {
    const permNotice = document.createElement("button");
    permNotice.type = "button";
    permNotice.className = "btn btn-accent btn-small btn-block";
    permNotice.style.margin = "6px 0";
    permNotice.textContent = `Autorizar leitura de "${sharedDirHandle.name}"`;
    permNotice.addEventListener("click", () => connectOrAuthorizeNetworkDir(false));
    caseTreeContainer.appendChild(permNotice);
  } else if (hiddenByFilter > 0) {
    const filterNotice = document.createElement("button");
    filterNotice.type = "button";
    filterNotice.className = "btn btn-dark-outline btn-small btn-block";
    filterNotice.style.margin = "6px 0";
    filterNotice.textContent = `Mostrar +${hiddenByFilter} registo(s) de outros operadores`;
    filterNotice.addEventListener("click", async () => {
      setOnlyMyRecordsEnabled(false);
      await refreshCaseTree();
    });
    caseTreeContainer.appendChild(filterNotice);
  }

  for (const group of STATE_FOLDERS) {
    const groupItems = entries.filter((e) => e.estado === group.state);
    const isCollapsed = collapsedGroups.has(group.state);
    const groupEl = document.createElement("div");
    groupEl.className = `tree-group ${isCollapsed ? "is-collapsed" : ""}`;

    const headerBtn = document.createElement("button");
    headerBtn.type = "button";
    headerBtn.className = "tree-group-header";
    headerBtn.setAttribute("role", "treeitem");
    headerBtn.setAttribute("aria-expanded", String(!isCollapsed));
    headerBtn.title = `${group.folder} (${groupItems.length})`;
    headerBtn.innerHTML = `
      <span class="tree-group-title">
        <span class="win-chevron">${isCollapsed ? "▸" : "▾"}</span>
        ${isCollapsed ? WIN_FOLDER_CLOSED_SVG : WIN_FOLDER_OPEN_SVG}
        <span class="tree-leaf-ref">${group.folder}</span>
      </span>
      <span class="tree-count">${groupItems.length}</span>
    `;
    headerBtn.addEventListener("click", () => {
      if (collapsedGroups.has(group.state)) {
        collapsedGroups.delete(group.state);
      } else {
        collapsedGroups.add(group.state);
      }
      renderCaseTree(entries, meta);
    });

    const childrenEl = document.createElement("div");
    childrenEl.className = "tree-children";
    childrenEl.setAttribute("role", "group");

    if (!groupItems.length) {
      childrenEl.innerHTML = `<div class="tree-empty">(pasta vazia)</div>`;
    } else if (groupItems.length <= 2) {
      for (const item of groupItems) {
        childrenEl.appendChild(buildLeafButton(item, group.state));
      }
    } else {
      // Agrupar por Ano e Mês quando há vários expedientes na categoria
      const byYear = new Map();
      for (const item of groupItems) {
        const { year, month } = extractYearMonthParts(item);
        if (!byYear.has(year)) byYear.set(year, new Map());
        const byMonth = byYear.get(year);
        if (!byMonth.has(month)) byMonth.set(month, []);
        byMonth.get(month).push(item);
      }

      const sortedYears = [...byYear.keys()].sort((a, b) => b.localeCompare(a));
      for (const year of sortedYears) {
        const yearKey = `ym:${group.state}:${year}`;
        const yearCollapsed = collapsedGroups.has(yearKey);
        const byMonth = byYear.get(year);
        const yearCount = [...byMonth.values()].reduce((acc, arr) => acc + arr.length, 0);

        const yearEl = document.createElement("div");
        yearEl.className = `tree-subgroup ${yearCollapsed ? "is-collapsed" : ""}`;

        const yearBtn = document.createElement("button");
        yearBtn.type = "button";
        yearBtn.className = "tree-subgroup-header";
        yearBtn.setAttribute("aria-expanded", String(!yearCollapsed));
        yearBtn.innerHTML = `
          <span class="win-tree-branch" aria-hidden="true"></span>
          <span class="tree-group-title">
            <span class="win-chevron">${yearCollapsed ? "▸" : "▾"}</span>
            ${WIN_FOLDER_CLOSED_SVG}
            <span class="tree-leaf-ref">${year}</span>
          </span>
          <span class="tree-count">${yearCount}</span>
        `;
        yearBtn.addEventListener("click", () => {
          if (collapsedGroups.has(yearKey)) collapsedGroups.delete(yearKey);
          else collapsedGroups.add(yearKey);
          renderCaseTree(entries, meta);
        });

        const yearChildren = document.createElement("div");
        yearChildren.className = "tree-children";

        const sortedMonths = [...byMonth.keys()].sort((a, b) => b.localeCompare(a));
        for (const month of sortedMonths) {
          const monthKey = `ym:${group.state}:${year}-${month}`;
          const monthCollapsed = collapsedGroups.has(monthKey);
          const monthItems = byMonth.get(month);

          const monthEl = document.createElement("div");
          monthEl.className = `tree-subgroup ${monthCollapsed ? "is-collapsed" : ""}`;

          const monthBtn = document.createElement("button");
          monthBtn.type = "button";
          monthBtn.className = "tree-subgroup-header";
          monthBtn.setAttribute("aria-expanded", String(!monthCollapsed));
          monthBtn.innerHTML = `
            <span class="win-tree-branch" aria-hidden="true"></span>
            <span class="tree-group-title">
              <span class="win-chevron">${monthCollapsed ? "▸" : "▾"}</span>
              ${WIN_FOLDER_CLOSED_SVG}
              <span class="tree-leaf-ref">${formatMonthLabel(month)}</span>
            </span>
            <span class="tree-count">${monthItems.length}</span>
          `;
          monthBtn.addEventListener("click", () => {
            if (collapsedGroups.has(monthKey)) collapsedGroups.delete(monthKey);
            else collapsedGroups.add(monthKey);
            renderCaseTree(entries, meta);
          });

          const monthChildren = document.createElement("div");
          monthChildren.className = "tree-children";
          for (const item of monthItems) {
            monthChildren.appendChild(buildLeafButton(item, group.state));
          }

          monthEl.appendChild(monthBtn);
          monthEl.appendChild(monthChildren);
          yearChildren.appendChild(monthEl);
        }

        yearEl.appendChild(yearBtn);
        yearEl.appendChild(yearChildren);
        childrenEl.appendChild(yearEl);
      }
    }

    groupEl.appendChild(headerBtn);
    groupEl.appendChild(childrenEl);
    caseTreeContainer.appendChild(groupEl);
  }
}

async function openCaseFromTree(item) {
  if (sharedDirHandle && item.folder && item.fileName && (await verifyDirPermission(sharedDirHandle, false))) {
    try {
      const pkg = await readPackageFromNetworkLocation(sharedDirHandle, item.folder, item.fileName);
      const existing = await getRecord("expedientes", item.id);
      await applyImportedPackage(pkg, existing ? existing.id : null);
      await loadCaseById(item.id);
      currentNetworkMeta = {
        folder: item.folder,
        fileName: item.fileName,
        loadedRemoteUpdatedAt: pkg?.expediente?.updated_at || item.updated_at
      };
      const lockStatus = await startOrVerifyCaseSoftLock(item.id);
      if (!lockStatus.lockedByOther) {
        showBanner(`Expediente carregado da rede (${item.folder}).`);
      }
      await refreshCaseTree();
      return;
    } catch (err) {
      showBanner(`Aviso ao ler da rede (${err.message}); a abrir cópia local.`, true);
    }
  }
  await loadCaseById(item.id);
  await refreshCaseTree();
}

async function refreshAuditLogs() {
  if (!currentCaseId) return;
  const logs = await getByExpedienteId("audit_log", currentCaseId);
  logs.sort((a, b) => b.timestamp.localeCompare(a.timestamp));
  auditLogList.innerHTML = logs
    .map((l) => `<li><code>${l.timestamp.slice(0, 19)}</code> [${l.operador || l.device_id}] <strong>${l.acao}</strong>: ${l.detalhe_sem_pii}</li>`)
    .join("");
}

function nowLocalDateTimeISO() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function parseEmlHeadersFallback(text) {
  const head = text.split(/\r?\n\r?\n/)[0] || "";
  const unfolded = head.replace(/\r?\n[ \t]+/g, " ");
  const toMatch = unfolded.match(/^To:\s*(.+)$/mi);
  const dateMatch = unfolded.match(/^Date:\s*(.+)$/mi);
  let to = toMatch ? toMatch[1].trim() : "";
  let isoLocal = "";
  if (dateMatch) {
    const parsed = new Date(dateMatch[1].trim());
    if (!Number.isNaN(parsed.getTime())) {
      const pad = (n) => String(n).padStart(2, "0");
      isoLocal = `${parsed.getFullYear()}-${pad(parsed.getMonth() + 1)}-${pad(parsed.getDate())}T${pad(parsed.getHours())}:${pad(parsed.getMinutes())}`;
    }
  }
  return { to, isoLocal };
}

function renderClosureUI(savedMeta = null) {
  const statusEl = document.getElementById("closureFileStatus");
  const clearBtn = document.getElementById("btnClearClosureFile");
  if (!statusEl) return;
  const active = currentClosureFile || savedMeta;
  if (!active) {
    statusEl.className = "muted";
    statusEl.textContent = "Arraste para aqui o ficheiro de encerramento (Ofício, Auto de Notícia ou E-mail enviado .msg/.eml/.pdf).";
    clearBtn?.classList.add("hidden");
    return;
  }
  const kb = active.tamanho_bytes ? ` (${Math.max(1, Math.round(active.tamanho_bytes / 1024))} KB)` : "";
  const hashShort = active.sha256 ? ` — SHA-256: <code>${active.sha256.slice(0, 16)}…</code>` : "";
  statusEl.className = "";
  statusEl.innerHTML = `Ficheiro de encerramento: <strong>${active.nome || active.ficheiro_nome}</strong>${kb}${hashShort}`;
  clearBtn?.classList.remove("hidden");
}

async function attachClosureFile(file) {
  if (!file) return;
  const buffer = await file.arrayBuffer();
  const sha256 = await sha256HexFromBuffer(buffer);
  const dtInput = document.getElementById("closureDateTimeInput");
  const tgInput = document.getElementById("closureTargetInput");

  let extractedTo = "";
  let extractedDateLocal = "";
  const isEml = /\.eml$/i.test(file.name) || (file.type || "").includes("rfc822");
  if (isEml) {
    try {
      const parsed = await parseDroppedMessageFile(file);
      const rawText = parsed?.rawText || new TextDecoder("utf-8", { fatal: false }).decode(buffer.slice(0, 65536));
      const hdr = parseEmlHeadersFallback(rawText);
      extractedTo = parsed?.to || hdr.to || "";
      extractedDateLocal = hdr.isoLocal || "";
    } catch {
      // Ignorar falha de leitura de cabeçalhos
    }
  }

  if (tgInput && !tgInput.value.trim() && extractedTo) {
    tgInput.value = extractedTo.slice(0, 160);
  }
  if (dtInput && !dtInput.value) {
    dtInput.value = extractedDateLocal || nowLocalDateTimeISO();
  }

  currentClosureFile = {
    file,
    nome: file.name,
    mime: file.type || "application/octet-stream",
    tamanho_bytes: file.size,
    sha256
  };

  if (!dataEnvioEmailInput.value && dtInput?.value) {
    dataEnvioEmailInput.value = dtInput.value.slice(0, 10);
  }

  const idx = currentEvidences.findIndex((ev) => ev.categoria === "peca_encerramento");
  const evId = idx >= 0 ? currentEvidences[idx].id : `ev-end-${Date.now()}`;
  const canStoreBlob = file.size <= MAX_INLINE_ATTACHMENT_BYTES;
  if (canStoreBlob) {
    await putRecord("evidencias_blobs", {
      id: evId,
      expediente_id: currentCaseId,
      nome: file.name,
      mime: currentClosureFile.mime,
      data_base64: arrayBufferToBase64(buffer)
    });
  }
  const evRecord = {
    id: evId,
    nome: file.name,
    mime: currentClosureFile.mime,
    tamanho_bytes: file.size,
    sha256,
    has_blob: canStoreBlob,
    categoria: "peca_encerramento"
  };
  if (idx >= 0) currentEvidences[idx] = evRecord;
  else currentEvidences.push(evRecord);

  renderEvidences();
  renderClosureUI();
  showBanner(`Ficheiro de encerramento associado: ${file.name}`);
}

const CLOSURE_STATES = new Set(["ELABORAR_AUTO", "ENCAMINHAMENTO", "ARQUIVAMENTO"]);

async function confirmClosureIfNeeded(targetState) {
  if (!CLOSURE_STATES.has(targetState)) return true;
  const dtInput = document.getElementById("closureDateTimeInput");
  if (dtInput && !dtInput.value) {
    dtInput.value = nowLocalDateTimeISO();
  }
  return true;
}

function validateRequiredFileDoc() {
  const val = (nupInput?.value || "").trim();
  if (!val) {
    showBanner("O campo Nº FileDoc é de preenchimento obrigatório.", true);
    nupInput?.focus();
    return false;
  }
  return true;
}

async function saveCurrentCase(estadoOverride = null, syncNetwork = true) {
  const ramo = ramoDecisaoSelect.value;
  const mappedState = estadoOverride || (stateBadge.textContent && stateBadge.textContent !== "INGESTAO_SIOP_D" ? stateBadge.textContent : RAMO_TO_STATE[ramo]);

  if (mappedState === "AGUARDA_RESPOSTA_EMAIL") {
    if (!dataEnvioEmailInput.value) {
      dataEnvioEmailInput.value = new Date().toISOString().slice(0, 10);
    }
    if (!dataLimiteInput.value) {
      dataLimiteInput.value = addBusinessDaysISO(dataEnvioEmailInput.value, Number(prazoDiasInput.value) || 10);
    }
  }

  stateBadge.textContent = mappedState;
  const owner = (operadorInput && operadorInput.value.trim()) || getActiveUser();
  if (operadorInput) operadorInput.value = owner;

  const expRecord = {
    id: currentCaseId,
    nup_processo: (nupProcessoInput?.value || "").trim(),
    ref_siop_d: refSiopInput.value.trim(),
    nup_registo: nupInput.value.trim(),
    data_rececao: dataRececaoInput.value,
    fase_triagem: faseTriagemSelect.value,
    prazo_dias_uteis: Number(prazoDiasInput.value) || 10,
    data_envio_email: dataEnvioEmailInput.value,
    data_limite_resposta: dataLimiteInput.value,
    operador_responsavel: owner,
    assinatura_seccao: assinaturaInput.value.trim(),
    texto_expediente: emailBodyInput.value,
    ramo_decisao: ramo,
    estado: mappedState,
    encerramento: (document.getElementById("closureDateTimeInput")?.value || currentClosureFile || document.getElementById("closureTargetInput")?.value.trim())
      ? {
          data_hora: document.getElementById("closureDateTimeInput")?.value || nowLocalDateTimeISO(),
          destino: (document.getElementById("closureTargetInput")?.value || "").trim(),
          ficheiro_nome: currentClosureFile?.nome || null,
          sha256: currentClosureFile?.sha256 || null
        }
      : null,
    mensagens_cronologicas: sortCronologiaMensagens(currentMessages),
    pedido_dados: {
      enviado: getCurrentPedidoDadosStatus(),
      data_envio: dataEnvioEmailInput.value || null
    },
    ultima_mensagem_ignorada_id: currentUltimaMensagemIgnoradaId,
    auditoria_decisoes_arquivamento: currentDecisoesArquivamento,
    anexos_removidos_ids: removedEvidenceIds,
    analise_desatualizada: analysisStale,
    network_folder: currentNetworkMeta.folder,
    network_file_name: currentNetworkMeta.fileName,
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

  await appendAuditLog(currentCaseId, "GUARDADO", `Estado: ${mappedState} | Limite: ${expRecord.data_limite_resposta || "-"}`, owner);

  if (syncNetwork && sharedDirHandle && (await verifyDirPermission(sharedDirHandle, false))) {
    await startOrVerifyCaseSoftLock(currentCaseId);
    const pkg = await buildCasePackage(currentCaseId);
    pkg.expediente._loaded_remote_updated_at = currentNetworkMeta.loadedRemoteUpdatedAt;
    const blobs = await getByExpedienteId("evidencias_blobs", currentCaseId);
    const syncRes = await syncCaseToNetworkFolder(sharedDirHandle, pkg, {
      previousFolder: currentNetworkMeta.folder,
      previousFileName: currentNetworkMeta.fileName,
      closureFile: currentClosureFile?.file || null,
      attachmentBlobs: blobs
    });
    if (Array.isArray(pkg.evidencias_meta)) {
      for (const m of pkg.evidencias_meta) {
        if (m.network_subpath) {
          await putRecord("evidencias_meta", m);
          const localEv = currentEvidences.find((e) => e.id === m.id);
          if (localEv) localEv.network_subpath = m.network_subpath;
        }
      }
      renderEvidences();
    }

    if (syncRes.conflict) {
      const overwrite = window.confirm(
        `Conflito na pasta de rede (${syncRes.folder}/${syncRes.fileName}): este expediente foi atualizado por ${syncRes.remoteDevice} em ${syncRes.remoteUpdated}. Deseja sobrepor com a sua versão?`
      );
      if (overwrite) {
        const forced = await syncCaseToNetworkFolder(sharedDirHandle, pkg, {
          previousFolder: currentNetworkMeta.folder,
          previousFileName: currentNetworkMeta.fileName,
          forceOverwrite: true
        });
        currentNetworkMeta = {
          folder: forced.folder,
          fileName: forced.fileName,
          loadedRemoteUpdatedAt: expRecord.updated_at
        };
      }
    } else {
      currentNetworkMeta = {
        folder: syncRes.folder,
        fileName: syncRes.fileName,
        loadedRemoteUpdatedAt: expRecord.updated_at
      };
      expRecord.network_folder = syncRes.folder;
      expRecord.network_file_name = syncRes.fileName;
      await putRecord("expedientes", expRecord);
    }
  }

  await refreshCaseTree();
  await refreshAuditLogs();
  syncTopbarKpis();
  return expRecord;
}

async function loadCaseById(id) {
  const exp = await getRecord("expedientes", id);
  if (!exp) return;

  currentCaseId = exp.id;
  if (nupProcessoInput) nupProcessoInput.value = exp.nup_processo || "";
  refSiopInput.value = exp.ref_siop_d || "";
  nupInput.value = exp.nup_registo || "";
  dataRececaoInput.value = exp.data_rececao || "";
  faseTriagemSelect.value = exp.fase_triagem || "inicial";
  prazoDiasInput.value = exp.prazo_dias_uteis || 10;
  dataEnvioEmailInput.value = exp.data_envio_email || "";
  dataLimiteInput.value = exp.data_limite_resposta || "";
  if (operadorInput) operadorInput.value = exp.operador_responsavel || getActiveUser();
  assinaturaInput.value = exp.assinatura_seccao || "";
  emailBodyInput.value = exp.texto_expediente || "";
  stateBadge.textContent = exp.estado || "INGESTAO_SIOP_D";
  if (exp.ramo_decisao) ramoDecisaoSelect.value = exp.ramo_decisao;

  currentNetworkMeta = {
    folder: exp.network_folder || mapStateToFolderInfo(exp.estado).folder,
    fileName: exp.network_file_name || null,
    loadedRemoteUpdatedAt: exp.updated_at || null
  };

  const chk = await getRecord("checklists", `chk-${id}`);
  currentChecklist = chk?.items || getDefaultChecklist();
  refreshChecklist();

  currentEvidences = await getByExpedienteId("evidencias_meta", id);
  renderEvidences();

  const parecer = await getRecord("pareceres", `par-${id}`);
  if (parecer) {
    applyParecerToUI(parecer.structured, parecer.markdownReport);
  } else {
    outClassificacao.textContent = "Aguarda análise";
    outNatureza.textContent = "---";
    outEnquadramento.textContent = "---";
    confidenceBadge.textContent = "Confiança: ---";
    outSintese.textContent = "Sem parecer gerado.";
    outRiscos.innerHTML = '<li class="muted">Nenhum risco assinalado.</li>';
    outFullMarkdown.textContent = "O relatório estruturado aparecerá aqui após execução.";
    renderMpCompetenciaUI(null, false);
  }

  const minutas = await getRecord("minutas", `min-${id}`);
  draftsEditor.setDrafts(minutas || {}, RAMO_TO_TAB[exp.ramo_decisao] || "email");

  currentMessages = Array.isArray(exp.mensagens_cronologicas) ? sortCronologiaMensagens(exp.mensagens_cronologicas) : [];
  currentUltimaMensagemIgnoradaId = exp.ultima_mensagem_ignorada_id || null;
  currentDecisoesArquivamento = Array.isArray(exp.auditoria_decisoes_arquivamento) ? exp.auditoria_decisoes_arquivamento : [];
  removedEvidenceIds = Array.isArray(exp.anexos_removidos_ids) ? exp.anexos_removidos_ids : [];
  analysisStale = Boolean(exp.analise_desatualizada);
  updateAnalysisStaleBadge();
  renderThreadUI();

  currentClosureFile = null;
  const clDt = document.getElementById("closureDateTimeInput");
  const clTg = document.getElementById("closureTargetInput");
  if (clDt) clDt.value = exp.encerramento?.data_hora || "";
  if (clTg) clTg.value = exp.encerramento?.destino || "";
  renderClosureUI(exp.encerramento?.ficheiro_nome ? exp.encerramento : null);

  await refreshAuditLogs();
  syncTopbarKpis();
  checkAndPromptArchiveSuggestion();
}

function stripForbiddenSectionName(text) {
  if (!text) return "";
  return text
    .replace(/^(?:Com os melhores cumprimentos,?[\r\n]+)?(?:A\s+)?Sec[çc][ãa]o\s+de\s+Policiamento\s+e\s+Justi[çc]a\.?[\r\n]*/gim, "")
    .replace(/(?:A\s+)?Sec[çc][ãa]o\s+de\s+Policiamento\s+e\s+Justi[çc]a/gi, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}


async function ensureMpDatabaseLoaded() {
  if (mpDatabaseCache) return mpDatabaseCache;
  try {
    mpDatabaseCache = await carregarBaseDadosMP("./src/data/mp-competencia.json");
    const sel = document.getElementById("mpConcelhoSelect");
    if (sel && sel.options.length <= 1) {
      const concelhos = listarConcelhosDisponiveis(mpDatabaseCache);
      for (const c of concelhos) {
        const opt = document.createElement("option");
        opt.value = c.valor;
        opt.textContent = c.label;
        sel.appendChild(opt);
      }
    }
  } catch (err) {
    console.warn("Erro ao carregar base de dados do MP:", err);
  }
  return mpDatabaseCache;
}

function renderMpCompetenciaUI(res, autoFillDestino = false) {
  currentMpResolution = res || null;
  const box = document.getElementById("mpCompetenciaBox");
  if (!box) return;

  if (!res || !res.aplicavel) {
    box.classList.add("hidden");
    return;
  }

  box.classList.remove("hidden");
  const badge = document.getElementById("mpDetecaoBadge");
  const desigEl = document.getElementById("mpDesignacaoText");
  const comarcaEl = document.getElementById("mpComarcaText");
  const moradaEl = document.getElementById("mpMoradaText");
  const avisoEl = document.getElementById("mpAvisoText");
  const sel = document.getElementById("mpConcelhoSelect");

  if (sel && res.concelho) {
    sel.value = res.concelho;
  }

  if (res.encontrado && res.servico) {
    if (badge) {
      badge.textContent = res.metodoDetecao || "Identificado";
      badge.className = "chip chip-ok";
    }
    if (desigEl) desigEl.textContent = res.servico.designacao;
    if (comarcaEl) comarcaEl.textContent = res.servico.comarca;
    if (moradaEl) moradaEl.textContent = res.servico.morada;
    if (avisoEl) {
      avisoEl.textContent = "";
      avisoEl.classList.add("hidden");
    }
    if (autoFillDestino) {
      const clTg = document.getElementById("closureTargetInput");
      if (clTg && !clTg.value.trim()) {
        clTg.value = res.servico.designacao;
      }
    }
  } else {
    if (badge) {
      badge.textContent = "A confirmar";
      badge.className = "chip chip-warn";
    }
    if (desigEl) desigEl.textContent = "Serviço do MP não determinado automaticamente";
    if (comarcaEl) comarcaEl.textContent = "";
    if (moradaEl) moradaEl.textContent = "";
    if (avisoEl) {
      avisoEl.textContent = res.aviso || "Selecione manualmente o concelho da ocorrência.";
      avisoEl.classList.remove("hidden");
    }
  }
}

async function evaluateAndRenderMpFromParecer(structured, autoFillDestino = false) {
  const dbMp = await ensureMpDatabaseLoaded();
  if (!dbMp || !structured) {
    renderMpCompetenciaUI(null, false);
    return null;
  }
  const gerarAuto = Boolean(
    structured.requer_auto_noticia === true ||
    structured.ramo_decisao === "elaborar_auto" ||
    (structured.minutas && (structured.minutas.auto_noticia || "").trim().length > 0)
  );
  const loc = structured.local_ocorrencia || {};
  const textoFallback = [
    loc.morada_completa || "",
    structured.sintese_factos || "",
    (structured.checklist || []).find((c) => (c.categoria || "").toLowerCase().includes("local"))?.detalhe || "",
    emailBodyInput?.value || ""
  ].join(" | ");

  const res = determinarServicoMP(
    {
      concelho: loc.concelho || "",
      freguesia: loc.freguesia_localidade || "",
      textoLivre: textoFallback,
      gerarAutoNoticia: gerarAuto
    },
    dbMp
  );
  renderMpCompetenciaUI(res, autoFillDestino);
  return res;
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
  evaluateAndRenderMpFromParecer(structured, false);
}

// --- LIGAÇÃO À PASTA DE REDE ---
async function connectOrAuthorizeNetworkDir(forceNewPicker = false) {
  if (!window.showDirectoryPicker) {
    showBanner("O navegador atual não suporta seleção direta de pasta. Use Exportar/Importar Pacote.", true);
    return;
  }
  try {
    if (!forceNewPicker && sharedDirHandle) {
      const ok = await verifyDirPermission(sharedDirHandle, true);
      if (ok) {
        updateNetworkFolderBadge(true, sharedDirHandle.name);
        await refreshCaseTree();
        showBanner(`Pasta de rede reativada: ${sharedDirHandle.name}`);
        return;
      }
    }
    sharedDirHandle = await window.showDirectoryPicker({ mode: "readwrite" });
    await saveNetworkDirHandle(sharedDirHandle);
    updateNetworkFolderBadge(true, sharedDirHandle.name);
    await refreshCaseTree();
    showBanner(`Pasta partilhada ligada: ${sharedDirHandle.name}`);
  } catch {
    showBanner("Ligação à pasta de rede cancelada.");
  }
}

// --- EVENTOS DE CONFIGURAÇÕES & ADMINISTRAÇÃO ---
document.getElementById("btnOpenSettingsTop")?.addEventListener("click", () => switchMainView("settings"));
document.getElementById("btnQuickSettingsUser")?.addEventListener("click", () => switchMainView("settings"));
document.getElementById("btnBackToCockpit")?.addEventListener("click", () => switchMainView("cockpit", "all"));

document.getElementById("btnSettingsPickFolder")?.addEventListener("click", () => connectOrAuthorizeNetworkDir(true));
document.getElementById("btnSettingsReauthFolder")?.addEventListener("click", () => connectOrAuthorizeNetworkDir(false));
document.getElementById("btnSettingsDisconnectFolder")?.addEventListener("click", async () => {
  await clearSavedNetworkDirHandle();
  sharedDirHandle = null;
  updateNetworkFolderBadge(false);
  await refreshCaseTree();
  showBanner("Pasta de rede desligada deste posto.");
});

document.getElementById("btnSaveApiSettings")?.addEventListener("click", () => {
  const key = apiKeyInput.value.trim();
  const model = modelSelect.value;
  localStorage.setItem(STORAGE_KEYS.SAVED_MODEL, model);
  if (chkRememberApiKey?.checked && key) {
    localStorage.setItem(STORAGE_KEYS.SAVED_API_KEY, key);
  } else {
    localStorage.removeItem(STORAGE_KEYS.SAVED_API_KEY);
  }
  syncSettingsPanelStatus();
  showBanner(`Configuração API guardada (Modelo: ${model}).`);
});

document.getElementById("btnClearKey")?.addEventListener("click", () => {
  apiKeyInput.value = "";
  localStorage.removeItem(STORAGE_KEYS.SAVED_API_KEY);
  if (chkRememberApiKey) chkRememberApiKey.checked = false;
  syncSettingsPanelStatus();
  showBanner("Chave API removida.");
});

document.getElementById("btnAddUser")?.addEventListener("click", async () => {
  const input = document.getElementById("newUserNameInput");
  const name = (input?.value || "").trim();
  if (!name) {
    showBanner("Indique o nome/posto do utilizador a adicionar.", true);
    return;
  }
  const users = getUsersList();
  if (!users.includes(name)) {
    users.push(name);
    saveUsersList(users);
  }
  setActiveUser(name);
  if (input) input.value = "";
  await refreshCaseTree();
  showBanner(`Utilizador "${name}" adicionado e selecionado.`);
});

activeUserSelect?.addEventListener("change", async () => {
  setActiveUser(activeUserSelect.value);
  await refreshCaseTree();
  showBanner(`Utilizador ativo: ${activeUserSelect.value}`);
});

chkOnlyMyRecords?.addEventListener("change", async () => {
  setOnlyMyRecordsEnabled(chkOnlyMyRecords.checked);
  await refreshCaseTree();
});

chkSettingsOnlyMyRecords?.addEventListener("change", async () => {
  setOnlyMyRecordsEnabled(chkSettingsOnlyMyRecords.checked);
  await refreshCaseTree();
});

// Cópia de segurança completa (Exportar e Recuperar)
document.getElementById("btnExportFullBackup")?.addEventListener("click", async () => {
  const btn = document.getElementById("btnExportFullBackup");
  if (btn) {
    btn.disabled = true;
    btn.textContent = "A gerar...";
  }
  try {
    const includeBlobs = document.getElementById("chkBackupIncludeBlobs")?.checked ?? true;
    const snapshot = await buildFullBackupSnapshot(includeBlobs);
    const stamp = new Date().toISOString().replace(/[:T]/g, "-").slice(0, 16);
    const fileName = `CRIVO_backup_${stamp}.crivo-backup.json`;
    const json = JSON.stringify(snapshot, null, 2);
    const blob = new Blob([json], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = fileName;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 2000);
    showBanner(`Cópia de segurança exportada (${snapshot.counts.expedientes} expedientes, ${snapshot.counts.blobs} anexos): ${fileName}`);
  } catch (err) {
    showBanner(`Erro ao exportar cópia de segurança: ${err.message}`, true);
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.textContent = "Efetuar Cópia";
    }
  }
});

document.getElementById("fileRestoreFullBackup")?.addEventListener("change", async (e) => {
  const file = e.target.files?.[0];
  if (!file) return;
  try {
    const replaceAll = window.confirm(
      "Pretende SUBSTITUIR toda a base local pelos dados da cópia de segurança?\n\n• Clique em OK para substituir tudo.\n• Clique em Cancelar para apenas INTERCALAR/ATUALIZAR (mantendo registos locais mais recentes)."
    );
    const mode = replaceAll ? "replace" : "merge";
    const res = await restoreFullBackupSnapshot(file, mode);
    const allCases = await getAllRecords("expedientes");
    if (allCases.length > 0) {
      allCases.sort((a, b) => (b.updated_at || "").localeCompare(a.updated_at || ""));
      await loadCaseById(allCases[0].id);
    } else {
      createNewCaseState();
    }
    await refreshCaseTree();
    syncTopbarKpis();
    showBanner(
      `Cópia restaurada (${mode === "replace" ? "substituição" : "merge"}): ${res.restoredCases} de ${res.totalInFile} expedientes recuperados, ${res.restoredBlobs} anexos.`
    );
  } catch (err) {
    showBanner(`Erro ao recuperar cópia de segurança: ${err.message}`, true);
  } finally {
    e.target.value = "";
  }
});

// Repor apenas cache local
document.getElementById("btnResetLocalDb")?.addEventListener("click", async () => {
  const ok = window.confirm(
    "Confirma a limpeza de todos os registos locais (IndexedDB) neste posto? A pasta de rede e os utilizadores serão mantidos."
  );
  if (!ok) return;
  await clearAllLocalRecords();
  createNewCaseState();
  await refreshCaseTree();
  showBanner("Cache local limpa com sucesso.");
});

// Repor Base no Estado Original (Fábrica: local + rede se ligada)
document.getElementById("btnFactoryResetAll")?.addEventListener("click", async () => {
  const hasNet = sharedDirHandle && (await verifyDirPermission(sharedDirHandle, false));
  const msg = hasNet
    ? `ATENÇÃO: Esta ação vai apagar TODOS os registos locais E remover todos os ficheiros de expedientes (.secpol.json) das 4 subpastas na pasta de rede "${sharedDirHandle.name}", repondo a base no estado original. Deseja continuar?`
    : "ATENÇÃO: Esta ação vai apagar TODOS os registos locais e repor a base no estado original (zero expedientes). Deseja continuar?";

  if (!window.confirm(msg)) return;

  await clearAllLocalRecords();
  let netDeleted = 0;
  if (hasNet) {
    netDeleted = await wipeNetworkRepository(sharedDirHandle);
  }
  createNewCaseState();
  await refreshCaseTree();
  showBanner(
    hasNet
      ? `Base reposta no estado original (local limpo e ${netDeleted} ficheiros removidos na pasta de rede).`
      : "Base local reposta no estado original."
  );
});

// --- EVENTOS PRINCIPAIS DO COCKPIT ---
document.getElementById("btnNewCase").addEventListener("click", async () => {
  switchMainView("cockpit", "all");
  createNewCaseState();
  await refreshCaseTree();
  showBanner("Novo expediente iniciado.");
});

document.getElementById("btnLoadFixture").addEventListener("click", async () => {
  switchMainView("cockpit", "all");
  const res = await fetch("./tests/fixtures-anonimizadas.json");
  const fixtures = await res.json();
  const sample = fixtures[0];
  createNewCaseState();
  refSiopInput.value = sample.ref_siop_d;
  dataRececaoInput.value = sample.data_rececao;
  faseTriagemSelect.value = sample.fase_triagem;
  emailBodyInput.value = sample.texto_expediente;
  recalculateDeadlineIfNeeded(true);
  showBanner("Caso exemplo anonimizado carregado.");
});

prazoDiasInput.addEventListener("change", () => recalculateDeadlineIfNeeded(true));
dataEnvioEmailInput.addEventListener("change", () => recalculateDeadlineIfNeeded(true));
dataLimiteInput.addEventListener("change", () => syncTopbarKpis());

document.getElementById("evidenceFileInput").addEventListener("change", async (e) => {
  const pdfWarnings = [];
  let extractedPdfCount = 0;

  for (const file of e.target.files) {
    const buffer = await file.arrayBuffer();
    const sha256 = await sha256HexFromBuffer(buffer);
    const id = `ev-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const canStoreBlob = file.size <= MAX_INLINE_ATTACHMENT_BYTES;

    let pdfMeta = {
      pdf_has_text: false,
      pdf_is_image_only: false,
      pdf_anonymized_text: "",
      pdf_page_count: 0
    };

    const isPdfFile = (file.type || "").toLowerCase() === "application/pdf" || file.name.toLowerCase().endsWith(".pdf");
    if (isPdfFile) {
      const pdfRes = await extractPdfTextOffline(buffer, file.name);
      if (pdfRes.isPdf) {
        pdfMeta = {
          pdf_has_text: pdfRes.hasText,
          pdf_is_image_only: pdfRes.isImageOnly,
          pdf_anonymized_text: pdfRes.anonymizedText || "",
          pdf_page_count: pdfRes.pageCountEstimate || 1
        };
        if (pdfRes.warning) {
          pdfWarnings.push(pdfRes.warning);
        } else if (pdfRes.hasText) {
          extractedPdfCount++;
        }
      }
    }

    if (canStoreBlob) {
      await putRecord("evidencias_blobs", {
        id,
        expediente_id: currentCaseId,
        nome: file.name,
        mime: file.type || (isPdfFile ? "application/pdf" : "application/octet-stream"),
        data_base64: arrayBufferToBase64(buffer)
      });
    }
    currentEvidences.push({
      id,
      nome: file.name,
      mime: file.type || (isPdfFile ? "application/pdf" : "application/octet-stream"),
      tamanho_bytes: file.size,
      sha256,
      has_blob: canStoreBlob,
      ...pdfMeta
    });
  }
  renderEvidences();
  e.target.value = "";

  if (pdfWarnings.length > 0) {
    showBanner(pdfWarnings[0], true);
  } else if (extractedPdfCount > 0) {
    showBanner(`Texto extraído offline e anonimizado de ${extractedPdfCount} anexo(s) PDF para triagem IA.`);
  }
});

document.getElementById("btnSaveLocal").addEventListener("click", async () => {
  if (!validateRequiredFileDoc()) return;
  const targetState = stateBadge.textContent && stateBadge.textContent !== "INGESTAO_SIOP_D"
    ? stateBadge.textContent
    : (RAMO_TO_STATE[ramoDecisaoSelect.value] || "AGUARDA_RESPOSTA_EMAIL");
  if (!(await confirmClosureIfNeeded(targetState))) return;
  const saved = await saveCurrentCase(null, true);
  const netMsg = sharedDirHandle ? ` e sincronizado na rede (${mapStateToFolderInfo(saved.estado).folder})` : " localmente";
  showBanner(`Expediente guardado${netMsg}.`);
});

document.getElementById("btnNextCase").addEventListener("click", async () => {
  if (!emailBodyInput.value.trim() && !refSiopInput.value.trim() && !nupInput.value.trim()) {
    createNewCaseState();
    await refreshCaseTree();
    return;
  }
  if (!validateRequiredFileDoc()) return;
  const targetState = stateBadge.textContent && stateBadge.textContent !== "INGESTAO_SIOP_D"
    ? stateBadge.textContent
    : (RAMO_TO_STATE[ramoDecisaoSelect.value] || "AGUARDA_RESPOSTA_EMAIL");
  await confirmClosureIfNeeded(targetState);
  const saved = await saveCurrentCase(null, true);
  const folderLabel = mapStateToFolderInfo(saved.estado).label;
  createNewCaseState();
  await refreshCaseTree();
  showBanner(`Caso arquivado em "${folderLabel}" (limite: ${saved.data_limite_resposta || "-"}). Pronto para o caso seguinte.`);
});

document.getElementById("btnAnalyze").addEventListener("click", async () => {
  const texto = emailBodyInput.value.trim();
  if (!texto) {
    showBanner("Cole ou arraste o conteúdo da mensagem antes de analisar.", true);
    return;
  }
  if (!apiKeyInput.value.trim()) {
    showBanner("Configure primeiro a Chave API Gemini no separador Configurações & Admin.", true);
    switchMainView("settings");
    return;
  }

  const btn = document.getElementById("btnAnalyze");
  btn.disabled = true;
  btn.textContent = "A analisar...";
  stateBadge.textContent = "TRIAGEM_IA";

  if (!validateRequiredFileDoc()) {
    btn.disabled = false;
    btn.textContent = "Analisar Triagem (IA)";
    return;
  }
  try {
    const context = await saveCurrentCase("TRIAGEM_IA", false);
    // Garantir extração offline de anexos PDF já existentes (ex.: reabertos da rede/cache)
    const pdfRuntimeWarnings = [];
    for (const ev of currentEvidences) {
      const isPdf = (ev.mime || "").toLowerCase() === "application/pdf" || (ev.nome || "").toLowerCase().endsWith(".pdf");
      if (isPdf && !ev.pdf_has_text && !ev.pdf_is_image_only && ev.has_blob) {
        try {
          const blobRec = await getRecord("evidencias_blobs", ev.id);
          if (blobRec?.data_base64) {
            const bin = atob(blobRec.data_base64);
            const bytes = new Uint8Array(bin.length);
            for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
            const pdfRes = await extractPdfTextOffline(bytes.buffer, ev.nome);
            if (pdfRes.isPdf) {
              ev.pdf_has_text = pdfRes.hasText;
              ev.pdf_is_image_only = pdfRes.isImageOnly;
              ev.pdf_anonymized_text = pdfRes.anonymizedText || "";
              ev.pdf_page_count = pdfRes.pageCountEstimate || 1;
            }
          }
        } catch {
          // ignorar falha pontual de leitura de blob
        }
      }
      if (ev.pdf_is_image_only) {
        pdfRuntimeWarnings.push(ev.nome);
      }
    }
    if (pdfRuntimeWarnings.length > 0) {
      renderEvidences();
      showBanner(`Aviso: PDF(s) apenas imagem sem texto selecionável (${pdfRuntimeWarnings.join(", ")}). A análise prossegue com os restantes dados.`, true);
    }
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

    analysisStale = false;
    removedEvidenceIds = [];
    updateAnalysisStaleBadge();
    applyParecerToUI(structured, cleanedReport);
    await evaluateAndRenderMpFromParecer(structured, true);

    await putRecord("pareceres", {
      id: `par-${currentCaseId}`,
      expediente_id: currentCaseId,
      structured,
      markdownReport: cleanedReport,
      created_at: new Date().toISOString()
    });

    const preferredTab = RAMO_TO_TAB[structured.ramo_decisao] || "email";
    draftsEditor.setDrafts(cleanedMinutas, preferredTab);

    const nextState = RAMO_TO_STATE[structured.ramo_decisao] || "AGUARDA_RESPOSTA_EMAIL";
    await saveCurrentCase(nextState, true);
    await appendAuditLog(currentCaseId, "TRIAGEM_IA_CONCLUIDA", `Classificação: ${structured.classificacao}`, getActiveUser());
    await refreshAuditLogs();
    showBanner("Triagem jurídico-operacional concluída e sincronizada.");
  } catch (err) {
    await saveCurrentCase("AGUARDA_RESPOSTA_EMAIL", false);
    showBanner(err.message, true);
  } finally {
    btn.disabled = false;
    btn.textContent = "Analisar Triagem (IA)";
  }
});


document.getElementById("mpConcelhoSelect")?.addEventListener("change", async (e) => {
  const dbMp = await ensureMpDatabaseLoaded();
  if (!dbMp) return;
  const val = e.target.value;
  if (!val) return;
  const res = determinarServicoMP({ concelho: val, gerarAutoNoticia: true }, dbMp);
  renderMpCompetenciaUI(res, false);
});

document.getElementById("btnAplicarMpDestino")?.addEventListener("click", () => {
  if (!currentMpResolution?.encontrado || !currentMpResolution?.servico) {
    showBanner("Selecione primeiro um concelho válido para determinar o DIAP.", true);
    return;
  }
  const clTg = document.getElementById("closureTargetInput");
  if (clTg) {
    clTg.value = currentMpResolution.servico.designacao;
    showBanner(`Destino preenchido: ${currentMpResolution.servico.designacao}`);
  }
});

document.getElementById("btnCopiarMoradaMp")?.addEventListener("click", async () => {
  if (!currentMpResolution?.encontrado || !currentMpResolution?.servico) {
    showBanner("Sem morada de DIAP selecionada para copiar.", true);
    return;
  }
  const texto = `${currentMpResolution.servico.designacao} — ${currentMpResolution.servico.morada}`;
  try {
    await navigator.clipboard.writeText(texto);
    showBanner("Designação e morada do DIAP copiadas para a área de transferência.");
  } catch {
    showBanner("Não foi possível copiar automaticamente para a área de transferência.", true);
  }
});

ramoDecisaoSelect.addEventListener("change", async () => {
  const ramo = ramoDecisaoSelect.value;
  const nextState = RAMO_TO_STATE[ramo] || "AGUARDA_RESPOSTA_EMAIL";
  stateBadge.textContent = nextState;
  const clDt = document.getElementById("closureDateTimeInput");
  if (CLOSURE_STATES.has(nextState) && clDt && !clDt.value) clDt.value = nowLocalDateTimeISO();
  draftsEditor.activeTab = RAMO_TO_TAB[ramo] || "email";
  draftsEditor.render();
  syncTopbarKpis();
});

document.getElementById("btnShareDir").addEventListener("click", () => connectOrAuthorizeNetworkDir(true));
if (networkFolderStatus) {
  networkFolderStatus.addEventListener("click", () => connectOrAuthorizeNetworkDir(false));
}
document.getElementById("btnRefreshTree")?.addEventListener("click", async () => {
  if (sharedDirHandle && !(await verifyDirPermission(sharedDirHandle, true))) {
    await connectOrAuthorizeNetworkDir(false);
    return;
  }
  await refreshCaseTree();
  showBanner("Árvore de expedientes sincronizada com a pasta.");
});

document.getElementById("btnExportPackage").addEventListener("click", async () => {
  try {
    await saveCurrentCase(null, true);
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
      await loadCaseById(imported.id);
      await refreshCaseTree();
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
  await loadCaseById(imported.id);
  await refreshCaseTree();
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

// Barra lateral recolhível, navegação e FAB
const btnToggleSidebar = document.getElementById("btnToggleSidebar");
if (btnToggleSidebar) {
  btnToggleSidebar.addEventListener("click", () => {
    const collapsed = document.body.classList.toggle("sidebar-collapsed");
    btnToggleSidebar.textContent = collapsed ? "⟩" : "⟨";
  });
}

document.querySelectorAll(".nav-item").forEach((item) => {
  item.addEventListener("click", () => {
    const view = item.dataset.view || "cockpit";
    const focus = item.dataset.focus || "all";
    switchMainView(view, focus);
  });
});

// Arrastar e largar mensagem de e-mail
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

  const autoExtractedFields = [];
  if (parsed.extractedMeta?.nup && !nupProcessoInput.value.trim()) {
    nupProcessoInput.value = parsed.extractedMeta.nup;
    autoExtractedFields.push(`NUP: ${parsed.extractedMeta.nup}`);
  }
  if (parsed.extractedMeta?.fileDoc && !nupInput.value.trim()) {
    nupInput.value = parsed.extractedMeta.fileDoc;
    autoExtractedFields.push(`FileDoc: ${parsed.extractedMeta.fileDoc}`);
  }
  if (!refSiopInput.value.trim()) {
    if (parsed.extractedMeta?.assunto) {
      refSiopInput.value = parsed.extractedMeta.assunto;
      autoExtractedFields.push("Assunto");
    } else {
      const baseName = file.name.replace(/\.[^.]+$/, "");
      if (baseName) refSiopInput.value = baseName.slice(0, 48);
    }
  }

  let autoCheckedCount = 0;
  if (parsed.checklistDetections && Array.isArray(currentChecklist)) {
    for (const item of currentChecklist) {
      if (parsed.checklistDetections[item.categoria] && !item.presente) {
        item.presente = true;
        autoCheckedCount++;
      }
    }
    if (autoCheckedCount > 0) {
      refreshChecklist();
      syncTopbarKpis();
    }
  }

  const alreadyExists = currentEvidences.some((ev) => ev.sha256 === parsed.sha256);
  if (!alreadyExists) {
    const id = `ev-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const canStoreBlob = file.size <= MAX_INLINE_ATTACHMENT_BYTES;
    if (canStoreBlob) {
      const buf = await file.arrayBuffer();
      await putRecord("evidencias_blobs", {
        id,
        expediente_id: currentCaseId,
        nome: parsed.name,
        mime: file.type || "message/rfc822",
        data_base64: arrayBufferToBase64(buf)
      });
    }
    currentEvidences.push({
      id,
      nome: parsed.name,
      mime: file.type || "message/rfc822",
      tamanho_bytes: parsed.size,
      sha256: parsed.sha256,
      has_blob: canStoreBlob
    });
    renderEvidences();
  }

  if (parsed.text) {
    const msgId = `msg-${parsed.sha256.slice(0, 12)}`;
    if (!currentMessages.some((m) => m.id === msgId)) {
      currentMessages.push({
        id: msgId,
        timestampIso: parsed.timestampIso || new Date().toISOString(),
        direcao: "entrada_denunciante",
        remetente: parsed.from || parsed.name,
        assunto: parsed.subject || "",
        corpo: parsed.text,
        origemImportacao: parsed.name
      });
      currentMessages = sortCronologiaMensagens(currentMessages);
      renderThreadUI();
    }
  }

  const extrasSummary = [];
  if (autoExtractedFields.length) extrasSummary.push(`Extraído: ${autoExtractedFields.join(", ")}`);
  if (autoCheckedCount > 0) extrasSummary.push(`Checklist: +${autoCheckedCount} pré-selecionado(s)`);
  const suffixInfo = extrasSummary.length ? ` [${extrasSummary.join(" | ")}]` : "";

  if (parsed.warning) {
    showBanner(`${parsed.format}: ${parsed.warning}${suffixInfo}`, true);
  } else if (parsed.text) {
    showBanner(`E-mail carregado (${parsed.format}): ${parsed.name}${suffixInfo}`);
    checkAndPromptArchiveSuggestion();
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
    btnListModels.textContent = "A consultar...";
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
      localStorage.setItem(STORAGE_KEYS.SAVED_MODEL, modelSelect.value);
      syncSettingsPanelStatus();
      showBanner(`Modelos atualizados (${models.length}): selecionado ${modelSelect.value}.`);
    } catch (err) {
      showBanner(err.message, true);
    } finally {
      btnListModels.disabled = false;
      btnListModels.textContent = "Consultar Modelos API";
    }
  });
}


document.getElementById("closureFileInput")?.addEventListener("change", async (e) => {
  const file = e.target.files?.[0];
  if (file) await attachClosureFile(file);
  e.target.value = "";
});

const caseClosureBox = document.getElementById("caseClosureBox");
if (caseClosureBox) {
  ["dragenter", "dragover"].forEach((evt) => {
    caseClosureBox.addEventListener(evt, (e) => {
      e.preventDefault();
      e.stopPropagation();
      caseClosureBox.classList.add("is-dragover");
    });
  });
  ["dragleave", "dragend"].forEach((evt) => {
    caseClosureBox.addEventListener(evt, (e) => {
      e.preventDefault();
      e.stopPropagation();
      caseClosureBox.classList.remove("is-dragover");
    });
  });
  caseClosureBox.addEventListener("drop", async (e) => {
    e.preventDefault();
    e.stopPropagation();
    caseClosureBox.classList.remove("is-dragover");
    const file = e.dataTransfer?.files?.[0];
    if (file) {
      await attachClosureFile(file);
      return;
    }
    const textDrop = (e.dataTransfer?.getData("text/plain") || e.dataTransfer?.getData("text/uri-list") || "").trim();
    if (textDrop) {
      showBanner("Foi arrastado texto/ligação sem ficheiro original. Guarde/exporte o e-mail (.msg/.eml/.pdf) e arraste esse ficheiro.", true);
    }
  });
}

document.getElementById("btnClearClosureFile")?.addEventListener("click", () => {
  currentClosureFile = null;
  currentEvidences = currentEvidences.filter((ev) => ev.categoria !== "peca_encerramento");
  renderEvidences();
  renderClosureUI();
  showBanner("Ficheiro de encerramento removido.");
});

// --- CONTROLOS DA ÁRVORE ESTILO WINDOWS ---
document.getElementById("btnExpandAllTree")?.addEventListener("click", async () => {
  collapsedGroups.clear();
  await refreshCaseTree();
});

document.getElementById("btnCollapseAllTree")?.addEventListener("click", async () => {
  STATE_FOLDERS.forEach((g) => collapsedGroups.add(g.state));
  await refreshCaseTree();
});

document.getElementById("treeSearchInput")?.addEventListener("input", async () => {
  await refreshCaseTree();
});

// --- INSTALAÇÃO PWA NO PC E MODO ECRÃ INTEIRO ---
let deferredInstallPrompt = null;
const btnInstallApp = document.getElementById("btnInstallApp");
const btnToggleFullscreen = document.getElementById("btnToggleFullscreen");

window.addEventListener("beforeinstallprompt", (e) => {
  e.preventDefault();
  deferredInstallPrompt = e;
  if (btnInstallApp) {
    btnInstallApp.classList.remove("hidden");
  }
});

window.addEventListener("appinstalled", () => {
  deferredInstallPrompt = null;
  if (btnInstallApp) {
    btnInstallApp.classList.add("hidden");
  }
  showBanner("CRIVO instalado no PC! Pode abri-lo como aplicação autónoma.");
});

btnInstallApp?.addEventListener("click", async () => {
  if (!deferredInstallPrompt) {
    showBanner("Use o menu do navegador (⋯ → Aplicações → Instalar este site como aplicação).");
    return;
  }
  deferredInstallPrompt.prompt();
  const choice = await deferredInstallPrompt.userChoice;
  if (choice?.outcome === "accepted") {
    btnInstallApp.classList.add("hidden");
  }
  deferredInstallPrompt = null;
});

function updateFullscreenButtonLabel() {
  if (!btnToggleFullscreen) return;
  btnToggleFullscreen.textContent = document.fullscreenElement ? "Sair Ecrã Inteiro" : "Ecrã Inteiro";
}

btnToggleFullscreen?.addEventListener("click", async () => {
  try {
    if (!document.fullscreenElement) {
      await document.documentElement.requestFullscreen();
    } else {
      await document.exitFullscreen();
    }
  } catch {
    showBanner("Prima F11 no teclado para alternar o modo de ecrã inteiro.");
  }
  updateFullscreenButtonLabel();
});

document.addEventListener("fullscreenchange", updateFullscreenButtonLabel);


// --- EVENTOS DE CRONOLOGIA E MODAL DE SUGESTÃO DE ARQUIVAMENTO ---
document.getElementById("btnOpenThreadModal")?.addEventListener("click", () => {
  renderThreadUI();
  document.getElementById("threadTimelineModal")?.showModal();
});

document.getElementById("btnCloseThreadModal")?.addEventListener("click", () => {
  document.getElementById("threadTimelineModal")?.close();
});

document.getElementById("btnRegisterOutboundEmail")?.addEventListener("click", async () => {
  const today = new Date().toISOString().slice(0, 10);
  if (!dataEnvioEmailInput.value) {
    dataEnvioEmailInput.value = today;
  }
  recalculateDeadlineIfNeeded(true);
  currentMessages.push({
    id: `msg-out-${Date.now()}`,
    timestampIso: new Date().toISOString(),
    direcao: "saida_seccao",
    tipo: "pedido_dados",
    remetente: getActiveUser(),
    assunto: refSiopInput?.value?.trim() || "Pedido de elementos / dados",
    corpo: "Registo de envio de pedido de elementos/dados ao denunciante pela Secção.",
    origemImportacao: "registo_manual_seccao"
  });
  currentMessages = sortCronologiaMensagens(currentMessages);
  renderThreadUI();
  await appendAuditLog(currentCaseId, "PEDIDO_DADOS_REGISTADO", `Data envio: ${dataEnvioEmailInput.value}`, getActiveUser());
  await refreshAuditLogs();
  showBanner(`Pedido de dados registado (${dataEnvioEmailInput.value}). Sugestão automática de arquivamento bloqueada.`);
});

async function handleArchiveSuggestionDecision(decisao) {
  const modal = document.getElementById("archiveSuggestionModal");
  const justificacao = (document.getElementById("archSugJustificacao")?.value || "").trim();
  const sug = activeArchiveSuggestion;
  if (modal?.open) modal.close();
  if (!sug) return;

  const registoAuditoria = {
    expediente_id: currentCaseId,
    timestamp_decisao_iso: new Date().toISOString(),
    operador: getActiveUser(),
    decisao,
    sugestao_apresentada: true,
    confianca_sugestao: sug.confianca,
    mensagem_gatilho_id: sug.mensagemGatilhoId || null,
    justificacao
  };
  currentDecisoesArquivamento.push(registoAuditoria);

  if (decisao === "ignorar_sugestao") {
    currentUltimaMensagemIgnoradaId = sug.mensagemGatilhoId || null;
    await appendAuditLog(
      currentCaseId,
      "SUGESTAO_ARQUIVAMENTO_IGNORADA",
      `Msg: ${sug.mensagemGatilhoId || "-"}${justificacao ? ` | Nota: ${justificacao}` : ""}`,
      getActiveUser()
    );
    await refreshAuditLogs();
    showBanner("Sugestão de arquivamento ignorada para esta mensagem.");
    return;
  }

  if (decisao === "manter_em_analise") {
    currentUltimaMensagemIgnoradaId = sug.mensagemGatilhoId || null;
    await appendAuditLog(
      currentCaseId,
      "SUGESTAO_ARQUIVAMENTO_RECUSADA",
      `Mantido em análise${justificacao ? ` | Nota: ${justificacao}` : ""}`,
      getActiveUser()
    );
    await refreshAuditLogs();
    showBanner("Expediente mantido em análise.");
    return;
  }

  if (decisao === "arquivar_sem_procedimento") {
    ramoDecisaoSelect.value = "arquivamento";
    stateBadge.textContent = "ARQUIVAMENTO";
    draftsEditor.activeTab = "arquivamento";
    draftsEditor.render();
    const clDt = document.getElementById("closureDateTimeInput");
    const clTg = document.getElementById("closureTargetInput");
    if (clDt && !clDt.value) clDt.value = nowLocalDateTimeISO();
    if (clTg && !clTg.value.trim()) clTg.value = "Arquivo (desistência do denunciante)";

    await appendAuditLog(
      currentCaseId,
      "ARQUIVADO_POR_SUGESTAO_DESISTENCIA",
      `Confiança: ${sug.confianca}${justificacao ? ` | Nota: ${justificacao}` : ""}`,
      getActiveUser()
    );

    if ((nupInput?.value || "").trim()) {
      await saveCurrentCase("ARQUIVAMENTO", true);
      showBanner("Expediente arquivado sem procedimento e sincronizado.");
    } else {
      await refreshAuditLogs();
      syncTopbarKpis();
      showBanner("Estado alterado para Arquivado sem Procedimento. Preencha o Nº FileDoc e clique em Guardar.");
      nupInput?.focus();
    }
  }
}

document.getElementById("btnArchSugTimeline")?.addEventListener("click", () => {
  renderThreadUI();
  document.getElementById("threadTimelineModal")?.showModal();
});
document.getElementById("btnArchSugIgnore")?.addEventListener("click", () => handleArchiveSuggestionDecision("ignorar_sugestao"));
document.getElementById("btnArchSugKeep")?.addEventListener("click", () => handleArchiveSuggestionDecision("manter_em_analise"));
document.getElementById("btnArchSugConfirm")?.addEventListener("click", () => handleArchiveSuggestionDecision("arquivar_sem_procedimento"));


// Atalhos de Teclado Operacionais no Cockpit (Fase 4)
document.addEventListener("keydown", (e) => {
  const key = (e.key || "").toLowerCase();
  const isMod = e.ctrlKey || e.metaKey;

  // Ctrl+S / Cmd+S -> Guardar expediente
  if (isMod && !e.altKey && key === "s") {
    e.preventDefault();
    if (!cockpitView.classList.contains("hidden")) {
      document.getElementById("btnSaveLocal")?.click();
    }
    return;
  }

  // Ctrl+Enter / Cmd+Enter -> Analisar Triagem (IA)
  if (isMod && !e.altKey && (key === "enter" || e.code === "Enter" || e.code === "NumpadEnter")) {
    e.preventDefault();
    if (!cockpitView.classList.contains("hidden")) {
      const btnAnalyze = document.getElementById("btnAnalyze");
      if (btnAnalyze && !btnAnalyze.disabled) {
        btnAnalyze.click();
      }
    }
    return;
  }

  // Alt+1 / Alt+2 / Alt+3 -> Foco rápido nas colunas do Cockpit
  if (e.altKey && !isMod && !e.shiftKey && ["1", "2", "3"].includes(key)) {
    e.preventDefault();
    const targetCol = `col${key}`;
    const alreadyFocused = !cockpitView.classList.contains("hidden") && document.body.classList.contains(`focus-${targetCol}`);
    const nextFocus = alreadyFocused ? "all" : targetCol;
    switchMainView("cockpit", nextFocus);
    const panelEl = document.getElementById(targetCol);
    if (panelEl) {
      panelEl.classList.remove("is-collapsed");
      const collapseBtn = panelEl.querySelector(".btn-collapse");
      if (collapseBtn) collapseBtn.textContent = "▾";
      const firstFocusable = panelEl.querySelector("input:not([type=hidden]):not([readonly]), textarea, select, button");
      if (firstFocusable) firstFocusable.focus({ preventScroll: true });
    }
  }
});

// Inicialização
window.addEventListener("online", updateNetworkStatus);
window.addEventListener("offline", updateNetworkStatus);

window.addEventListener("beforeunload", () => {
  releaseActiveSoftLockIfAny().catch(() => {});
});

if ("serviceWorker" in navigator) {
  navigator.serviceWorker.register("./sw.js").catch(() => {});
}

(async function initApp() {
  deviceBadge.textContent = `Posto: ${getOrCreateDeviceId()}`;
  updateNetworkStatus();

  // Restaurar configurações guardadas
  const savedApiKey = localStorage.getItem(STORAGE_KEYS.SAVED_API_KEY);
  if (savedApiKey) {
    apiKeyInput.value = savedApiKey;
    if (chkRememberApiKey) chkRememberApiKey.checked = true;
  }
  const savedModel = localStorage.getItem(STORAGE_KEYS.SAVED_MODEL);
  if (savedModel && Array.from(modelSelect.options).some((o) => o.value === savedModel)) {
    modelSelect.value = savedModel;
  }

  setOnlyMyRecordsEnabled(isOnlyMyRecordsEnabled());
  renderUsersUI();
  createNewCaseState();

  const savedHandle = await loadSavedNetworkDirHandle();
  if (savedHandle) {
    sharedDirHandle = savedHandle;
    const hasPerm = await verifyDirPermission(sharedDirHandle, false);
    if (hasPerm) {
      updateNetworkFolderBadge(true, sharedDirHandle.name);
    } else {
      updateNetworkFolderBadge(false, `Clique p/ reativar: ${sharedDirHandle.name}`);
    }
  } else {
    updateNetworkFolderBadge(false);
  }

  await refreshCaseTree();
  await syncSettingsPanelStatus();
  syncTopbarKpis();

  if (sharedDirHandle && !(await verifyDirPermission(sharedDirHandle, false))) {
    const resumeNetOnGesture = async () => {
      window.removeEventListener("pointerdown", resumeNetOnGesture);
      if (sharedDirHandle && (await verifyDirPermission(sharedDirHandle, true))) {
        updateNetworkFolderBadge(true, sharedDirHandle.name);
        await refreshCaseTree();
        await syncSettingsPanelStatus();
      }
    };
    window.addEventListener("pointerdown", resumeNetOnGesture, { once: true });
  }
})();
