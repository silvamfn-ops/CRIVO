import { sha256HexFromBuffer } from "../storage/crypto.js";

function decodeQuotedPrintable(str) {
  return str
    .replace(/=\r?\n/g, "")
    .replace(/=([0-9A-Fa-f]{2})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
}

function decodeBase64Utf8(b64) {
  try {
    const clean = b64.replace(/\s+/g, "");
    const bin = atob(clean);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new TextDecoder("utf-8", { fatal: false }).decode(bytes);
  } catch {
    return b64;
  }
}

function decodeMimeEncodedWords(str) {
  if (!str) return "";
  return str.replace(/=\?([^?]+)\?([BQ])\?([^?]+)\?=/gi, (_, charset, encoding, data) => {
    try {
      const enc = encoding.toUpperCase();
      if (enc === "B") {
        const bin = atob(data.replace(/\s+/g, ""));
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        return new TextDecoder(charset || "utf-8", { fatal: false }).decode(bytes);
      }
      if (enc === "Q") {
        const qp = data.replace(/_/g, " ").replace(/=([0-9A-Fa-f]{2})/g, (__, h) =>
          String.fromCharCode(parseInt(h, 16))
        );
        return qp;
      }
    } catch {
      // fallback
    }
    return data;
  });
}

function stripHtml(html) {
  const doc = new DOMParser().parseFromString(html, "text/html");
  doc.querySelectorAll("style, script").forEach((el) => el.remove());
  return (doc.body?.textContent || "")
    .replace(/\r\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function extractHeader(headersText, name) {
  const re = new RegExp(`^${name}:\\s*([^\\r\\n]*(?:\\r?\\n[ \\t]+[^\\r\\n]*)*)`, "im");
  const m = headersText.match(re);
  if (!m) return "";
  return decodeMimeEncodedWords(m[1].replace(/\r?\n[ \t]+/g, " ").trim());
}

function parseEmlText(text) {
  const normalized = text.replace(/\r\n/g, "\n");
  const splitIdx = normalized.indexOf("\n\n");
  const headers = splitIdx >= 0 ? normalized.slice(0, splitIdx) : "";
  const bodyRaw = splitIdx >= 0 ? normalized.slice(splitIdx + 2) : normalized;

  const subject = extractHeader(headers, "Subject");
  const from = extractHeader(headers, "From");
  const date = extractHeader(headers, "Date");

  let body = bodyRaw;
  const ct = extractHeader(headers, "Content-Type");
  const boundaryMatch = ct.match(/boundary="?([^";\s]+)"?/i);

  if (boundaryMatch) {
    const boundary = boundaryMatch[1];
    const parts = bodyRaw.split(`--${boundary}`);
    let plainPart = "";
    let htmlPart = "";
    for (const part of parts) {
      if (!part.trim() || part.trim() === "--") continue;
      const pSplit = part.indexOf("\n\n");
      const pHeaders = pSplit >= 0 ? part.slice(0, pSplit) : "";
      let pBody = pSplit >= 0 ? part.slice(pSplit + 2) : part;
      const pTransfer = extractHeader(pHeaders, "Content-Transfer-Encoding").toLowerCase();
      if (pTransfer.includes("quoted-printable")) {
        pBody = decodeQuotedPrintable(pBody);
      } else if (pTransfer.includes("base64")) {
        pBody = decodeBase64Utf8(pBody);
      }
      if (/text\/plain/i.test(pHeaders) && !plainPart) {
        plainPart = pBody.trim();
      } else if (/text\/html/i.test(pHeaders) && !htmlPart) {
        htmlPart = stripHtml(pBody);
      }
    }
    body = plainPart || htmlPart || bodyRaw.trim();
  } else {
    const transfer = extractHeader(headers, "Content-Transfer-Encoding").toLowerCase();
    if (transfer.includes("quoted-printable")) {
      body = decodeQuotedPrintable(body);
    } else if (transfer.includes("base64")) {
      body = decodeBase64Utf8(body);
    }
    if (/text\/html/i.test(ct)) {
      body = stripHtml(body);
    }
  }

  const metaLines = [];
  if (subject) metaLines.push(`Assunto: ${subject}`);
  if (from) metaLines.push(`De: ${from}`);
  if (date) metaLines.push(`Data: ${date}`);

  const fullText = metaLines.length
    ? `${metaLines.join("\n")}\n\n${body.trim()}`
    : body.trim();

  return { subject, from, date, text: fullText };
}

const NOISE_LINE_RE = /^(Mime-Version|Received|DKIM-Signature|ARC-|Authentication-Results|Received-SPF|Return-Path|Delivered-To|Message-ID|Thread-Topic|Thread-Index|Content-Type|Content-Transfer-Encoding|Content-Language|Accept-Language|X-MS-|X-Microsoft-|X-Forefront-|X-OriginatorOrg|X-EOP|X-Proofpoint|X-Spam|X-Mailer|X-MS-Exchange|X-MS-PublicAttrs|X-MS-Has-Attach|X-MS-TNEF|X-MS-Office365|X-MS-Traffic|X-MS-TRInterop|X-Forefront-Antispam|X-OriginatorOrg|ConnectorID|MessageCorrelationID|ThreatScanner|LastIndexingAttemptTime|permitted sender identity|List-Unsubscribe|Boundary=|charset=|Root Entry|__properties_version|__substg1\.0_|__nameid_version|IPM\.Note|SMTP|EX:|\/O=)/i;

function isLikelyHeaderOrMachineNoise(line) {
  const s = line.trim();
  if (!s) return true;
  if (NOISE_LINE_RE.test(s)) return true;
  if (!s.includes(" ") && s.length > 28) return true;
  if (/^[a-z0-9_-]+=[^\s]{6,}/i.test(s) && (s.includes(";") || s.includes("="))) return true;
  const letters = (s.match(/[A-Za-zÀ-ÿ]/g) || []).length;
  if (letters < s.length * 0.45) return true;
  return false;
}

function cleanMsgBlock(rawBlock) {
  const lines = rawBlock
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.length >= 3 && !isLikelyHeaderOrMachineNoise(l));

  return lines.join("\n");
}

function extractMsgMetadataAndBody(buffer) {
  const bytes = new Uint8Array(buffer);
  const utf16 = new TextDecoder("utf-16le", { fatal: false }).decode(bytes);
  const utf16Chunks = utf16.match(/[\u0020-\u007E\u00C0-\u024F\r\n\t]{8,}/g) || [];

  const cleanedChunks = [];
  for (const chunk of utf16Chunks) {
    const cleaned = cleanMsgBlock(chunk);
    if (cleaned.length >= 6) {
      cleanedChunks.push(cleaned);
    }
  }

  const unique = [];
  const seen = new Set();
  for (const block of cleanedChunks) {
    const key = block.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      unique.push(block);
    }
  }

  // Tentar identificar Assunto e Remetente nos blocos curtos UTF-16LE do Outlook
  let detectedSubject = "";
  let detectedFrom = "";
  for (const b of unique) {
    if (!detectedSubject && /^Assunto\s*:/i.test(b)) {
      detectedSubject = b.replace(/^Assunto\s*:/i, "").trim();
    } else if (!detectedFrom && /^De\s*:/i.test(b)) {
      detectedFrom = b.replace(/^De\s*:/i, "").trim();
    } else if (!detectedFrom && /@/.test(b) && b.length < 100 && !b.includes("\n")) {
      detectedFrom = b.trim();
    } else if (!detectedSubject && b.length >= 8 && b.length < 140 && !b.includes("\n") && !/@/.test(b) && !/^IPM\./i.test(b)) {
      detectedSubject = b.trim();
    }
  }

  const headersOrShort = unique.filter((b) => b.length >= 15 && b.length < 140 && b.includes(" "));
  const bodyBlocks = unique.filter((b) => b.length >= 140);

  const combined = [...headersOrShort.slice(0, 6), ...bodyBlocks]
    .join("\n\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  if (combined.length >= 40) {
    return {
      text: combined.slice(0, 14000),
      subject: detectedSubject,
      from: detectedFrom
    };
  }

  // Fallback Latin-1 / HTML
  const latin = new TextDecoder("latin1", { fatal: false }).decode(bytes);
  const htmlMatch = latin.match(/<html[\s\S]*?<\/html>/i);
  if (htmlMatch) {
    const stripped = stripHtml(htmlMatch[0]);
    if (stripped.length >= 30) {
      return { text: stripped.slice(0, 14000), subject: detectedSubject, from: detectedFrom };
    }
  }

  const asciiChunks = latin.match(/[ -~\xC0-\xFF\r\n]{20,}/g) || [];
  const fallbackCleaned = asciiChunks
    .map(cleanMsgBlock)
    .filter((s) => s.length >= 20 && s.includes(" "));

  return {
    text: Array.from(new Set(fallbackCleaned)).join("\n\n").slice(0, 10000).trim(),
    subject: detectedSubject,
    from: detectedFrom
  };
}

/**
 * Extrai automaticamente NUP, N.º FileDoc e Assunto a partir do cabeçalho/corpo e nome do ficheiro.
 */
export function extractStructuredMetadataFromEmail({ subject = "", text = "", fileName = "" } = {}) {
  const combinedSource = `${subject}\n${text}\n${fileName}`;

  // 1. NUP (Padrão judicial/policial português: ex. 198/26.0T9LSB, 1234/25.8PBLSB, ou precedido de "NUP")
  let nup = "";
  const explicitNupMatch = combinedSource.match(/\bNUP\s*[:º°.-]?\s*(\d{1,6}\/\d{2}\.\d[A-Z0-9]{2,8})\b/i);
  if (explicitNupMatch) {
    nup = explicitNupMatch[1].toUpperCase();
  } else {
    const patternNupMatch = combinedSource.match(/\b(\d{1,6}\/\d{2}\.\d[A-Z]{2}[A-Z0-9]{2,6})\b/i);
    if (patternNupMatch) {
      nup = patternNupMatch[1].toUpperCase();
    }
  }

  // 2. N.º FileDoc (ex.: FileDoc: 2026/12345, Nº FileDoc 123456, FileDoc n.º 2026-00451, Registo FileDoc: ...)
  let fileDoc = "";
  const fileDocPatterns = [
    /\b(?:N\.?[º°o]\s*)?FileDoc\s*(?:n\.?[º°o])?\s*[:#.-]?\s*([A-Z0-9./-]{3,32})/i,
    /\bRegisto\s+FileDoc\s*[:#.-]?\s*([A-Z0-9./-]{3,32})/i,
    /\bFD[\s_-]?(\d{4}[/-]\d{2,10})\b/i
  ];
  for (const re of fileDocPatterns) {
    const m = combinedSource.match(re);
    if (m && m[1]) {
      fileDoc = m[1].replace(/[.,;)]+$/, "").trim();
      break;
    }
  }

  // 3. Assunto limpo (sem prefixos Re:/Fw:/Fwd:/Enc: e sem códigos NUP/FileDoc redundantes no início)
  let cleanSubject = String(subject || "").trim();
  if (!cleanSubject) {
    const subjLine = text.match(/^Assunto\s*:\s*(.+)$/im);
    if (subjLine) cleanSubject = subjLine[1].trim();
  }
  if (!cleanSubject && fileName) {
    cleanSubject = fileName.replace(/\.[^.]+$/, "").replace(/[_]+/g, " ").trim();
  }
  cleanSubject = cleanSubject
    .replace(/^(?:(?:RE|FW|FWD|ENC|RES)\s*:\s*)+/gi, "")
    .replace(/\s{2,}/g, " ")
    .trim()
    .slice(0, 140);

  return {
    nup,
    fileDoc,
    assunto: cleanSubject
  };
}

/**
 * Avalia automaticamente os 6 critérios da Checklist de Dados Mínimos a partir do texto extraído do e-mail.
 */
export function detectChecklistItemsFromEmailText(text, meta = {}) {
  const src = String(text || "");
  const fullContext = `${meta.from || ""}\n${meta.subject || ""}\n${src}`;

  // 1. Identificação do denunciante (Nome, CC/BI, NIF, morada, contacto, qualidade)
  const hasEmailOrPhone = /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/i.test(fullContext) ||
    /(?:\+351\s?)?\b(?:9[1236]\d|2\d{2})[\s.-]?\d{3}[\s.-]?\d{3}\b/.test(fullContext);
  const hasIdDoc = /\b(?:CC|Cart[aã]o\s+de\s+Cidad[aã]o|BI|Bilhete\s+de\s+Identidade|Passaporte|NIF|NIPC)\s*[:º°.]?\s*[0-9A-Z]{7,12}\b/i.test(src);
  const hasDenuncianteName = /\b(?:denunciante|queixoso|participante|ofendido|subscritor|nome\s+completo|eu,?\s+[A-ZÀ-Ÿ][a-zà-ÿ]+\s+[A-ZÀ-Ÿ][a-zà-ÿ]+)\b/i.test(src);
  const hasMorada = /\b(?:residente\s+na|morada|Rua|Avenida|Av\.|Travessa|Largo|Praceta|\d{4}-\d{3})\b/i.test(src);
  const identificacaoPresente = (hasIdDoc && (hasDenuncianteName || hasEmailOrPhone)) ||
    (hasDenuncianteName && hasEmailOrPhone && hasMorada);

  // 2. Cronologia e local (Data/hora e freguesia/concelho/local)
  const hasDateRef = /\b(?:\d{1,2}[/-]\d{1,2}[/-]\d{2,4}|\d{4}-\d{2}-\d{2}|\d{1,2}\s+de\s+(?:janeiro|fevereiro|mar[cç]o|abril|maio|junho|julho|agosto|setembro|outubro|novembro|dezembro)(?:\s+de\s+\d{4})?|pelas\s+\d{1,2}[h:]\d{2})\b/i.test(src);
  const hasLocationRef = /\b(?:freguesia|concelho|distrito|localidade|lugar\s+de|sito\s+(?:em|na|no)|via\s+p[uú]blica|estabelecimento|loja|resid[eê]ncia|Rua|Avenida|Estrada|IC\d+|A\d+|EN\d+)\b/i.test(src);
  const cronologiaLocalPresente = hasDateRef && hasLocationRef;

  // 3. Narrativa factual (Ação, meios, prejuízo/valor, descrição minimamente desenvolvida)
  const hasActionVerbs = /\b(?:furt(?:ou|aram)|roub(?:ou|aram)|burl(?:ou|aram)|agred(?:iu|iram)|amea[cç](?:ou|aram)|danific(?:ou|aram)|apropri(?:ou|aram)|transfer(?:i|iu)|aced(?:eu|eram)|subtra(?:iu|íram)|injuri(?:ou|aram)|difam(?:ou|aram)|extorqu(?:iu|iram))\b/i.test(src);
  const hasDamageOrMeans = /\b(?:preju[ií]zo|valor\s+de|montante|euros?|€|transfer[eê]ncia|MB\s*Way|cart[aã]o\s+banc[aá]rio|conta\s+banc[aá]ria|viol[eê]ncia|arrombamento|arma)\b/i.test(src);
  const narrativaPresente = src.trim().length >= 140 && (hasActionVerbs || hasDamageOrMeans);

  // 4. Suspeitos/Arguidos (Identificação, matrícula, IBAN, perfil/URL, telefone suspeito)
  const suspeitosPresente = /\b(?:suspeito|arguido|autor(?:es)?|denunciado|indiv[ií]duo|matr[ií]cula|viatura|[A-Z]{2}-\d{2}-[A-Z]{2}|\d{2}-[A-Z]{2}-\d{2}|\d{2}-\d{2}-[A-Z]{2}|[A-Z]{2}-\d{2}-\d{2}|IBAN|PT50|perfil|https?:\/\/|instagram|facebook|whatsapp|olx|mbway)\b/i.test(src);

  // 5. Meios de prova (Testemunhas, faturas, comprovativos, logs/cabeçalhos, vídeos, relatórios)
  const provasPresente = /\b(?:testemunha|fatura|recibo|comprovativo|extrato|print|captura\s+de\s+ecr[aã]|imagem|v[ií]deo|cctv|videovigil[aâ]ncia|relat[oó]rio\s+m[eé]dico|auto\s+de|em\s+anexo|junto\s+se\s+envia|segue\s+em\s+anexo|logs?|cabe[cç]alhos)\b/i.test(src);

  // 6. Vontade processual (Manifestação expressa de queixa / procedimento criminal)
  const vontadePresente = /\b(?:desej(?:a|o)\s+procedimento\s+criminal|apresent(?:a|o)\s+queixa|formaliz(?:a|o)\s+queixa|queixa-crime|procedimento\s+criminal\s+contra|pretend(?:e|o)\s+que\s+seja\s+instaurado\s+procedimento)\b/i.test(src);

  return {
    "Identificação do denunciante": identificacaoPresente,
    "Cronologia e local": cronologiaLocalPresente,
    "Narrativa factual": narrativaPresente,
    "Suspeitos/Arguidos": suspeitosPresente,
    "Meios de prova": provasPresente,
    "Vontade processual": vontadePresente
  };
}

export async function parseDroppedMessageFile(file) {
  const buffer = await file.arrayBuffer();
  const sha256 = await sha256HexFromBuffer(buffer);
  const name = file.name || "mensagem";
  const lower = name.toLowerCase();

  let parsedText = "";
  let parsedDate = "";
  let timestampIso = file.lastModified ? new Date(file.lastModified).toISOString() : new Date().toISOString();
  let subject = "";
  let from = "";
  let format = "texto";
  let warning = "";

  if (lower.endsWith(".eml")) {
    format = "EML";
    const raw = new TextDecoder("utf-8", { fatal: false }).decode(buffer);
    const info = parseEmlText(raw);
    parsedText = info.text;
    subject = info.subject || "";
    from = info.from || "";
    if (info.date) {
      const d = new Date(info.date);
      if (!Number.isNaN(d.getTime())) {
        parsedDate = d.toISOString().slice(0, 10);
        timestampIso = d.toISOString();
      }
    }
  } else if (lower.endsWith(".msg")) {
    format = "MSG (Outlook)";
    const msgInfo = extractMsgMetadataAndBody(buffer);
    parsedText = msgInfo.text;
    subject = msgInfo.subject || "";
    from = msgInfo.from || "";
    warning = "Ficheiro .msg extraído com filtro anti-cabeçalhos; confirme o texto antes da triagem.";
  } else if (lower.endsWith(".html") || lower.endsWith(".htm")) {
    format = "HTML";
    const raw = new TextDecoder("utf-8", { fatal: false }).decode(buffer);
    parsedText = stripHtml(raw);
  } else {
    format = "TXT";
    parsedText = new TextDecoder("utf-8", { fatal: false }).decode(buffer).trim();
  }

  const extractedMeta = extractStructuredMetadataFromEmail({
    subject,
    text: parsedText,
    fileName: name
  });

  if (!subject && extractedMeta.assunto) {
    subject = extractedMeta.assunto;
  }

  const checklistDetections = detectChecklistItemsFromEmailText(parsedText, {
    subject,
    from
  });

  return {
    name,
    format,
    size: file.size,
    sha256,
    text: parsedText,
    date: parsedDate,
    timestampIso,
    subject,
    from,
    warning,
    extractedMeta,
    checklistDetections
  };
}
