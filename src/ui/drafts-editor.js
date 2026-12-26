import { validateDraft } from "../validators/guardrails.js";

const TABS = [
  { key: "email", label: "E-mail Denunciante" },
  { key: "auto_noticia", label: "Auto de Notícia" },
  { key: "oficio_mp_diap", label: "Ofício MP / DIAP" },
  { key: "oficio_envio", label: "Ofício OPC / Outros" },
  { key: "arquivamento", label: "Arquivamento" }
];

export class DraftsEditor {
  constructor(container, statusBadgeEl, onDraftChange) {
    this.container = container;
    this.statusBadgeEl = statusBadgeEl;
    this.onDraftChange = onDraftChange;
    this.activeTab = "email";
    this.drafts = {
      email: "",
      auto_noticia: "",
      oficio_mp_diap: "",
      oficio_envio: "",
      arquivamento: ""
    };
    this.render();
  }

  setDrafts(minutasObj, preferredTab = null) {
    this.drafts = {
      email: minutasObj?.email || "",
      auto_noticia: minutasObj?.auto_noticia || "",
      oficio_mp_diap: minutasObj?.oficio_mp_diap || "",
      oficio_envio: minutasObj?.oficio_envio || "",
      arquivamento: minutasObj?.arquivamento || ""
    };
    if (preferredTab && TABS.some((t) => t.key === preferredTab)) {
      this.activeTab = preferredTab;
    }
    this.render();
  }

  getDrafts() {
    return { ...this.drafts };
  }

  render() {
    const currentText = this.drafts[this.activeTab] || "";
    const validation = validateDraft(this.activeTab, currentText);

    this.updateBadge(validation, currentText);

    this.container.innerHTML = `
      <div class="segmented-tabs" role="tablist" aria-label="Tipo de Minuta">
        ${TABS.map((t) => {
          const hasContent = Boolean(this.drafts[t.key]?.trim());
          return `
          <button type="button" role="tab" aria-selected="${t.key === this.activeTab}" class="seg-tab-btn ${t.key === this.activeTab ? "active" : ""}" data-tab="${t.key}">
            <span>${t.label}</span>
            ${hasContent ? '<span class="seg-dot" title="Minuta preenchida"></span>' : ""}
          </button>`;
        }).join("")}
      </div>

      <div id="guardrailAlerts" class="alerts-stack"></div>

      <textarea id="draftTextarea" class="draft-textarea" rows="16" placeholder="Conteúdo da minuta selecionada..."></textarea>

      <div class="actions-row">
        <button id="btnCopyDraft" type="button" class="btn btn-primary btn-grow" ${!validation.valid || !currentText.trim() ? "disabled" : ""}>
          Copiar Minuta Validada
        </button>
        <button id="btnDownloadDraft" type="button" class="btn btn-secondary" ${!validation.valid || !currentText.trim() ? "disabled" : ""}>
          Exportar .txt
        </button>
      </div>
    `;

    const textarea = this.container.querySelector("#draftTextarea");
    textarea.value = currentText;

    this.renderAlerts(validation);

    this.container.querySelectorAll(".seg-tab-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        this.activeTab = btn.dataset.tab;
        this.render();
      });
    });

    textarea.addEventListener("input", () => {
      this.drafts[this.activeTab] = textarea.value;
      const v = validateDraft(this.activeTab, textarea.value);
      this.updateBadge(v, textarea.value);
      this.renderAlerts(v);
      const copyBtn = this.container.querySelector("#btnCopyDraft");
      const dlBtn = this.container.querySelector("#btnDownloadDraft");
      const canExport = v.valid && Boolean(textarea.value.trim());
      copyBtn.disabled = !canExport;
      dlBtn.disabled = !canExport;
      if (this.onDraftChange) {
        this.onDraftChange(this.activeTab, textarea.value, v);
      }
    });

    this.container.querySelector("#btnCopyDraft").addEventListener("click", async () => {
      await navigator.clipboard.writeText(this.drafts[this.activeTab]);
      const btn = this.container.querySelector("#btnCopyDraft");
      const orig = btn.textContent;
      btn.textContent = "Copiado!";
      setTimeout(() => (btn.textContent = orig), 1500);
    });

    this.container.querySelector("#btnDownloadDraft").addEventListener("click", () => {
      const blob = new Blob([this.drafts[this.activeTab]], { type: "text/plain;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `minuta-${this.activeTab}-${Date.now()}.txt`;
      a.click();
      URL.revokeObjectURL(url);
    });
  }

  updateBadge(validation, text) {
    if (!text.trim()) {
      this.statusBadgeEl.textContent = "Vazia";
      this.statusBadgeEl.className = "chip";
    } else if (!validation.valid) {
      this.statusBadgeEl.textContent = `Bloqueada (${validation.errors.length} erro)`;
      this.statusBadgeEl.className = "chip chip-err";
    } else if (validation.pendingPlaceholders.length > 0) {
      this.statusBadgeEl.textContent = `Pendente (${validation.pendingPlaceholders.length} marcador)`;
      this.statusBadgeEl.className = "chip chip-warn";
    } else {
      this.statusBadgeEl.textContent = "Validada";
      this.statusBadgeEl.className = "chip chip-ok";
    }
    const kpiGuard = document.getElementById("kpiGuardrails");
    if (kpiGuard) kpiGuard.textContent = this.statusBadgeEl.textContent;
  }

  renderAlerts(validation) {
    const alertsEl = this.container.querySelector("#guardrailAlerts");
    alertsEl.innerHTML = "";

    validation.errors.forEach((err) => {
      const div = document.createElement("div");
      div.className = "alert alert-error";
      div.textContent = err;
      alertsEl.appendChild(div);
    });

    if (validation.pendingPlaceholders.length > 0) {
      const div = document.createElement("div");
      div.className = "alert alert-warn";
      div.textContent = `Marcadores por preencher: ${validation.pendingPlaceholders.join(", ")}`;
      alertsEl.appendChild(div);
    }
  }
}
