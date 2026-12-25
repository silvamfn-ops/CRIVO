/**
 * CRIVO — Extrator Offline de Texto de Anexos PDF e Anonimização RGPD (Fase 4)
 * Sem dependências externas em runtime: suporta streams FlateDecode via DecompressionStream('deflate'),
 * streams não comprimidos, operadores PDF Tj / TJ / ' / " e sanitização de PII antes de envio à IA.
 */

function decodePdfLiteralString(raw) {
  let out = "";
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch === "\\" && i + 1 < raw.length) {
      const next = raw[i + 1];
      if (next === "n") { out += "\n"; i++; continue; }
      if (next === "r") { out += "\r"; i++; continue; }
      if (next === "t") { out += "\t"; i++; continue; }
      if (next === "b") { out += "\b"; i++; continue; }
      if (next === "f") { out += "\f"; i++; continue; }
      if (next === "(" || next === ")" || next === "\\") { out += next; i++; continue; }
      if (next === "\r" || next === "\n") {
        i++;
        if (next === "\r" && raw[i + 1] === "\n") i++;
        continue;
      }
      if (/[0-7]/.test(next)) {
        const octMatch = raw.slice(i + 1, i + 4).match(/^[0-7]{1,3}/);
        if (octMatch) {
          out += String.fromCharCode(parseInt(octMatch[0], 8));
          i += octMatch[0].length;
          continue;
        }
      }
    }
    out += ch;
  }
  return out;
}

function decodePdfHexString(hexRaw) {
  const clean = hexRaw.replace(/[^0-9A-Fa-f]/g, "");
  if (!clean) return "";
  const padded = clean.length % 2 === 1 ? clean + "0" : clean;
  const bytes = new Uint8Array(padded.length / 2);
  for (let i = 0; i < padded.length; i += 2) {
    bytes[i / 2] = parseInt(padded.slice(i, i + 2), 16);
  }
  // UTF-16BE BOM (FE FF)
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    try {
      return new TextDecoder("utf-16be", { fatal: false }).decode(bytes.subarray(2));
    } catch {
      // fallback
    }
  }
  // Heurística UTF-16BE sem BOM (muitos bytes zero nas posições pares)
  if (bytes.length >= 4 && bytes.length % 2 === 0) {
    let evenZeros = 0;
    for (let i = 0; i < bytes.length; i += 2) {
      if (bytes[i] === 0x00) evenZeros++;
    }
    if (evenZeros >= bytes.length / 4) {
      try {
        return new TextDecoder("utf-16be", { fatal: false }).decode(bytes);
      } catch {
        // fallback
      }
    }
  }
  return new TextDecoder("latin1", { fatal: false }).decode(bytes);
}

function extractTextFromPdfContentStream(streamText) {
  const chunks = [];
  // Remover secções fora de BT..ET se existirem blocos BT explícitos; caso contrário varrer o stream todo
  const btBlocks = streamText.match(/\bBT\b[\s\S]*?\bET\b/g);
  const target = btBlocks && btBlocks.length ? btBlocks.join("\n") : streamText;

  // Extrair arrays TJ: [ (abc) -120 (def) <0041> ] TJ
  const tjArrayRe = /\[((?:[^\[\]]|\([^()]*\))*)\]\s*TJ\b/g;
  let m;
  while ((m = tjArrayRe.exec(target)) !== null) {
    const inner = m[1];
    const tokenRe = /\(((?:\\.|[^\\()])*)\)|<([0-9A-Fa-f\s]+)>/g;
    let tm;
    let lineAcc = "";
    while ((tm = tokenRe.exec(inner)) !== null) {
      if (tm[1] !== undefined) {
        lineAcc += decodePdfLiteralString(tm[1]);
      } else if (tm[2] !== undefined) {
        lineAcc += decodePdfHexString(tm[2]);
      }
    }
    if (lineAcc.trim()) chunks.push(lineAcc);
  }

  // Extrair strings simples seguidas de Tj, ' ou "
  const singleOpRe = /(?:\(((?:\\.|[^\\()])*)\)|<([0-9A-Fa-f\s]+)>)\s*(?:Tj|'|")\b/g;
  while ((m = singleOpRe.exec(target)) !== null) {
    const val = m[1] !== undefined ? decodePdfLiteralString(m[1]) : decodePdfHexString(m[2]);
    if (val.trim()) chunks.push(val);
  }

  return chunks.join(" ");
}

async function inflateDeflateBytes(compressedBytes) {
  if (typeof DecompressionStream === "undefined") return null;
  for (const format of ["deflate", "deflate-raw"]) {
    try {
      const ds = new DecompressionStream(format);
      const writer = ds.writable.getWriter();
      writer.write(compressedBytes);
      writer.close();
      const outBuf = await new Response(ds.readable).arrayBuffer();
      return new Uint8Array(outBuf);
    } catch {
      // tentar próximo formato
    }
  }
  return null;
}

function indexOfBytes(haystack, needle, startIdx = 0) {
  outer: for (let i = startIdx; i <= haystack.length - needle.length; i++) {
    for (let j = 0; j < needle.length; j++) {
      if (haystack[i + j] !== needle[j]) continue outer;
    }
    return i;
  }
  return -1;
}

export function anonymizePdfTextForAI(rawText) {
  if (!rawText) return "";
  return String(rawText)
    // E-mails
    .replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, "[EMAIL_ANONIMIZADO]")
    // IBAN PT ou internacional
    .replace(/\b[A-Z]{2}\d{2}(?:\s?[0-9A-Z]{4}){3,7}\b/g, "[IBAN_ANONIMIZADO]")
    // NIF / NIPC / NISS (9 a 11 dígitos isolados precedidos ou não de prefixo)
    .replace(/\b(?:NIF|NIPC|NISS|CC|BI)\s*[:º°.]?\s*[0-9A-Z]{8,12}\b/gi, "[ID_FISCAL_CIVIL_ANONIMIZADO]")
    .replace(/\b[12356789]\d{8}\b/g, "[NIF_ANONIMIZADO]")
    // Contactos telefónicos PT (+351 ou 9x / 2x)
    .replace(/(?:\+351\s?)?\b(?:9[1236]\d|2\d{2})[\s.-]?\d{3}[\s.-]?\d{3}\b/g, "[TELEFONE_ANONIMIZADO]")
    // Matrículas portuguesas (AA-00-AA, 00-AA-00, 00-00-AA, AA-00-00)
    .replace(/\b(?:[A-Z]{2}-\d{2}-[A-Z]{2}|\d{2}-[A-Z]{2}-\d{2}|\d{2}-\d{2}-[A-Z]{2}|[A-Z]{2}-\d{2}-\d{2})\b/g, "[MATRICULA_ANONIMIZADA]")
    // Moradas explícitas (Rua/Av./Travessa/Largo/Praceta...)
    .replace(/\b(?:Rua|Avenida|Av\.|Travessa|Tv\.|Largo|Praceta|Estrada|Alameda)\s+[^\n,;]{4,60}/gi, "[MORADA_ANONIMIZADA]")
    // Código postal PT (0000-000)
    .replace(/\b\d{4}-\d{3}\b/g, "[CP_ANONIMIZADO]");
}

export async function extractPdfTextOffline(arrayBuffer, fileName = "documento.pdf") {
  const bytes = new Uint8Array(arrayBuffer);
  const latin = new TextDecoder("latin1", { fatal: false }).decode(bytes);

  const isPdfHeader = latin.slice(0, 16).includes("%PDF-");
  if (!isPdfHeader) {
    return {
      fileName,
      isPdf: false,
      hasText: false,
      isImageOnly: false,
      pageCountEstimate: 0,
      extractedText: "",
      anonymizedText: "",
      warning: ""
    };
  }

  const pageMatches = latin.match(/\/Type\s*\/Page\b/g) || [];
  const pageCountEstimate = pageMatches.length || 1;
  const hasImageXObjects = /\/Subtype\s*\/Image\b/i.test(latin);

  const streamMarker = new TextEncoder().encode("stream");
  const endStreamMarker = new TextEncoder().encode("endstream");

  const extractedSegments = [];
  let cursor = 0;

  while (cursor < bytes.length) {
    const sIdx = indexOfBytes(bytes, streamMarker, cursor);
    if (sIdx < 0) break;

    // Verificar dicionário imediatamente antes de "stream"
    const dictStart = Math.max(0, sIdx - 600);
    const dictSnippet = latin.slice(dictStart, sIdx);
    const isFlate = /\/Filter\s*(?:\[[^\]]*\/FlateDecode|\/FlateDecode)/i.test(dictSnippet);
    const isImageStream = /\/Subtype\s*\/Image\b/i.test(dictSnippet);

    let dataStart = sIdx + streamMarker.length;
    if (bytes[dataStart] === 0x0d && bytes[dataStart + 1] === 0x0a) dataStart += 2;
    else if (bytes[dataStart] === 0x0a || bytes[dataStart] === 0x0d) dataStart += 1;

    const eIdx = indexOfBytes(bytes, endStreamMarker, dataStart);
    if (eIdx < 0) break;

    if (!isImageStream && eIdx > dataStart) {
      let dataEnd = eIdx;
      while (dataEnd > dataStart && (bytes[dataEnd - 1] === 0x0a || bytes[dataEnd - 1] === 0x0d)) {
        dataEnd--;
      }
      const rawSlice = bytes.subarray(dataStart, dataEnd);

      let decodedStream = "";
      if (isFlate) {
        const inflated = await inflateDeflateBytes(rawSlice);
        if (inflated) {
          decodedStream = new TextDecoder("latin1", { fatal: false }).decode(inflated);
        }
      } else {
        decodedStream = new TextDecoder("latin1", { fatal: false }).decode(rawSlice);
      }

      if (decodedStream && (decodedStream.includes("Tj") || decodedStream.includes("TJ") || decodedStream.includes("BT"))) {
        const txt = extractTextFromPdfContentStream(decodedStream);
        if (txt.trim()) {
          extractedSegments.push(txt.trim());
        }
      }
    }

    cursor = eIdx + endStreamMarker.length;
  }

  const combinedText = extractedSegments
    .join("\n")
    .replace(/[^\S\n]{2,}/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  // Contar caracteres alfanuméricos reais para distinguir texto útil de ruído binário/glifos
  const alphaNumCount = (combinedText.match(/[A-Za-zÀ-ÿ0-9]/g) || []).length;
  const hasText = alphaNumCount >= 25;
  const isImageOnly = !hasText && (hasImageXObjects || bytes.length > 2048);

  const warning = !hasText
    ? `ALERTA PDF SEM TEXTO (apenas imagem/digitalização): O anexo "${fileName}" não contém camada de texto selecionável (requer OCR ou transcrição manual dos elementos relevantes).`
    : "";

  const anonymizedText = hasText ? anonymizePdfTextForAI(combinedText).slice(0, 12000) : "";

  return {
    fileName,
    isPdf: true,
    hasText,
    isImageOnly,
    pageCountEstimate,
    extractedText: hasText ? combinedText.slice(0, 12000) : "",
    anonymizedText,
    warning
  };
}
