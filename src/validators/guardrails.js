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

  if (/[\u2014\u2013]/.test(content)) {
    errors.push("Proibição tipográfica: contém travessões (— ou –). Substitua por vírgulas, dois-pontos ou frases curtas.");
  }

  if ((tipoMinuta === "email" || tipoMinuta === "oficio_envio" || tipoMinuta === "oficio_mp_diap") && /impulso\s+processual/i.test(content)) {
    errors.push("Proibição lexical: não utilizar 'impulso processual' (preferir 'prosseguimento do expediente' ou 'tramitação').");
  }

  if (/(?:a\s+)?sec[çc][ãa]o\s+de\s+policiamento\s+e\s+justi[çc]a/i.test(content)) {
    errors.push("Proibição lexical: não utilizar 'A Secção de Policiamento e Justiça' nos textos gerados.");
  }

  if (tipoMinuta === "email" && (/pol[ií]cia\s+judici[aá]ria/i.test(content) || /\bPJ\b/.test(content))) {
    errors.push("Restrição institucional: não referir a Polícia Judiciária (PJ) na minuta de e-mail ao denunciante.");
  }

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
