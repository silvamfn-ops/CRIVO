// src/utils/mp-resolver.js

let cacheBaseDadosMP = null;

export function normalizarTexto(str) {
  if (!str) return "";
  return str
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .trim();
}

/**
 * Carrega e memoriza a base de dados de competência territorial do Ministério Público.
 */
export async function carregarBaseDadosMP(url = "./src/data/mp-competencia.json") {
  if (cacheBaseDadosMP) return cacheBaseDadosMP;
  const resp = await fetch(url);
  if (!resp.ok) {
    throw new Error(`Falha ao carregar base de dados do MP (${resp.status})`);
  }
  cacheBaseDadosMP = await resp.json();
  return cacheBaseDadosMP;
}

/**
 * Determina o serviço do Ministério Público competente a partir da localização da ocorrência.
 * @param {Object} params
 * @param {string} [params.concelho] - Nome do concelho extraído (ex: "Sintra")
 * @param {string} [params.freguesia] - Freguesia ou localidade (ex: "Rio de Mouro")
 * @param {string} [params.textoLivre] - Morada completa ou texto da ocorrência
 * @param {boolean} [params.gerarAutoNoticia] - Se há lugar a elaboração de Auto de Notícia
 * @param {Object} baseDadosMP - Conteúdo carregado de mp-competencia.json
 */
export function determinarServicoMP(
  { concelho = "", freguesia = "", textoLivre = "", gerarAutoNoticia = false },
  baseDadosMP
) {
  if (!gerarAutoNoticia) {
    return {
      aplicavel: false,
      motivo: "Sem elaboração de Auto de Notícia sinalizada."
    };
  }

  if (!baseDadosMP || !baseDadosMP.servicos || !baseDadosMP.mapa_concelhos) {
    return {
      aplicavel: true,
      encontrado: false,
      aviso: "Base de dados de competência territorial do Ministério Público indisponível."
    };
  }

  const { servicos, mapa_concelhos, mapa_localidades_alias = {} } = baseDadosMP;
  const normConcelho = normalizarTexto(concelho);
  const normFreguesia = normalizarTexto(freguesia);
  const normTexto = normalizarTexto(textoLivre);

  let concelhoResolvido = null;
  let metodoDetecao = "";

  // 1. Correspondência direta pelo campo Concelho
  if (normConcelho && mapa_concelhos[normConcelho]) {
    concelhoResolvido = normConcelho;
    metodoDetecao = "Concelho identificado";
  }

  // 2. Correspondência via Freguesia / Localidade conhecida
  if (!concelhoResolvido && normFreguesia) {
    for (const [alias, conc] of Object.entries(mapa_localidades_alias)) {
      const normAlias = normalizarTexto(alias);
      if (normFreguesia === normAlias || normFreguesia.includes(normAlias)) {
        concelhoResolvido = normalizarTexto(conc);
        metodoDetecao = `Localidade/Freguesia (${freguesia})`;
        break;
      }
    }
  }

  // 3. Procura no texto livre da morada/ocorrência (primeiro concelhos, depois localidades)
  if (!concelhoResolvido && normTexto) {
    // Ordenar chaves por tamanho descendente para evitar colisões parciais (ex: "lagoa" vs "lagoa (acores)")
    const concelhosOrdenados = Object.keys(mapa_concelhos).sort((a, b) => b.length - a.length);
    for (const conc of concelhosOrdenados) {
      const escaped = conc.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const regex = new RegExp(`(?:^|[^a-z0-9])${escaped}(?:$|[^a-z0-9])`, "i");
      if (regex.test(normTexto)) {
        concelhoResolvido = conc;
        metodoDetecao = "Extraído da descrição do local";
        break;
      }
    }
  }

  if (!concelhoResolvido && normTexto) {
    const aliasesOrdenados = Object.keys(mapa_localidades_alias).sort((a, b) => b.length - a.length);
    for (const alias of aliasesOrdenados) {
      const normAlias = normalizarTexto(alias);
      const escaped = normAlias.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const regex = new RegExp(`(?:^|[^a-z0-9])${escaped}(?:$|[^a-z0-9])`, "i");
      if (regex.test(normTexto)) {
        concelhoResolvido = normalizarTexto(mapa_localidades_alias[alias]);
        metodoDetecao = `Localidade extraída da descrição (${alias})`;
        break;
      }
    }
  }

  if (!concelhoResolvido) {
    return {
      aplicavel: true,
      encontrado: false,
      aviso: "Localização insuficiente para determinar automaticamente o DIAP. Selecione manualmente o concelho da ocorrência."
    };
  }

  const servicoId = mapa_concelhos[concelhoResolvido];
  const dadosServico = servicos[servicoId];

  if (!dadosServico) {
    return {
      aplicavel: true,
      encontrado: false,
      concelho: concelhoResolvido,
      aviso: `Concelho "${concelhoResolvido}" identificado, mas sem mapeamento de DIAP configurado.`
    };
  }

  return {
    aplicavel: true,
    encontrado: true,
    concelho: concelhoResolvido,
    metodoDetecao,
    servicoId,
    servico: dadosServico
  };
}

/**
 * Devolve lista ordenada de concelhos disponíveis para preencher um <select> de fallback manual.
 */
export function listarConcelhosDisponiveis(baseDadosMP) {
  if (!baseDadosMP || !baseDadosMP.mapa_concelhos) return [];
  return Object.keys(baseDadosMP.mapa_concelhos)
    .sort((a, b) => a.localeCompare(b, "pt"))
    .map((key) => ({
      valor: key,
      label: key.replace(/(^|\s|-)([a-z])/g, (_, sep, ch) => sep + ch.toUpperCase())
    }));
}
