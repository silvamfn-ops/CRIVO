export function validateDraft(tipoMinuta, texto) {
  const content = (texto || "").trim();
  const errors = [];
  const warnings = [];

  if (!content) {
    return {
      valid: true,
      errors: [],
      warnings: ["Minuta vazia."],
      pendingPlaceholders: []
    };
  }

  // 1. Proibição absoluta de travessões tipográficos (em-dash e en-dash)
  if (/[\u2014\u2013]/.test(content)) {
    errors.push("Proibição tipográfica: contém travessões (— ou –). Substitua por vírgulas, dois-pontos ou frases curtas.");
  }

  // 2. Proibição lexical em comunicações externas
  if ((tipoMinuta === "email" || tipoMinuta === "oficio_envio") && /impulso\s+processual/i.test(content)) {
    errors.push("Proibição lexical: não utilizar 'impulso processual' (preferir 'prosseguimento do expediente' ou 'tramitação').");
  }

  // 3. Proibição institucional no e-mail ao denunciante
  if (tipoMinuta === "email" && (/pol[ií]cia\s+judici[aá]ria/i.test(content) || /\bPJ\b/.test(content))) {
    errors.push("Restrição institucional: não referir a Polícia Judiciária (PJ) na minuta de e-mail ao denunciante.");
  }

  // 4. Deteção de marcadores pendentes entre parênteses retos
  const matches = content.match(/\[[^\]]+\]/g) || [];
  const pendingPlaceholders = Array.from(new Set(matches));
  if (pendingPlaceholders.length > 0) {
    warnings.push(`Existem ${pendingPlaceholders.length} marcador(es) por preencher antes do envio externo.`);
  }

  return {
    valid: errors.length === 0,
    errors,
    warnings,
    pendingPlaceholders
  };
}
