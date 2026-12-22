
export async function listAvailableModels(apiKey) {
  if (!apiKey || !apiKey.trim()) {
    throw new Error("Introduza a chave API do Gemini antes de listar os modelos.");
  }
  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models?key=${encodeURIComponent(apiKey.trim())}`;
  const response = await fetch(endpoint);
  if (!response.ok) {
    const errBody = await response.text();
    throw new Error(`Erro HTTP ${response.status} ao listar modelos: ${errBody.slice(0, 220)}`);
  }
  const data = await response.json();
  const models = (data.models || [])
    .filter((m) => Array.isArray(m.supportedGenerationMethods) && m.supportedGenerationMethods.includes("generateContent"))
    .map((m) => ({
      name: (m.name || "").replace(/^models\//, ""),
      displayName: m.displayName || ""
    }))
    .filter((m) => m.name.toLowerCase().includes("gemini"));
  return models;
}

export async function analyzeExpediente({ apiKey, model, systemPrompt, userPrompt }) {
  if (!apiKey || !apiKey.trim()) {
    throw new Error("Introduza a chave API do Gemini no cabeçalho antes de executar a triagem.");
  }

  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey.trim())}`;
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 45000);

  try {
    const response = await fetch(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      signal: controller.signal,
      body: JSON.stringify({
        system_instruction: {
          parts: [{ text: systemPrompt }]
        },
        contents: [
          {
            role: "user",
            parts: [{ text: userPrompt }]
          }
        ],
        generationConfig: {
          temperature: 0.15,
          topP: 0.9
        }
      })
    });

    if (!response.ok) {
      const errBody = await response.text();
      throw new Error(`Erro HTTP ${response.status} na API Gemini: ${errBody.slice(0, 220)}`);
    }

    const data = await response.json();
    const rawText = data?.candidates?.[0]?.content?.parts?.map((p) => p.text || "").join("\n") || "";

    if (!rawText) {
      throw new Error("A resposta da API Gemini veio vazia.");
    }

    return parseStructuredResponse(rawText);
  } catch (err) {
    if (err.name === "AbortError") {
      throw new Error("Tempo limite excedido (45s) ao contactar a API Gemini. O expediente mantém-se guardado localmente.");
    }
    throw err;
  } finally {
    clearTimeout(timeoutId);
  }
}

export function parseStructuredResponse(rawText) {
  const jsonMatch = rawText.match(/```json\s*([\s\S]*?)```/i);
  let structured = null;
  let markdownReport = rawText;

  if (jsonMatch) {
    try {
      structured = JSON.parse(jsonMatch[1].trim());
      markdownReport = rawText.replace(jsonMatch[0], "").trim();
    } catch (e) {
      throw new Error("Não foi possível interpretar o bloco JSON devolvido pelo modelo.");
    }
  } else {
    throw new Error("A resposta não incluiu o bloco JSON estruturado obrigatório.");
  }

  return { structured, markdownReport, rawText };
}
