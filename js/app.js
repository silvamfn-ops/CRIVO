// CRIVO Sprint 3 — Controlador Principal
import { CrivoStorage } from './storage.js';
import { parseDroppedFile, maskSensitivePii } from './parsers.js';
import { buildDraft } from './templates.js';

const storage = new CrivoStorage();
const worker = new Worker('js/worker.js');

let allRecords = [];
let filteredIds = null;
let selectedId = null;
let workerSeq = 0;
const pendingWorkerRequests = new Map();

// Referências DOM
const el = {
  operatorId: document.getElementById('operatorId'),
  syncStatus: document.getElementById('syncStatus'),
  btnConnectFolder: document.getElementById('btnConnectFolder'),
  btnSyncNow: document.getElementById('btnSyncNow'),
  btnBackup: document.getElementById('btnBackup'),
  inputRestoreBackup: document.getElementById('inputRestoreBackup'),
  btnNewCase: document.getElementById('btnNewCase'),
  caseCountBadge: document.getElementById('caseCountBadge'),
  searchInput: document.getElementById('searchInput'),
  filterStatus: document.getElementById('filterStatus'),
  dropZone: document.getElementById('dropZone'),
  filePicker: document.getElementById('filePicker'),
  caseTree: document.getElementById('caseTree'),
  emptyState: document.getElementById('emptyState'),
  caseForm: document.getElementById('caseForm'),
  recordUuidBadge: document.getElementById('recordUuidBadge'),
  hashBadge: document.getElementById('hashBadge'),
  lockBadge: document.getElementById('lockBadge'),
  btnToggleLock: document.getElementById('btnToggleLock'),
  fileDoc: document.getElementById('fileDoc'),
  refSiopd: document.getElementById('refSiopd'),
  status: document.getElementById('status'),
  assunto: document.getElementById('assunto'),
  categoria: document.getElementById('categoria'),
  origem: document.getElementById('origem'),
  dataEntrada: document.getElementById('dataEntrada'),
  prazo: document.getElementById('prazo'),
  conteudo: document.getElementById('conteudo'),
  analiseJuridica: document.getElementById('analiseJuridica'),
  btnMaskPii: document.getElementById('btnMaskPii'),
  btnUnmaskPii: document.getElementById('btnUnmaskPii'),
  attCount: document.getElementById('attCount'),
  inputAttachment: document.getElementById('inputAttachment'),
  attachmentList: document.getElementById('attachmentList'),
  btnDeleteCase: document.getElementById('btnDeleteCase'),
  templateSelect: document.getElementById('templateSelect'),
  btnGenerateDraft: document.getElementById('btnGenerateDraft'),
  btnCopyDraft: document.getElementById('btnCopyDraft'),
  draftPreview: document.getElementById('draftPreview'),
  auditLog: document.getElementById('auditLog'),
  toast: document.getElementById('toast')
};

function showToast(msg) {
  el.toast.textContent = msg;
  el.toast.classList.remove('hidden');
  clearTimeout(showToast._t);
  showToast._t = setTimeout(() => el.toast.classList.add('hidden'), 3200);
}

function callWorker(type, payload) {
  const requestId = ++workerSeq;
  return new Promise((resolve) => {
    pendingWorkerRequests.set(requestId, resolve);
    worker.postMessage({ type, requestId, payload });
  });
}

worker.onmessage = (event) => {
  const { type, requestId } = event.data || {};
  if (requestId && pendingWorkerRequests.has(requestId)) {
    const resolve = pendingWorkerRequests.get(requestId);
    pendingWorkerRequests.delete(requestId);
    resolve(event.data);
    return;
  }
  if (type === 'INDEX_READY') {
    runSearch();
  }
};

function getOperator() {
  return el.operatorId.value.trim() || 'Operador Local';
}

function generateUuid() {
  if (crypto.randomUUID) return crypto.randomUUID();
  return 'rec-' + Date.now() + '-' + Math.random().toString(16).slice(2, 8);
}

async function refreshData() {
  allRecords = await storage.getAllRecords();
  allRecords.sort((a, b) => new Date(b.updatedAt || 0) - new Date(a.updatedAt || 0));
  worker.postMessage({ type: 'INDEX_RECORDS', payload: { records: allRecords } });
  renderAudit();
}

async function runSearch() {
  const res = await callWorker('SEARCH', {
    query: el.searchInput.value,
    status: el.filterStatus.value
  });
  filteredIds = new Set(res.matchedIds);
  renderTree();
}

function renderTree() {
  const visible = allRecords.filter((r) => !filteredIds || filteredIds.has(r.id));
  el.caseCountBadge.textContent = String(visible.length);
  el.caseTree.innerHTML = '';

  const groups = {
    PENDENTE: 'Pendentes',
    EM_ANALISE: 'Em Análise',
    DESPACHO: 'Para Despacho',
    CONCLUIDO: 'Concluídos'
  };

  Object.entries(groups).forEach(([statusKey, label]) => {
    const items = visible.filter((r) => (r.status || 'PENDENTE') === statusKey);
    if (!items.length) return;

    const header = document.createElement('div');
    header.className = 'tree-group-header';
    header.textContent = `${label} (${items.length})`;
    el.caseTree.appendChild(header);

    items.forEach((rec) => {
      const node = document.createElement('div');
      node.className = 'tree-item' + (rec.id === selectedId ? ' active' : '');
      node.setAttribute('role', 'treeitem');

      const locked = storage.isLockActive(rec);
      const lockIcon = locked ? ' 🔒' : '';

      node.innerHTML = `
        <div class="tree-item-top">
          <span class="tree-filedoc">${escapeHtml(rec.fileDoc || 'SEM FILEDOC')}${lockIcon}</span>
          <span class="tree-siopd">${escapeHtml(rec.refSiopd || '')}</span>
        </div>
        <div class="tree-assunto">${escapeHtml(rec.assunto || '(Sem assunto)')}</div>
        <div class="tree-meta">
          <span>${escapeHtml(rec.dataEntrada || '')}</span>
          <span>${(rec.attachments || []).length} anexo(s)</span>
        </div>
      `;
      node.addEventListener('click', () => selectRecord(rec.id));
      el.caseTree.appendChild(node);
    });
  });
}

function escapeHtml(str) {
  return (str || '').replace(/[&<>"']/g, (ch) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;'
  }[ch]));
}

async function selectRecord(id) {
  const rec = allRecords.find((r) => r.id === id);
  if (!rec) return;

  selectedId = id;
  el.emptyState.classList.add('hidden');
  el.caseForm.classList.remove('hidden');

  el.recordUuidBadge.textContent = `UUID: ${rec.id.slice(0, 8)}`;
  el.hashBadge.textContent = `SHA-256: ${(rec.sha256 || '—').slice(0, 12)}`;

  el.fileDoc.value = rec.fileDoc || '';
  el.refSiopd.value = rec.refSiopd || '';
  el.status.value = rec.status || 'PENDENTE';
  el.assunto.value = rec.assunto || '';
  el.categoria.value = rec.categoria || 'INQUERITO_MP';
  el.origem.value = rec.origem || '';
  el.dataEntrada.value = rec.dataEntrada || '';
  el.prazo.value = rec.prazo || '';
  el.conteudo.value = rec.conteudo || '';
  el.analiseJuridica.value = rec.analiseJuridica || '';

  updateLockUi(rec);
  renderAttachments(rec);
  renderTree();
}

function updateLockUi(rec) {
  const op = getOperator();
  const active = storage.isLockActive(rec);
  const inputs = el.caseForm.querySelectorAll('input, select, textarea');

  if (!active) {
    el.lockBadge.className = 'lock-pill lock-free';
    el.lockBadge.textContent = '🔓 Livre para edição';
    inputs.forEach((inp) => (inp.disabled = false));
  } else if (rec.lock.owner === op) {
    el.lockBadge.className = 'lock-pill lock-mine';
    el.lockBadge.textContent = `🔐 Bloqueado por si (${op})`;
    inputs.forEach((inp) => (inp.disabled = false));
  } else {
    el.lockBadge.className = 'lock-pill lock-other';
    el.lockBadge.textContent = `⛔ Em edição por ${rec.lock.owner}`;
    inputs.forEach((inp) => (inp.disabled = true));
  }
}

function renderAttachments(rec) {
  const list = rec.attachments || [];
  el.attCount.textContent = String(list.length);
  el.attachmentList.innerHTML = '';

  list.forEach((att, idx) => {
    const li = document.createElement('li');
    li.innerHTML = `
      <span>📎 ${escapeHtml(att.name)} (${Math.max(1, Math.round((att.size || 0) / 1024))} KB)</span>
      <button type="button" class="btn btn-xs btn-danger">Remover</button>
    `;
    li.querySelector('button').addEventListener('click', async () => {
      rec.attachments.splice(idx, 1);
      await storage.saveRecord(rec);
      renderAttachments(rec);
      renderTree();
      showToast('Anexo removido.');
    });
    el.attachmentList.appendChild(li);
  });
}

async function createNewRecord(prefill = {}) {
  const newRec = {
    id: generateUuid(),
    fileDoc: prefill.fileDoc || '',
    refSiopd: prefill.refSiopd || '',
    status: 'PENDENTE',
    assunto: prefill.assunto || '',
    categoria: 'INQUERITO_MP',
    origem: prefill.origem || '',
    dataEntrada: prefill.dataEntrada || new Date().toISOString().slice(0, 10),
    prazo: '',
    conteudo: prefill.conteudo || '',
    rawConteudo: prefill.conteudo || '',
    analiseJuridica: '',
    attachments: prefill.attachments || [],
    lock: null,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString()
  };

  const hashRes = await callWorker('HASH_RECORD', newRec);
  newRec.sha256 = hashRes.hash;

  await storage.saveRecord(newRec);
  await storage.logAudit(getOperator(), 'CRIAÇÃO', `Novo registo ${newRec.fileDoc || newRec.id.slice(0, 8)}`);
  await refreshData();
  await selectRecord(newRec.id);
}

async function renderAudit() {
  const entries = await storage.getRecentAudit(25);
  el.auditLog.innerHTML = '';
  entries.forEach((item) => {
    const li = document.createElement('li');
    const time = new Date(item.timestamp).toLocaleTimeString('pt-PT', { hour: '2-digit', minute: '2-digit' });
    li.textContent = `[${time}] ${item.operator} — ${item.action}: ${item.detail}`;
    el.auditLog.appendChild(li);
  });
}

// Event Listeners
el.operatorId.value = localStorage.getItem('crivo_operator') || '';
el.operatorId.addEventListener('change', () => {
  localStorage.setItem('crivo_operator', el.operatorId.value.trim());
  const current = allRecords.find((r) => r.id === selectedId);
  if (current) updateLockUi(current);
});

el.btnNewCase.addEventListener('click', () => createNewRecord());

el.caseForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  const rec = allRecords.find((r) => r.id === selectedId);
  if (!rec) return;

  if (!el.fileDoc.value.trim()) {
    showToast('O campo Nº FileDoc é de preenchimento obrigatório.');
    el.fileDoc.focus();
    return;
  }

  rec.fileDoc = el.fileDoc.value.trim();
  rec.refSiopd = el.refSiopd.value.trim();
  rec.status = el.status.value;
  rec.assunto = el.assunto.value.trim();
  rec.categoria = el.categoria.value;
  rec.origem = el.origem.value.trim();
  rec.dataEntrada = el.dataEntrada.value;
  rec.prazo = el.prazo.value;
  rec.conteudo = el.conteudo.value;
  rec.analiseJuridica = el.analiseJuridica.value;

  const hashRes = await callWorker('HASH_RECORD', rec);
  rec.sha256 = hashRes.hash;

  await storage.saveRecord(rec);
  await storage.logAudit(getOperator(), 'GUARDADO', `FileDoc ${rec.fileDoc}`);
  await refreshData();
  await selectRecord(rec.id);
  showToast('Registo guardado com sucesso.');
});

el.btnDeleteCase.addEventListener('click', async () => {
  if (!selectedId) return;
  const rec = allRecords.find((r) => r.id === selectedId);
  if (!confirm(`Eliminar o expediente "${rec?.fileDoc || selectedId}"?`)) return;

  await storage.deleteRecord(selectedId);
  await storage.logAudit(getOperator(), 'ELIMINADO', `FileDoc ${rec?.fileDoc || selectedId}`);
  selectedId = null;
  el.caseForm.classList.add('hidden');
  el.emptyState.classList.remove('hidden');
  await refreshData();
  showToast('Registo eliminado.');
});

el.btnToggleLock.addEventListener('click', async () => {
  if (!selectedId) return;
  try {
    const updated = await storage.toggleSoftLock(selectedId, getOperator());
    await storage.logAudit(getOperator(), updated.lock ? 'BLOQUEIO' : 'DESBLOQUEIO', updated.fileDoc || updated.id.slice(0, 8));
    await refreshData();
    await selectRecord(selectedId);
  } catch (err) {
    showToast(err.message);
  }
});

el.btnMaskPii.addEventListener('click', () => {
  const rec = allRecords.find((r) => r.id === selectedId);
  if (!rec) return;
  if (!rec.rawConteudo) rec.rawConteudo = el.conteudo.value;
  el.conteudo.value = maskSensitivePii(el.conteudo.value);
  showToast('Dados pessoais (PII) mascarados.');
});

el.btnUnmaskPii.addEventListener('click', () => {
  const rec = allRecords.find((r) => r.id === selectedId);
  if (!rec || !rec.rawConteudo) return;
  el.conteudo.value = rec.rawConteudo;
  showToast('Texto original restaurado.');
});

el.inputAttachment.addEventListener('change', async (e) => {
  const rec = allRecords.find((r) => r.id === selectedId);
  if (!rec) return;
  const files = Array.from(e.target.files || []);
  for (const f of files) {
    const dataUrl = await fileToDataUrl(f);
    rec.attachments = rec.attachments || [];
    rec.attachments.push({ name: f.name, type: f.type, size: f.size, dataUrl });
  }
  await storage.saveRecord(rec);
  renderAttachments(rec);
  renderTree();
  showToast(`${files.length} anexo(s) adicionado(s).`);
});

function fileToDataUrl(file) {
  return new Promise((resolve) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.readAsDataURL(file);
  });
}

// Drag & Drop (.eml, .txt, .pdf)
el.dropZone.addEventListener('click', () => el.filePicker.click());
el.dropZone.addEventListener('dragover', (e) => {
  e.preventDefault();
  el.dropZone.classList.add('dragover');
});
el.dropZone.addEventListener('dragleave', () => el.dropZone.classList.remove('dragover'));
el.dropZone.addEventListener('drop', async (e) => {
  e.preventDefault();
  el.dropZone.classList.remove('dragover');
  await handleImportedFiles(Array.from(e.dataTransfer.files || []));
});
el.filePicker.addEventListener('change', async (e) => {
  await handleImportedFiles(Array.from(e.target.files || []));
  el.filePicker.value = '';
});

async function handleImportedFiles(files) {
  for (const file of files) {
    try {
      const parsed = await parseDroppedFile(file);
      const dataUrl = await fileToDataUrl(file);
      await createNewRecord({
        fileDoc: parsed.fileDocGuess,
        refSiopd: parsed.siopdGuess,
        assunto: parsed.assunto,
        origem: parsed.origem,
        dataEntrada: parsed.dataEntrada,
        conteudo: parsed.conteudo,
        attachments: [{ name: file.name, type: file.type, size: file.size, dataUrl }]
      });
      showToast(`Importado: ${file.name}`);
    } catch (err) {
      showToast(err.message);
    }
  }
}

// Pesquisa e filtros
el.searchInput.addEventListener('input', runSearch);
el.filterStatus.addEventListener('change', runSearch);

// Pasta partilhada e sincronização incremental
el.btnConnectFolder.addEventListener('click', async () => {
  try {
    const folderName = await storage.connectSharedFolder();
    el.syncStatus.className = 'status-pill status-folder';
    el.syncStatus.textContent = `● Pasta Partilhada: ${folderName}`;
    await storage.logAudit(getOperator(), 'REDE', `Ligado a ${folderName}`);
    await refreshData();
    showToast(`Sincronizado com "${folderName}".`);
  } catch (err) {
    showToast(err.message);
  }
});

el.btnSyncNow.addEventListener('click', async () => {
  if (!storage.dirHandle) {
    showToast('Ligue primeiro uma Pasta Partilhada.');
    return;
  }
  const { pulled, pushed } = await storage.syncWithFolder();
  await storage.logAudit(getOperator(), 'SYNC', `Recebidos: ${pulled}, Enviados: ${pushed}`);
  await refreshData();
  showToast(`Sincronização concluída (${pulled} recebidos, ${pushed} enviados).`);
});

// Backup e Restauro JSON
el.btnBackup.addEventListener('click', async () => {
  const records = await storage.getAllRecords();
  const payload = {
    app: 'CRIVO_Sprint3',
    exportedAt: new Date().toISOString(),
    operator: getOperator(),
    records
  };
  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `CRIVO_Backup_${new Date().toISOString().slice(0, 10)}.json`;
  a.click();
  await storage.logAudit(getOperator(), 'BACKUP', `${records.length} registos exportados`);
  renderAudit();
});

el.inputRestoreBackup.addEventListener('change', async (e) => {
  const file = e.target.files?.[0];
  if (!file) return;
  try {
    const data = JSON.parse(await file.text());
    const list = data.records || [];
    for (const rec of list) {
      await storage.saveRecord(rec);
    }
    await storage.logAudit(getOperator(), 'RESTAURO', `${list.length} registos importados`);
    await refreshData();
    showToast(`Backup restaurado (${list.length} registos).`);
  } catch (_) {
    showToast('Ficheiro de backup inválido.');
  }
});

// Minutas
el.btnGenerateDraft.addEventListener('click', () => {
  const rec = allRecords.find((r) => r.id === selectedId) || {};
  el.draftPreview.value = buildDraft(el.templateSelect.value, rec);
});

el.btnCopyDraft.addEventListener('click', async () => {
  if (!el.draftPreview.value) return;
  await navigator.clipboard.writeText(el.draftPreview.value);
  showToast('Minuta copiada para a área de transferência.');
});

// Arranque
(async function bootstrap() {
  await storage.init();
  await refreshData();
})();
