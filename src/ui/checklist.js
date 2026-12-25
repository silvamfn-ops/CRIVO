const DEFAULT_ITEMS = [
  { categoria: "Identificação do denunciante", presente: false, detalhe: "Nome, CC/BI, morada, contacto, qualidade", critico: true },
  { categoria: "Cronologia e local", presente: false, detalhe: "Data/hora e freguesia/concelho", critico: true },
  { categoria: "Narrativa factual", presente: false, detalhe: "Autoria, ação, meios e prejuízo", critico: true },
  { categoria: "Suspeitos/Arguidos", presente: false, detalhe: "Identificação, matrícula, IBAN, perfil/URL", critico: false },
  { categoria: "Meios de prova", presente: false, detalhe: "Testemunhas, faturas, logs/cabeçalhos, vídeos", critico: false },
  { categoria: "Vontade processual", presente: false, detalhe: "Manifestação expressa de queixa (se exigível)", critico: true }
];

export function getDefaultChecklist() {
  return DEFAULT_ITEMS.map((item) => ({ ...item }));
}

export function renderChecklist(container, items, onToggle) {
  const list = items && items.length ? items : getDefaultChecklist();
  container.innerHTML = "";

  list.forEach((item, idx) => {
    const row = document.createElement("label");
    row.className = `check-item ${item.presente ? "is-ok" : item.critico ? "is-missing-critical" : "is-missing"}`;

    const cb = document.createElement("input");
    cb.type = "checkbox";
    cb.checked = Boolean(item.presente);
    cb.addEventListener("change", () => onToggle(idx, cb.checked));

    const textWrap = document.createElement("div");
    textWrap.className = "check-text";
    textWrap.innerHTML = `
      <div class="check-title-row">
        <strong>${escapeHtml(item.categoria)}</strong>
        ${item.critico ? '<span class="tag-crit">Crítico</span>' : ""}
      </div>
      <small>${escapeHtml(item.detalhe || "")}</small>
    `;

    row.appendChild(cb);
    row.appendChild(textWrap);
    container.appendChild(row);
  });
}

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}
