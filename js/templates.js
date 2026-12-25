// CRIVO Sprint 3 — Minutas Normalizadas da Secção Policial

export function buildDraft(templateKey, rec) {
  const fileDoc = rec.fileDoc || '[Nº FileDoc]';
  const siopd = rec.refSiopd || '[Ref. SIOP-D]';
  const assunto = rec.assunto || '[Assunto]';
  const origem = rec.origem || '[Entidade Remetente]';
  const analise = rec.analiseJuridica || '[Inserir análise jurídico-operacional]';
  const hoje = new Date().toLocaleDateString('pt-PT');

  const templates = {
    ENCAMINHAMENTO_NIC: `ASSUNTO: ${assunto}
Ref. FileDoc: ${fileDoc} | Ref. SIOP-D: ${siopd}
Data: ${hoje}

1. Deu entrada nesta Secção Policial o expediente em epígrafe, remetido por ${origem}.
2. Efetuada a triagem jurídico-operacional, verifica-se que os factos descritos carecem de diligências de investigação criminal.
3. Enquadramento: ${analise}
4. Propõe-se a remessa ao Núcleo de Investigação Criminal (NIC) territorialmente competente para prosseguimento dos autos.`,

    RESPOSTA_MP: `EXMO. SENHOR PROCURADOR DA REPÚBLICA
Ref. FileDoc: ${fileDoc} | Ref. SIOP-D: ${siopd}
Assunto: ${assunto}
Data: ${hoje}

Em cumprimento do solicitado por V. Exa. (${origem}), informa-se o seguinte:

${analise}

Com os melhores cumprimentos,
A Secção Policial`,

    DEVOLUCAO_COMPETENCIA: `ASSUNTO: Devolução por Competência Territorial — ${assunto}
Ref. FileDoc: ${fileDoc} | Ref. SIOP-D: ${siopd}
Data: ${hoje}

1. Analisado o expediente remetido por ${origem}, apurou-se que o local da prática dos factos não integra a área de responsabilidade desta Subunidade.
2. Parecer: ${analise}
3. Propõe-se a remessa direta ao Posto/Subunidade competente, dando-se conhecimento à entidade remetente.`,

    ARQUIVAMENTO_LIMINAR: `INFORMAÇÃO DE TRIAGEM — CONHECIMENTO / ARQUIVO
Ref. FileDoc: ${fileDoc} | Ref. SIOP-D: ${siopd}
Assunto: ${assunto}
Data: ${hoje}

1. O expediente oriundo de ${origem} tem natureza meramente informativa, não determinando a prática de atos processuais adicionais.
2. Nota de triagem: ${analise}
3. Propõe-se o registo para conhecimento e arquivo na pasta de expediente da Secção Policial.`
  };

  return templates[templateKey] || templates.ENCAMINHAMENTO_NIC;
}
