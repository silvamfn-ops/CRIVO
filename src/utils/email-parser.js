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
  return m ? m[1].replace(/\r?\n[ \t]+/g, " ").trim() : "";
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
  // Linhas sem espaços muito longas (hashes, tokens base64, IDs internos)
  if (!s.includes(" ") && s.length > 28) return true;
  // Pares chave=valor técnicos típicos de cabeçalhos SMTP/SPF/DKIM
  if (/^[a-z0-9_-]+=[^\s]{6,}/i.test(s) && (s.includes(";") || s.includes("="))) return true;
  // Demasiados caracteres de controlo/pontuação técnica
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

function extractReadableStringsFromMsg(buffer) {
  const bytes = new Uint8Array(buffer);

  // 1. Extrair blocos UTF-16LE (onde o Outlook guarda Assunto, Remetente e Corpo PR_BODY_W)
  const utf16 = new TextDecoder("utf-16le", { fatal: false }).decode(bytes);
  const utf16Chunks = utf16.match(/[\u0020-\u007E\u00C0-\u024F\r\n\t]{16,}/g) || [];

  const cleanedChunks = [];
  for (const chunk of utf16Chunks) {
    const cleaned = cleanMsgBlock(chunk);
    if (cleaned.length >= 15) {
      cleanedChunks.push(cleaned);
    }
  }

  // Ordenar privilegiando blocos com frases longas (corpo da mensagem) e remover duplicados
  const unique = [];
  const seen = new Set();
  for (const block of cleanedChunks) {
    const key = block.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      unique.push(block);
    }
  }

  // Separar linhas curtas (assunto/remetente) de parágrafos longos (corpo)
  const headersOrShort = unique.filter((b) => b.length < 140 && b.includes(" "));
  const bodyBlocks = unique.filter((b) => b.length >= 140);

  const combined = [...headersOrShort.slice(0, 6), ...bodyBlocks]
    .join("\n\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  if (combined.length >= 40) {
    return combined.slice(0, 14000);
  }

  // 2. Fallback Latin-1 / UTF-8 caso o .msg tenha corpo em ANSI/HTML comprimido
  const latin = new TextDecoder("latin1", { fatal: false }).decode(bytes);
  const htmlMatch = latin.match(/<html[\s\S]*?<\/html>/i);
  if (htmlMatch) {
    const stripped = stripHtml(htmlMatch[0]);
    if (stripped.length >= 30) return stripped.slice(0, 14000);
  }

  const asciiChunks = latin.match(/[ -~\xC0-\xFF\r\n]{20,}/g) || [];
  const fallbackCleaned = asciiChunks
    .map(cleanMsgBlock)
    .filter((s) => s.length >= 20 && s.includes(" "));

  return Array.from(new Set(fallbackCleaned)).join("\n\n").slice(0, 10000).trim();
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
    parsedText = extractReadableStringsFromMsg(buffer);
    warning = "Ficheiro .msg extraído com filtro anti-cabeçalhos; confirme o texto antes da triagem.";
  } else if (lower.endsWith(".html") || lower.endsWith(".htm")) {
    format = "HTML";
    const raw = new TextDecoder("utf-8", { fatal: false }).decode(buffer);
    parsedText = stripHtml(raw);
  } else {
    format = "TXT";
    parsedText = new TextDecoder("utf-8", { fatal: false }).decode(buffer).trim();
  }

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
    warning
  };
}
