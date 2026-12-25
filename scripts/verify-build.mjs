#!/usr/bin/env node
/**
 * CRIVO — Verificação Automatizada de Build e Integridade (Node.js puro)
 * 1. Valida a sintaxe JS/MJS de todos os ficheiros com `node --check`.
 * 2. Verifica se todos os imports relativos em ES Modules existem no repositório.
 * 3. Deteta declarações de funções de topo duplicadas no mesmo módulo.
 * 4. Valida ficheiros JSON/Manifest e os assets declarados em `sw.js`.
 */

import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, "..");

const IGNORED_DIRS = new Set([".git", ".github", "node_modules"]);
const errors = [];
const jsFiles = [];
const jsonFiles = [];

function walk(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (IGNORED_DIRS.has(entry.name)) continue;
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walk(fullPath);
    } else if (entry.isFile()) {
      if (entry.name.endsWith(".js") || entry.name.endsWith(".mjs")) {
        jsFiles.push(fullPath);
      } else if (entry.name.endsWith(".json") || entry.name.endsWith(".webmanifest")) {
        jsonFiles.push(fullPath);
      }
    }
  }
}

function rel(filePath) {
  return path.relative(ROOT_DIR, filePath).replace(/\\/g, "/");
}

function stripCommentsAndStrings(source) {
  // Remove comentários de linha e de bloco mantendo contagem de linhas
  return source
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " "))
    .replace(/(^|[^:\\])\/\/[^\n]*/g, "$1");
}

function checkSyntax(filePath) {
  const res = spawnSync(process.execPath, ["--check", filePath], {
    encoding: "utf8"
  });
  if (res.status !== 0) {
    errors.push(`[SINTAXE] ${rel(filePath)}:\n${(res.stderr || res.stdout || "").trim()}`);
  }
}

function checkRelativeImports(filePath, content) {
  const clean = stripCommentsAndStrings(content);
  const importRegex = /(?:import|export)\s+(?:[^'"]*?from\s+)?['"]([^'"]+)['"]|import\s*\(\s*['"]([^'"]+)['"]\s*\)/g;
  let match;
  while ((match = importRegex.exec(clean)) !== null) {
    const specifier = match[1] || match[2];
    if (!specifier || !specifier.startsWith(".")) continue;
    const cleanSpec = specifier.split("?")[0].split("#")[0];
    const resolved = path.resolve(path.dirname(filePath), cleanSpec);
    if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
      errors.push(`[IMPORT INEXISTENTE] Em ${rel(filePath)}: '${specifier}' -> não encontrado (${rel(resolved)})`);
    }
  }
}

function checkDuplicateFunctions(filePath, content) {
  const clean = stripCommentsAndStrings(content);
  // Deteta declarações de função ao nível de topo (sem indentação)
  const fnRegex = /^(?:export\s+(?:default\s+)?)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)\s*\(/gm;
  const seen = new Map();
  let match;
  while ((match = fnRegex.exec(clean)) !== null) {
    const fnName = match[1];
    const lineNum = clean.slice(0, match.index).split("\n").length;
    if (seen.has(fnName)) {
      errors.push(
        `[FUNÇÃO DUPLICADA] Em ${rel(filePath)}: '${fnName}' declarada nas linhas ${seen.get(fnName)} e ${lineNum}`
      );
    } else {
      seen.set(fnName, lineNum);
    }
  }
}

function checkJsonFiles() {
  for (const filePath of jsonFiles) {
    try {
      const raw = fs.readFileSync(filePath, "utf8");
      JSON.parse(raw);
    } catch (err) {
      errors.push(`[JSON INVÁLIDO] ${rel(filePath)}: ${err.message}`);
    }
  }
}

function checkServiceWorkerAssets() {
  const swPath = path.join(ROOT_DIR, "sw.js");
  if (!fs.existsSync(swPath)) {
    errors.push("[SW] Ficheiro sw.js não encontrado na raiz.");
    return;
  }
  const swContent = fs.readFileSync(swPath, "utf8");
  const assetsMatch = swContent.match(/const\s+ASSETS\s*=\s*\[([\s\S]*?)\];/);
  if (!assetsMatch) {
    errors.push("[SW] Lista ASSETS não encontrada em sw.js.");
    return;
  }
  const itemRegex = /['"]([^'"]+)['"]/g;
  let m;
  while ((m = itemRegex.exec(assetsMatch[1])) !== null) {
    const asset = m[1];
    if (asset === "./") continue;
    const cleanAsset = asset.replace(/^\.\//, "");
    const fullAssetPath = path.join(ROOT_DIR, cleanAsset);
    if (!fs.existsSync(fullAssetPath)) {
      errors.push(`[SW ASSET EM FALTA] '${asset}' declarado em sw.js não existe (${cleanAsset})`);
    }
  }
}

console.log("=== CRIVO Verify Build ===");
walk(ROOT_DIR);

for (const filePath of jsFiles) {
  const content = fs.readFileSync(filePath, "utf8");
  checkSyntax(filePath);
  checkRelativeImports(filePath, content);
  checkDuplicateFunctions(filePath, content);
}

checkJsonFiles();
checkServiceWorkerAssets();

console.log(`Ficheiros JS/MJS verificados: ${jsFiles.length}`);
console.log(`Ficheiros JSON/Manifest verificados: ${jsonFiles.length}`);

if (errors.length > 0) {
  console.error(`\nFALHA NA VERIFICAÇÃO (${errors.length} erro(s)):`);
  for (const err of errors) {
    console.error(" - " + err);
  }
  process.exit(1);
}

console.log("SUCESSO: Sintaxe, imports relativos, funções, JSON e assets PWA validados sem erros.");
