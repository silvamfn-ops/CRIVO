const PADROES_DESISTENCIA_PT = [
  /\b(desist[oi]|desist[eê]ncia|desistir\s+d[oa]\s+(queixa|den[uú]ncia|procedimento|participa[cç][aã]o))\b/i,
  /\b(n[aã]o\s+pretend[oa]\s+(continuar|prosseguir|que\s+avancem|dar\s+seguimento))\b/i,
  /\b(podem\s+(arquivar|encerrar|cancelar|anular)\s+(o\s+)?(processo|expediente|queixa|den[uú]ncia|pedido))\b/i,
  /\b(j[aá]\s+n[aã]o\s+([eé]\s+necess[aá]rio|preciso\s+de\s+interven[cç][aã]o|quero\s+avan[cç]ar))\b/i,
  /\b(venho\s+(por\s+este\s+meio\s+)?(retirar|cancelar|desistir)\s+(a\s+)?(queixa|den[uú]ncia|participa[cç][aã]o))\b/i
];

const PADROES_DESISTENCIA_EN = [
  /\b(withdraw|withdrawing|drop\s+the\s+(complaint|case|report))\b/i,
  /\b(no\s+longer\s+(wish|want)\s+to\s+(proceed|continue))\b/i,
  /\b(please\s+(close|cancel|archive)\s+(this|the)\s+(case|report|request))\b/i
];

const CONTRA_SINAIS = [
  /\b(mas\s+quero\s+que\s+(avancem|investiguem|continuem)|still\s+want\s+(you\s+to|it\s+to)\s+proceed)\b/i,
  /\b(auto-?reply|out\s+of\s+office|resposta\s+autom[aá]tica|mailer-daemon|delivery\s+status\s+notification)\b/i
];

export function sortCronologiaMensagens(mensagens = []) {
  return [...mensagens].sort((a, b) => {
    const ta = Date.parse(a?.timestampIso || a?.data_iso || "") || 0;
    const tb = Date.parse(b?.timestampIso || b?.data_iso || "") || 0;
    return ta - tb;
  });
}

export function hasPedidoDadosEnviado(expediente = {}) {
  if (expediente?.pedido_dados?.enviado) return true;
  if ((expediente?.data_envio_email || "").trim()) return true;
  const msgs = Array.isArray(expediente?.mensagens_cronologicas) ? expediente.mensagens_cronologicas : [];
  return msgs.some((m) => m.direcao === "saida_seccao" && m.tipo === "pedido_dados");
}

export function avaliarSugestaoArquivamento({
  mensagens = [],
  textoFallback = "",
  dataRececaoFallback = "",
  pedidoDadosEnviado = false,
  estadoAtual = "",
  ultimaMensagemIgnoradaId = null
}) {
  if (estadoAtual === "ARQUIVAMENTO") {
    return {
      elegivel: false,
      confianca: "baixa",
      motivoCurto: "Expediente já se encontra em estado de arquivamento.",
      bloqueadoPorPedidoDados: Boolean(pedidoDadosEnviado)
    };
  }

  let cronologia = sortCronologiaMensagens(mensagens);
  if (!cronologia.length && (textoFallback || "").trim()) {
    cronologia = [
      {
        id: "msg-texto-atual",
        timestampIso: dataRececaoFallback ? `${dataRececaoFallback}T00:00:00.000Z` : new Date().toISOString(),
        direcao: "entrada_denunciante",
        remetente: "Denunciante / Expediente",
        assunto: "",
        corpo: textoFallback.trim(),
        origemImportacao: "campo_texto"
      }
    ];
  }

  const ultimaEntrada = [...cronologia]
    .reverse()
    .find((m) => m.direcao === "entrada_denunciante");

  if (!ultimaEntrada) {
    return {
      elegivel: false,
      confianca: "baixa",
      motivoCurto: "Sem mensagens de entrada para avaliar.",
      bloqueadoPorPedidoDados: Boolean(pedidoDadosEnviado)
    };
  }

  if (ultimaMensagemIgnoradaId && ultimaEntrada.id === ultimaMensagemIgnoradaId) {
    return {
      elegivel: false,
      confianca: "baixa",
      motivoCurto: "Sugestão já ignorada pelo operador para esta mensagem.",
      mensagemGatilhoId: ultimaEntrada.id,
      bloqueadoPorPedidoDados: Boolean(pedidoDadosEnviado)
    };
  }

  if (pedidoDadosEnviado) {
    return {
      elegivel: false,
      confianca: "baixa",
      motivoCurto: "Existe registo prévio de pedido de elementos/dados ao denunciante.",
      mensagemGatilhoId: ultimaEntrada.id,
      dataUltimaMensagemIso: ultimaEntrada.timestampIso,
      bloqueadoPorPedidoDados: true
    };
  }

  const texto = (ultimaEntrada.corpo || "").trim();
  if (!texto) {
    return {
      elegivel: false,
      confianca: "baixa",
      motivoCurto: "Última mensagem sem corpo legível.",
      bloqueadoPorPedidoDados: false
    };
  }

  if (CONTRA_SINAIS.some((rx) => rx.test(texto))) {
    return {
      elegivel: false,
      confianca: "baixa",
      motivoCurto: "Mensagem automática/técnica ou indicação explícita de prosseguimento.",
      mensagemGatilhoId: ultimaEntrada.id,
      dataUltimaMensagemIso: ultimaEntrada.timestampIso,
      bloqueadoPorPedidoDados: false
    };
  }

  const matchPt = PADROES_DESISTENCIA_PT.some((rx) => rx.test(texto));
  const matchEn = PADROES_DESISTENCIA_EN.some((rx) => rx.test(texto));

  if (!matchPt && !matchEn) {
    return {
      elegivel: false,
      confianca: "baixa",
      motivoCurto: "Sem sinal claro de desistência na última entrada.",
      bloqueadoPorPedidoDados: false
    };
  }

  const confianca = matchPt ? "alta" : "media";
  return {
    elegivel: true,
    confianca,
    motivoCurto:
      confianca === "alta"
        ? "A última mensagem cronológica indica desistência/encerramento pelo denunciante e não existe pedido de elementos/dados registado."
        : "Possível manifestação de desistência em inglês na última entrada (requer validação atenta do operador).",
    mensagemGatilhoId: ultimaEntrada.id,
    remetente: ultimaEntrada.remetente || "Denunciante",
    assunto: ultimaEntrada.assunto || "",
    excerto: texto.slice(0, 360),
    dataUltimaMensagemIso: ultimaEntrada.timestampIso,
    bloqueadoPorPedidoDados: false
  };
}
