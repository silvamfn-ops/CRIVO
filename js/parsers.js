// CRIVO Sprint 3 — Parsers de Ficheiros (.eml, .txt, .pdf) & Mascaramento PII

export async function parseDroppedFile(file) {
  const name = file.name || 'documento';
  const ext = name.split('.').pop().toLowerCase();

  if (ext === 'eml') {
    const raw = await file.text();
    return parseEml(raw, name);
  }

  if (ext === 'txt') {
    const raw = await file.text();
    return {
      assunto: name.replace(/\.txt$/i, ''),
      origem: '',
      dataEntrada: new Date().toISOString().slice(0, 10),
      conteudo: raw.trim(),
      fileDocGuess: extractFileDoc(raw),
      siopdGuess: extractSiopd(raw)
    };
  }

  if (ext === 'pdf') {
    const buffer = await file.arrayBuffer();
    const extracted = extractTextFromPdfBuffer(buffer);
    return {
      assunto: name.replace(/\.pdf$/i, ''),
      origem: '',
      dataEntrada: new Date().toISOString().slice(0, 10),
      conteudo: extracted || `[PDF anexado: ${name} — sem camada de texto simples; consulte o anexo.]`,
      fileDocGuess: extractFileDoc(extracted),
      siopdGuess: extractSiopd(extracted)
    };
  }

  throw new Error(`Formato não suportado: .${ext}`);
}

function parseEml(raw, fallbackName) {
  const splitIdx = raw.search(/\r?\n\r?\n/);
  const headerBlock = splitIdx !== -1 ? raw.slice(0, splitIdx) : raw;
  const bodyBlock = splitIdx !== -1 ? raw.slice(splitIdx).trim() : '';

  const unfoldedHeaders = headerBlock.replace(/\r?\n[ \t]+/g, ' ');
  const subjectMatch = unfoldedHeaders.match(/^Subject:\s*(.+)$/im);
  const fromMatch = unfoldedHeaders.match(/^From:\s*(.+)$/im);
  const dateMatch = unfoldedHeaders.match(/^Date:\s*(.+)$/im);

  let isoDate = new Date().toISOString().slice(0, 10);
  if (dateMatch) {
    const parsed = new Date(dateMatch[1].trim());
    if (!Number.isNaN(parsed.getTime())) {
      isoDate = parsed.toISOString().slice(0, 10);
    }
  }

  const cleanBody = bodyBlock
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();

  const assunto = subjectMatch ? subjectMatch[1].trim() : fallbackName.replace(/\.eml$/i, '');
  const fullText = `${assunto}\n${cleanBody}`;

  return {
    assunto,
    origem: fromMatch ? fromMatch[1].trim() : '',
    dataEntrada: isoDate,
    conteudo: cleanBody,
    fileDocGuess: extractFileDoc(fullText),
    siopdGuess: extractSiopd(fullText)
  };
}

// Extração leve local-first de strings literais em PDFs não encriptados
function extractTextFromPdfBuffer(arrayBuffer) {
  const bytes = new Uint8Array(arrayBuffer);
  const latin1 = new TextDecoder('latin1').decode(bytes);
  const matches = latin1.match(/\(([^()\\]{3,})\)\s*Tj/g) || [];
  if (!matches.length) return '';
  return matches
    .map((m) => m.replace(/^\(/, '').replace(/\)\s*Tj$/, ''))
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function extractFileDoc(text) {
  const m = (text || '').match(/\b(?:FD|FileDoc)[\s:-]*([0-9]{4}\/[0-9]{1,6}|[0-9]{5,10})\b/i);
  return m ? m[1] : '';
}

function extractSiopd(text) {
  const m = (text || '').match(/\bSIOP-?D[\s:-]*([A-Z0-9\/-]{4,20})\b/i);
  return m ? m[1] : '';
}

// Mascaramento de Dados Pessoais (RGPD / PII)
export function maskSensitivePii(text) {
  if (!text) return '';
  return text
    // IBAN PT
    .replace(/\bPT50[0-9\s]{21,25}\b/gi, '[IBAN_MASCARADO]')
    // Emails
    .replace(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g, '[EMAIL_MASCARADO]')
    // Cartão de Cidadão (8 dígitos + check)
    .replace(/\b\d{8}\s?-?\s?\d\s?[A-Z0-9]{2}\d\b/g, '[CC_MASCARADO]')
    // NIF / NIPC (9 dígitos começados por 1,2,3,5,6,8,9)
    .replace(/\b[1235689]\d{8}\b/g, '[NIF_MASCARADO]')
    // Telemóveis / Telefones PT
    .replace(/\b(?:\+351\s?)?(?:9[1236]\d|2\d{2})[\s.-]?\d{3}[\s.-]?\d{3}\b/g, '[CONTACTO_MASCARADO]');
}
