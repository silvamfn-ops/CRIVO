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
  const re = new RegExp(`^${name}:\s*([^\r\n]*(?:\r?\n[ \t]+[^\r\n]*)*)`, "im");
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

function extractReadableStringsFromMsg(buffer) {
  // Extração local best-effort para ficheiros .msg (Outlook OLE2/CFB) sem dependências externas
  const utf16 = new TextDecoder("utf-16le", { fatal: false }).decode(new Uint8Array(buffer));
  const matches = utf16.match(/[\u0020-\u007E\u00C0-\u024F\r\n\t]{12,}/g) || [];
  const filtered = matches
    .map((s) => s.trim())
    .filter((s) => !/^(Root Entry|__properties_version|__substg1\.0_|__nameid_version)/i.test(s));

  const unique = Array.from(new Set(filtered));
  const joined = unique.join("\n").replace(/\n{3,}/g, "\n\n").trim();

  if (joined.length >= 40) {
    return joined.slice(0, 12000);
  }

  const latin = new TextDecoder("latin1", { fatal: false }).decode(new Uint8Array(buffer));
  const asciiMatches = latin.match(/[ -~]{16,}/g) || [];
  return asciiMatches.join("\n").slice(0, 8000).trim();
}

export async function parseDroppedMessageFile(file) {
  const buffer = await file.arrayBuffer();
  const sha256 = await sha256HexFromBuffer(buffer);
  const name = file.name || "mensagem";
  const lower = name.toLowerCase();

  let parsedText = "";
  let parsedDate = "";
  let format = "texto";
  let warning = "";

  if (lower.endsWith(".eml")) {
    format = "EML";
    const raw = new TextDecoder("utf-8", { fatal: false }).decode(buffer);
    const info = parseEmlText(raw);
    parsedText = info.text;
    if (info.date) {
      const d = new Date(info.date);
      if (!Number.isNaN(d.getTime())) parsedDate = d.toISOString().slice(0, 10);
    }
  } else if (lower.endsWith(".msg")) {
    format = "MSG (Outlook)";
    parsedText = extractReadableStringsFromMsg(buffer);
    warning = "Ficheiro .msg extraído em modo local aproximado; confirme sempre o texto integral antes da triagem.";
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
    warning
  };
}
