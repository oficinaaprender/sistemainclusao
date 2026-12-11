#!/usr/bin/env node
/**
 * SGPI–PAPI — Servidor local (modo navegador)
 *
 * Executa o mesmo frontend do aplicativo Tauri em um navegador local, sem
 * nenhuma dependência npm. Usa somente módulos nativos do Node.js:
 *   - node:sqlite  (banco SQLite local, mesmo schema do aplicativo desktop)
 *   - node:http    (servidor restrito a 127.0.0.1)
 *
 * Requisito: Node.js 22.13 ou superior (ou 24 LTS).
 *
 * Segurança (alpha / dados fictícios):
 *   - escuta somente em 127.0.0.1;
 *   - token aleatório por sessão exigido em todas as rotas /api;
 *   - rejeita Host diferente de localhost/127.0.0.1 (proteção contra DNS rebinding);
 *   - rejeita Origin de terceiros;
 *   - arquivos servidos somente de dentro da pasta de dados.
 */
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const VERSION = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8")).version;

let DatabaseSync;
try {
  ({ DatabaseSync } = await import("node:sqlite"));
} catch {
  console.error(
    "\nERRO: esta versão do Node.js não possui o módulo node:sqlite.\n" +
    `Versão detectada: ${process.version}. Instale o Node.js 22.13+ ou 24 LTS (https://nodejs.org).\n`
  );
  process.exit(1);
}

// ---------------------------------------------------------------------------
// Configuração
// ---------------------------------------------------------------------------
const args = new Map(
  process.argv.slice(2).map(arg => {
    const [k, ...v] = arg.replace(/^--/, "").split("=");
    return [k, v.join("=") || "true"];
  })
);

const PORT = Number(args.get("port") ?? process.env.SGPI_PORT ?? 4173);
const DATA_DIR = path.resolve(args.get("data") ?? process.env.SGPI_DATA_DIR ?? path.join(ROOT, "dados"));
const DIST_DIR = path.resolve(args.get("dist") ?? path.join(ROOT, "dist-local"));
const TOKEN = process.env.SGPI_TOKEN || crypto.randomBytes(24).toString("hex");
const OPEN_BROWSER = args.get("no-open") !== "true" && process.env.SGPI_NO_OPEN !== "1";
const MAX_BODY = 40 * 1024 * 1024;

fs.mkdirSync(path.join(DATA_DIR, "arquivos"), { recursive: true });
fs.mkdirSync(path.join(DATA_DIR, "exportacoes"), { recursive: true });
fs.mkdirSync(path.join(DATA_DIR, "backups"), { recursive: true });

const DB_PATH = path.join(DATA_DIR, "gestao-inclusao.db");
const db = new DatabaseSync(DB_PATH);
db.exec("PRAGMA foreign_keys = ON");
db.exec("PRAGMA journal_mode = WAL");

// ---------------------------------------------------------------------------
// Utilidades
// ---------------------------------------------------------------------------
function json(res, status, body) {
  const data = Buffer.from(JSON.stringify(body));
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": data.length,
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff"
  });
  res.end(data);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", chunk => {
      size += chunk.length;
      if (size > MAX_BODY) {
        reject(new Error("Requisição excede o limite de 40 MB."));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      try {
        const raw = Buffer.concat(chunks).toString("utf8");
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        reject(new Error("JSON inválido."));
      }
    });
    req.on("error", reject);
  });
}

function safeComponent(value) {
  return String(value ?? "").replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 80) || "_";
}

function safeFileName(value) {
  const base = path.basename(String(value ?? "arquivo"));
  return base.replace(/[^A-Za-z0-9._ -]/g, "_").replace(/\s+/g, "_").slice(0, 120) || "arquivo";
}

/** Resolve um caminho relativo garantindo que permaneça dentro de DATA_DIR. */
function resolveDataPath(relative) {
  const target = path.resolve(DATA_DIR, String(relative ?? ""));
  if (target !== DATA_DIR && !target.startsWith(DATA_DIR + path.sep)) {
    throw new Error("Caminho fora da pasta de dados.");
  }
  return target;
}

/** Converte placeholders $1, $2 ... (formato do plugin Tauri/sqlx) para ?1, ?2 ... */
function toSqliteParams(sql) {
  return sql.replace(/\$(\d+)/g, "?$1");
}

function normalizeParams(params) {
  return (params ?? []).map(value => {
    if (value === undefined) return null;
    if (typeof value === "boolean") return value ? 1 : 0;
    if (value !== null && typeof value === "object") return JSON.stringify(value);
    return value;
  });
}

const statementCache = new Map();
function prepare(sql) {
  const converted = toSqliteParams(sql);
  let statement = statementCache.get(converted);
  if (!statement) {
    statement = db.prepare(converted);
    if (statementCache.size > 500) statementCache.clear();
    statementCache.set(converted, statement);
  }
  return statement;
}

function mimeFor(file) {
  const ext = path.extname(file).toLowerCase();
  return ({
    ".html": "text/html; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".mjs": "text/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".json": "application/json",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".webp": "image/webp",
    ".svg": "image/svg+xml",
    ".pdf": "application/pdf",
    ".txt": "text/plain; charset=utf-8",
    ".md": "text/markdown; charset=utf-8",
    ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    ".ico": "image/x-icon"
  })[ext] ?? "application/octet-stream";
}

// ---------------------------------------------------------------------------
// IA (OpenAI) — opcional. Sem chave, o frontend usa o motor local determinístico.
// As instruções reproduzem as regras do backend Rust (src-tauri/src/lib.rs).
// ---------------------------------------------------------------------------
// A chave pode vir da variável de ambiente OU da tela Configurações (salva em dados/config-ia.json,
// somente neste computador). A tela tem prioridade quando preenchida.
const AI_CONFIG_PATH = path.join(DATA_DIR, "config-ia.json");
let OPENAI_KEY = process.env.OPENAI_API_KEY || "";
let OPENAI_MODEL = process.env.OPENAI_MODEL || "gpt-5.6";
try {
  const saved = JSON.parse(fs.readFileSync(AI_CONFIG_PATH, "utf8"));
  if (saved.apiKey) OPENAI_KEY = saved.apiKey;
  if (saved.model) OPENAI_MODEL = saved.model;
} catch { /* sem configuração salva */ }

function keyHint() {
  return OPENAI_KEY ? `${OPENAI_KEY.slice(0, 3)}…${OPENAI_KEY.slice(-4)}` : null;
}

/** Em modo de teste, um servidor simulado pode substituir a OpenAI (para verificar o que é enviado). */
function openaiEndpoint() {
  return process.env.SGPI_TEST_MODE === "1" && process.env.SGPI_OPENAI_URL ? process.env.SGPI_OPENAI_URL : "https://api.openai.com/v1/responses";
}

async function openaiStructured({ instructions, content, name, schema }) {
  if (!OPENAI_KEY) throw new Error("Chave da OpenAI não configurada (menu Configurações).");
  const response = await fetch(openaiEndpoint(), {
    method: "POST",
    headers: { Authorization: `Bearer ${OPENAI_KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      model: OPENAI_MODEL,
      store: false,
      instructions,
      input: [{ role: "user", content }],
      text: { format: { type: "json_schema", name, strict: true, schema } }
    })
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(`API OpenAI: ${body?.error?.message ?? response.status}`);
  for (const output of body.output ?? []) {
    if (output.type !== "message") continue;
    for (const item of output.content ?? []) {
      if (item.type === "output_text") return JSON.parse(item.text);
    }
  }
  throw new Error("A API não retornou a saída estruturada esperada.");
}

const NATURES = ["OBSERVED_FACT", "REPORTED_INFORMATION", "DOCUMENTARY_DATA", "HYPOTHESIS", "INFERENCE", "RECOMMENDATION"];
const CONF = ["HIGH", "MODERATE", "LOW"];

const commands = {
  async health() {
    const row = prepare("SELECT 1 AS value").get();
    return { ok: row.value === 1, version: VERSION, dataDir: DATA_DIR };
  },

  async ai_status() {
    return { openaiConfigured: Boolean(OPENAI_KEY), model: OPENAI_KEY ? OPENAI_MODEL : null, keyHint: keyHint() };
  },

  async ai_config_set({ apiKey, model }) {
    const key = String(apiKey ?? "").trim();
    const chosenModel = String(model ?? "").trim() || "gpt-5.6";
    if (key && !/^sk-[A-Za-z0-9_\-]{10,}$/.test(key)) {
      throw new Error("A chave informada não parece uma chave de API da OpenAI (ela começa com \"sk-\").");
    }
    OPENAI_KEY = key;
    OPENAI_MODEL = chosenModel;
    if (key) fs.writeFileSync(AI_CONFIG_PATH, JSON.stringify({ apiKey: key, model: chosenModel }), { mode: 0o600 });
    else if (fs.existsSync(AI_CONFIG_PATH)) fs.unlinkSync(AI_CONFIG_PATH);
    return { openaiConfigured: Boolean(OPENAI_KEY), model: OPENAI_KEY ? OPENAI_MODEL : null, keyHint: keyHint() };
  },

  async ai_test() {
    if (!OPENAI_KEY) throw new Error("Nenhuma chave configurada.");
    const response = await fetch(openaiEndpoint(), {
      method: "POST",
      headers: { Authorization: `Bearer ${OPENAI_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify({ model: OPENAI_MODEL, store: false, input: "Responda somente: OK" })
    }).catch(error => {
      throw new Error(`Sem conexão com a OpenAI (${error.message}). Verifique a internet.`);
    });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) {
      const message = body?.error?.message ?? `HTTP ${response.status}`;
      if (response.status === 401) throw new Error("Chave recusada pela OpenAI (inválida ou revogada).");
      if (response.status === 429) throw new Error(`Conta sem créditos ou limite atingido: ${message}`);
      if (response.status === 404 || /model/i.test(message)) throw new Error(`Modelo "${OPENAI_MODEL}" indisponível para esta conta: ${message}`);
      throw new Error(`A OpenAI recusou o teste: ${message}`);
    }
    return { ok: true, model: OPENAI_MODEL };
  },

  async backup_database() {
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const target = path.join(DATA_DIR, "backups", `gestao-inclusao-${stamp}.db`);
    db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    fs.copyFileSync(DB_PATH, target);
    return { path: path.relative(DATA_DIR, target) };
  },

  async extract_document_with_openai({ filePath, documentType, documentTitle }) {
    const absolute = resolveDataPath(filePath);
    const bytes = fs.readFileSync(absolute);
    const schema = {
      type: "object", additionalProperties: false, required: ["items"],
      properties: { items: { type: "array", items: {
        type: "object", additionalProperties: false,
        required: ["category", "content", "pageNumber", "supportExcerpt", "informationNature", "confidence"],
        properties: {
          category: { type: "string" }, content: { type: "string" },
          pageNumber: { type: ["integer", "null"] }, supportExcerpt: { type: ["string", "null"] },
          informationNature: { type: "string", enum: NATURES }, confidence: { type: "string", enum: CONF }
        }
      } } }
    };
    const instructions =
      `Você é o extrator documental do Sistema de Gestão da Inclusão.\n\nTAREFA\nExtraia informações explicitamente presentes no documento "${documentTitle}" classificado como "${documentType}".\n\n` +
      "REGRAS OBRIGATÓRIAS\n1. Nesta etapa faça EXTRAÇÃO, não análise pedagógica.\n2. Não invente informações ausentes.\n" +
      "3. Não conclua diagnóstico, elegibilidade, necessidade de profissional de apoio ou redução curricular.\n" +
      "4. Preserve divergências.\n5. Classifique a natureza de cada informação.\n6. supportExcerpt: trecho curto para conferência.\n" +
      "7. Use RECOMMENDATION somente quando a recomendação estiver registrada no documento.\n" +
      "8. Relato de terceiros = REPORTED_INFORMATION; dado formal = DOCUMENTARY_DATA; hipótese permanece hipótese.\nRetorne somente a estrutura solicitada.";
    const result = await openaiStructured({
      instructions, name: "document_extraction", schema,
      content: [
        { type: "input_file", filename: path.basename(absolute), file_data: `data:${mimeFor(absolute)};base64,${bytes.toString("base64")}` },
        { type: "input_text", text: "Extraia os itens documentais conforme as regras, sem realizar análise conclusiva." }
      ]
    });
    return result.items;
  },

  async analyze_evidences_with_openai({ studentLabel, evidences }) {
    const schema = {
      type: "object", additionalProperties: false, required: ["analyses", "contradictions"],
      properties: {
        analyses: { type: "array", items: {
          type: "object", additionalProperties: false,
          required: ["kind", "description", "educationalImplication", "priority", "confidence", "evidenceIds"],
          properties: {
            kind: { type: "string", enum: ["STRENGTH", "BARRIER", "EDUCATIONAL_NEED"] },
            description: { type: "string" }, educationalImplication: { type: ["string", "null"] },
            priority: { type: ["string", "null"] }, confidence: { type: "string", enum: CONF },
            evidenceIds: { type: "array", items: { type: "string" } }
          }
        } },
        contradictions: { type: "array", items: {
          type: "object", additionalProperties: false, required: ["description", "evidenceIds"],
          properties: { description: { type: "string" }, evidenceIds: { type: "array", items: { type: "string" } } }
        } }
      }
    };
    const instructions =
      `Você atua no motor de análise pedagógica do Sistema de Gestão da Inclusão.\nESTUDANTE\n${studentLabel}\n` +
      "Cruze SOMENTE as evidências validadas e proponha potencialidades, barreiras, necessidades e contradições.\n" +
      "Regras: não invente fatos; toda proposta aponta evidenceIds; não faça diagnóstico; não determine elegibilidade, " +
      "profissional de apoio ou redução curricular; preserve contradições; necessidade decorre de evidência/barreira e não de rótulo; " +
      "confidence HIGH somente com sustentação clara e convergente; priority null se não justificada; não repita ideias.";
    return openaiStructured({
      instructions, name: "multi_evidence_analysis", schema,
      content: [{ type: "input_text", text: JSON.stringify(evidences) }]
    });
  },

  async propose_objective_with_openai({ studentLabel, planning }) {
    const schema = {
      type: "object", additionalProperties: false,
      required: ["title", "description", "expectedBehavior", "conditionText", "supportRequired", "successCriterion", "priority", "strategySuggestions", "indicatorSuggestions"],
      properties: {
        title: { type: "string" }, description: { type: "string" }, expectedBehavior: { type: "string" },
        conditionText: { type: "string" }, supportRequired: { type: "string" }, successCriterion: { type: "string" },
        priority: { type: ["string", "null"] },
        strategySuggestions: { type: "array", items: { type: "string" } },
        indicatorSuggestions: { type: "array", items: { type: "string" } }
      }
    };
    const instructions =
      `Você atua no planejamento educacional individualizado.\nESTUDANTE\n${studentLabel}\n` +
      "Proponha UM objetivo a partir da linha de base e das barreiras/necessidades validadas. Comportamento observável, condição, " +
      "apoio, critério de êxito; não use diagnóstico como justificativa; não determine redução curricular nem profissional de apoio.";
    return openaiStructured({
      instructions, name: "objective_proposal", schema,
      content: [{ type: "input_text", text: JSON.stringify(planning) }]
    });
  },

  async propose_content_plan_with_openai({ studentLabel, payload }) {
    const schema = {
      type: "object", additionalProperties: false, required: ["items"],
      properties: {
        items: {
          type: "array",
          items: {
            type: "object", additionalProperties: false,
            required: ["content", "bnccCode", "decision", "studentExpectation", "rationale"],
            properties: {
              content: { type: "string" },
              bnccCode: { type: "string" },
              decision: { type: "string", enum: ["PRIORITIZE", "SIMPLIFY", "LATER"] },
              studentExpectation: { type: "string" },
              rationale: { type: "string" }
            }
          }
        }
      }
    };
    const instructions =
      `Você apoia uma equipe de educação inclusiva na FLEXIBILIZAÇÃO CURRICULAR de um componente, já decidida pela equipe.\nESTUDANTE\n${studentLabel}\n` +
      "Tarefa: a partir do conteúdo da turma no período (classContent), liste os conteúdos (um por item, na ordem do plano da turma) e, para cada um, proponha: " +
      "decision = PRIORITIZE (essencial para as necessidades e para a continuidade da aprendizagem), SIMPLIFY (manter o vínculo com o tema da turma, com expectativa ajustada) " +
      "ou LATER (abordar depois, somente quando depender de pré-requisitos ainda não consolidados); studentExpectation = o que se espera que o estudante faça, de forma observável, " +
      "partindo da linha de base registrada; rationale = justificativa pedagógica curta. bnccCode: código(s) BNCC informados no texto ou escolhidos EXCLUSIVAMENTE da lista bnccCandidates " +
      "(habilidades oficiais do componente no ano do estudante e anteriores; use anos anteriores para pré-requisitos); se nenhuma corresponder, string vazia. Nunca invente códigos. Regras: o estudante continua no tema e no componente da turma; não elimine o componente; não use diagnóstico, CID ou laudo " +
      "como justificativa; não invente dados sobre o estudante; a decisão final é da equipe.";
    return openaiStructured({
      instructions, name: "content_plan", schema,
      content: [{ type: "input_text", text: JSON.stringify(payload) }]
    });
  },

  async adapt_test_with_openai({ studentLabel, payload }) {
    const schema = {
      type: "object", additionalProperties: false, required: ["items"],
      properties: {
        items: {
          type: "array",
          items: {
            type: "object", additionalProperties: false, required: ["n", "adaptedStatement", "adaptedOptions"],
            properties: { n: { type: "integer" }, adaptedStatement: { type: "string" }, adaptedOptions: { type: "array", items: { type: "string" } } }
          }
        }
      }
    };
    const instructions =
      `Você adapta itens de provas e trabalhos escolares para um estudante com necessidades educacionais específicas.\nESTUDANTE\n${studentLabel}\n` +
      "Para cada item, reescreva o enunciado (adaptedStatement) e as alternativas (adaptedOptions) aplicando SOMENTE os apoios de allowedSupports. " +
      "Regras obrigatórias: a habilidade avaliada (skill/bnccSkill) e o conteúdo cobrado não podem mudar; não dê a resposta nem pistas da resposta correta; " +
      "mantenha EXATAMENTE a mesma quantidade de alternativas de engineOptions e a mesma alternativa correta na mesma posição (apenas linguagem mais clara); " +
      "não aplique apoios de blockedSupports (eles mudariam a habilidade avaliada); frases curtas, um comando por frase, verbo de comando em MAIÚSCULAS no início; " +
      "use engineVersion como base segura; não use diagnóstico, CID ou rótulos clínicos; não invente dados. Itens sem alternativas: adaptedOptions vazio.";
    return openaiStructured({
      instructions, name: "adapted_test", schema,
      content: [{ type: "input_text", text: JSON.stringify(payload) }]
    });
  },

  async generate_material_with_openai({ studentLabel, mode, payload }) {
    const schema = {
      type: "object", additionalProperties: false,
      required: ["studentMaterial", "teacherGuide", "concreteMaterials", "glossary", "appliedSupportCodes"],
      properties: {
        studentMaterial: { type: "string" },
        teacherGuide: { type: "string" },
        concreteMaterials: {
          type: "array",
          items: {
            type: "object", additionalProperties: false, required: ["item", "use", "basis"],
            properties: { item: { type: "string" }, use: { type: "string" }, basis: { type: "string" } }
          }
        },
        glossary: {
          type: "array",
          items: {
            type: "object", additionalProperties: false, required: ["term", "definition"],
            properties: { term: { type: "string" }, definition: { type: "string" } }
          }
        },
        appliedSupportCodes: { type: "array", items: { type: "string" } }
      }
    };
    const common =
      "Regras obrigatórias: use SOMENTE os apoios validados recebidos (cite seus códigos A-__ em appliedSupportCodes e no guia do professor); " +
      "não use diagnóstico, CID, laudo ou rótulos clínicos; não invente fatos sobre o estudante; linguagem clara, frases curtas, adequada ao ano escolar; " +
      "um comando por frase, com o verbo de comando no início; indique imagens necessárias como [IMAGEM: descrição]; " +
      "use os interesses validados para contextualizar exemplos quando couber. teacherGuide: texto em tópicos com ANTES, DURANTE (mediação passo a passo e apoios A-__), " +
      "EVITAR e REGISTRO (o que observar e o nível de apoio). concreteMaterials: recursos pedagógicos concretos e acessíveis na escola (ex.: material dourado, fichas, " +
      "reta numérica, alfabeto móvel, cartões com imagem), cada um com o uso na atividade e a base (código do apoio ou da barreira). glossary: termos do material com definição simples. " +
      "Tudo será revisado e validado por um profissional antes do uso.";
    const specific = mode === "FLEXIBILIZED"
      ? "MODO: FLEXIBILIZAÇÃO CURRICULAR decidida pela equipe. Produza o material do estudante trabalhando APENAS os conteúdos de contentPlan, na ordem, cada um como uma PARTE com: " +
        "título, 'O que vou aprender' (a partir de studentExpectation), explicação curta com exemplo concreto, e 2 a 4 atividades graduadas (do concreto ao registro), " +
        "com formas de resposta acessíveis. Mantenha o tema da turma (originalContent) como contexto."
      : "MODO: ADAPTAÇÃO DE ATIVIDADE (o estudante acompanha o conteúdo da turma). Reescreva a MESMA atividade (originalContent): mesmo conteúdo, mesmas questões e mesmo objetivo " +
        "(classObjective); não reduza nem substitua o conteúdo; adapte apenas o acesso (segmentação, enunciados curtos, destaque do comando, apoio visual, espaço e forma de resposta, " +
        "exemplo resolvido análogo quando houver apoio validado para isso). Quando a escrita for o objeto da atividade, não substitua a escrita: ofereça apoio a ela.";
    const instructions = `Você produz materiais pedagógicos acessíveis para educação inclusiva.\nESTUDANTE\n${studentLabel}\n${specific}\n${common}`;
    return openaiStructured({
      instructions, name: "accessible_material", schema,
      content: [{ type: "input_text", text: JSON.stringify(payload) }]
    });
  }
};

// ---------------------------------------------------------------------------
// Autenticação e perfis de acesso
// ---------------------------------------------------------------------------
// Perfis: ADMIN (consultoria: todas as escolas), MANAGER (gestão da escola: diretores e coordenadores,
// acesso a todo o sistema da sua escola), TEACHER (professores: planejamento, módulos e acompanhamento).
const ROLES = ["ADMIN", "MANAGER", "TEACHER"];
const TEST_MODE = process.env.SGPI_TEST_MODE === "1";
const SESSION_IDLE_MS = 8 * 60 * 60 * 1000;
const sessions = new Map(); // sid -> { userId, expires }

db.exec(`CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  login TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL,
  school_id TEXT,
  active INTEGER NOT NULL DEFAULT 1,
  must_change_password INTEGER NOT NULL DEFAULT 0,
  failed_attempts INTEGER NOT NULL DEFAULT 0,
  locked_until TEXT,
  last_login_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
)`);

function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(password, salt, 64, { N: 16384, r: 8, p: 1 });
  return `scrypt$16384$${salt.toString("base64")}$${hash.toString("base64")}`;
}

function verifyPassword(password, stored) {
  const [scheme, n, salt, hash] = String(stored).split("$");
  if (scheme !== "scrypt") return false;
  const expected = Buffer.from(hash, "base64");
  const actual = crypto.scryptSync(password, Buffer.from(salt, "base64"), expected.length, { N: Number(n), r: 8, p: 1 });
  return crypto.timingSafeEqual(expected, actual);
}

function passwordProblem(password) {
  const p = String(password ?? "");
  if (p.length < 8) return "A senha precisa ter pelo menos 8 caracteres.";
  if (!/[A-Za-zÀ-ÿ]/.test(p) || !/\d/.test(p)) return "A senha precisa ter letras e números.";
  return null;
}

function publicUser(u) {
  if (!u) return null;
  return {
    id: u.id, name: u.name, login: u.login, role: u.role, schoolId: u.school_id ?? null,
    active: u.active === 1, mustChangePassword: u.must_change_password === 1, lastLoginAt: u.last_login_at ?? null
  };
}

function userById(id) {
  return db.prepare("SELECT * FROM users WHERE id = ?").get(id);
}

function cookieValue(req, name) {
  const header = String(req.headers.cookie ?? "");
  for (const part of header.split(/;\s*/)) {
    const [k, ...v] = part.split("=");
    if (k === name) return decodeURIComponent(v.join("="));
  }
  return "";
}

function sessionUser(req) {
  const sid = cookieValue(req, "sgpi_session");
  const session = sid ? sessions.get(sid) : null;
  if (!session || session.expires < Date.now()) {
    if (sid) sessions.delete(sid);
    return null;
  }
  const user = userById(session.userId);
  if (!user || user.active !== 1) {
    sessions.delete(sid);
    return null;
  }
  session.expires = Date.now() + SESSION_IDLE_MS;
  return user;
}

function startSession(res, user) {
  const sid = crypto.randomBytes(32).toString("hex");
  sessions.set(sid, { userId: user.id, expires: Date.now() + SESSION_IDLE_MS });
  res.setHeader("Set-Cookie", `sgpi_session=${sid}; HttpOnly; SameSite=Strict; Path=/`);
}

function endSession(req, res) {
  const sid = cookieValue(req, "sgpi_session");
  if (sid) sessions.delete(sid);
  res.setHeader("Set-Cookie", "sgpi_session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0");
}

function countUsers() {
  return Number(db.prepare("SELECT COUNT(*) AS n FROM users").get().n);
}

function createUserRow({ name, login, password, role, schoolId, mustChange }) {
  const cleanLogin = String(login ?? "").trim().toLowerCase();
  if (!String(name ?? "").trim()) throw new Error("Informe o nome.");
  if (!/^[a-z0-9._@-]{3,60}$/.test(cleanLogin)) throw new Error("Login inválido: use de 3 a 60 caracteres (letras, números, ponto, hífen, @).");
  if (!ROLES.includes(role)) throw new Error("Perfil inválido.");
  if (role !== "ADMIN" && !schoolId) throw new Error("Usuários de escola precisam estar vinculados a uma escola.");
  const problem = passwordProblem(password);
  if (problem) throw new Error(problem);
  if (db.prepare("SELECT 1 FROM users WHERE login = ?").get(cleanLogin)) throw new Error("Já existe um usuário com esse login.");
  const now = new Date().toISOString();
  const id = `usr_${crypto.randomBytes(8).toString("hex")}`;
  db.prepare(
    `INSERT INTO users (id, name, login, password_hash, role, school_id, active, must_change_password, created_at, updated_at)
     VALUES (?,?,?,?,?,?,1,?,?,?)`
  ).run(id, String(name).trim(), cleanLogin, hashPassword(String(password)), role, role === "ADMIN" ? null : schoolId, mustChange ? 1 : 0, now, now);
  return userById(id);
}

/** Quem pode administrar quem: ADMIN gerencia todos; MANAGER gerencia usuários da própria escola (exceto ADMIN). */
function canManage(actor, target) {
  if (actor.role === "ADMIN") return true;
  if (actor.role !== "MANAGER") return false;
  return target.role !== "ADMIN" && target.school_id === actor.school_id;
}

function audit(actor, action, details) {
  try {
    db.prepare(
      `INSERT INTO audit_log (id, school_id, student_id, action, entity_type, entity_id, timestamp, details, actor)
       VALUES (?,?,?,?,?,?,?,?,?)`
    ).run(`audit_${crypto.randomBytes(8).toString("hex")}`, actor?.school_id ?? null, null, action, "users", null, new Date().toISOString(), JSON.stringify(details ?? {}), actor ? `${actor.name} (${actor.login})` : "sistema");
  } catch {
    // tabela de auditoria ainda não criada (primeira execução): segue sem registrar
  }
}

const failedByLogin = new Map();

async function handleAuth(req, res, url, body) {
  const route = url.pathname.replace("/api/auth/", "");
  const current = sessionUser(req);

  if (route === "branding") {
    // Identidade da consultoria para a tela de entrada (informação pública: nome, formação e logo).
    try {
      const c = db.prepare("SELECT name, logo_path, professional_title FROM consultancies ORDER BY created_at LIMIT 1").get();
      let logo = null;
      if (c?.logo_path) {
        const target = resolveDataPath(c.logo_path);
        if (fs.existsSync(target)) logo = `data:${mimeFor(target)};base64,${fs.readFileSync(target).toString("base64")}`;
      }
      return json(res, 200, { name: c?.name ?? null, title: c?.professional_title ?? null, logo });
    } catch {
      return json(res, 200, { name: null, title: null, logo: null });
    }
  }

  if (route === "status") {
    return json(res, 200, { needsSetup: countUsers() === 0, user: publicUser(current), testMode: TEST_MODE });
  }

  if (route === "setup") {
    if (countUsers() > 0) return json(res, 403, { error: "O administrador já foi criado. Use o login." });
    const user = createUserRow({ name: body.name, login: body.login, password: body.password, role: "ADMIN", schoolId: null, mustChange: false });
    startSession(res, user);
    audit(user, "ADMIN_CREATED", { login: user.login });
    return json(res, 200, { user: publicUser(user) });
  }

  if (route === "login") {
    const login = String(body.login ?? "").trim().toLowerCase();
    const user = db.prepare("SELECT * FROM users WHERE login = ?").get(login);
    const now = Date.now();
    if (user?.locked_until && Date.parse(user.locked_until) > now) {
      return json(res, 429, { error: "Muitas tentativas. Aguarde alguns minutos e tente de novo." });
    }
    if (!user || user.active !== 1 || !verifyPassword(String(body.password ?? ""), user.password_hash)) {
      if (user) {
        const attempts = user.failed_attempts + 1;
        db.prepare("UPDATE users SET failed_attempts = ?, locked_until = ? WHERE id = ?").run(
          attempts >= 5 ? 0 : attempts,
          attempts >= 5 ? new Date(now + 5 * 60 * 1000).toISOString() : null,
          user.id
        );
        audit(user, "LOGIN_FAILED", { attempts });
      }
      failedByLogin.set(login, (failedByLogin.get(login) ?? 0) + 1);
      await new Promise(r => setTimeout(r, 400));
      return json(res, 401, { error: "Login ou senha incorretos." });
    }
    db.prepare("UPDATE users SET failed_attempts = 0, locked_until = NULL, last_login_at = ? WHERE id = ?").run(new Date().toISOString(), user.id);
    startSession(res, user);
    audit(user, "LOGIN", {});
    return json(res, 200, { user: publicUser(userById(user.id)) });
  }

  if (route === "logout") {
    if (current) audit(current, "LOGOUT", {});
    endSession(req, res);
    return json(res, 200, { ok: true });
  }

  if (!current) return json(res, 401, { error: "Sessão encerrada. Entre novamente.", needsLogin: true });

  if (route === "change-password") {
    if (!verifyPassword(String(body.currentPassword ?? ""), current.password_hash)) return json(res, 400, { error: "A senha atual está incorreta." });
    const problem = passwordProblem(body.newPassword);
    if (problem) return json(res, 400, { error: problem });
    db.prepare("UPDATE users SET password_hash = ?, must_change_password = 0, updated_at = ? WHERE id = ?").run(hashPassword(String(body.newPassword)), new Date().toISOString(), current.id);
    audit(current, "PASSWORD_CHANGED", {});
    return json(res, 200, { user: publicUser(userById(current.id)) });
  }

  if (route === "users") {
    if (current.role === "TEACHER") return json(res, 403, { error: "Sem permissão." });
    const rows = current.role === "ADMIN"
      ? db.prepare("SELECT * FROM users ORDER BY role, name").all()
      : db.prepare("SELECT * FROM users WHERE school_id = ? AND role <> 'ADMIN' ORDER BY role, name").all(current.school_id);
    return json(res, 200, { users: rows.map(publicUser) });
  }

  if (route === "users/create") {
    if (current.role === "TEACHER") return json(res, 403, { error: "Sem permissão." });
    const role = String(body.role ?? "");
    const schoolId = current.role === "ADMIN" ? body.schoolId : current.school_id;
    if (current.role === "MANAGER" && role === "ADMIN") return json(res, 403, { error: "A gestão da escola não pode criar administradores." });
    const user = createUserRow({ name: body.name, login: body.login, password: body.password, role, schoolId, mustChange: true });
    audit(current, "USER_CREATED", { login: user.login, role: user.role, schoolId: user.school_id });
    return json(res, 200, { user: publicUser(user) });
  }

  if (route === "users/update") {
    const target = userById(String(body.id ?? ""));
    if (!target || !canManage(current, target)) return json(res, 403, { error: "Sem permissão para alterar este usuário." });
    if (target.id === current.id && body.active === false) return json(res, 400, { error: "Você não pode desativar o próprio acesso." });
    const role = body.role ?? target.role;
    if (!ROLES.includes(role) || (current.role === "MANAGER" && role === "ADMIN")) return json(res, 403, { error: "Perfil não permitido." });
    if (target.role === "ADMIN" && (role !== "ADMIN" || body.active === false)) {
      const admins = Number(db.prepare("SELECT COUNT(*) AS n FROM users WHERE role = 'ADMIN' AND active = 1").get().n);
      if (admins <= 1) return json(res, 400, { error: "É preciso manter pelo menos um administrador ativo." });
    }
    const schoolId = role === "ADMIN" ? null : current.role === "ADMIN" ? (body.schoolId ?? target.school_id) : current.school_id;
    if (role !== "ADMIN" && !schoolId) return json(res, 400, { error: "Usuários de escola precisam estar vinculados a uma escola." });
    db.prepare("UPDATE users SET name = ?, role = ?, school_id = ?, active = ?, updated_at = ? WHERE id = ?").run(
      String(body.name ?? target.name).trim() || target.name, role, schoolId, body.active === false ? 0 : 1, new Date().toISOString(), target.id
    );
    if (body.active === false) for (const [sid, s] of sessions) if (s.userId === target.id) sessions.delete(sid);
    audit(current, "USER_UPDATED", { login: target.login, role, active: body.active !== false });
    return json(res, 200, { user: publicUser(userById(target.id)) });
  }

  if (route === "users/reset-password") {
    const target = userById(String(body.id ?? ""));
    if (!target || !canManage(current, target)) return json(res, 403, { error: "Sem permissão para alterar este usuário." });
    const problem = passwordProblem(body.password);
    if (problem) return json(res, 400, { error: problem });
    db.prepare("UPDATE users SET password_hash = ?, must_change_password = 1, failed_attempts = 0, locked_until = NULL, updated_at = ? WHERE id = ?").run(hashPassword(String(body.password)), new Date().toISOString(), target.id);
    for (const [sid, s] of sessions) if (s.userId === target.id) sessions.delete(sid);
    audit(current, "USER_PASSWORD_RESET", { login: target.login });
    return json(res, 200, { ok: true });
  }

  return json(res, 404, { error: "Rota não encontrada." });
}

// Recuperação de acesso pelo próprio computador: node server/servidor.mjs --reset-password=LOGIN
if (args.get("reset-password")) {
  const login = String(args.get("reset-password")).trim().toLowerCase();
  const user = db.prepare("SELECT * FROM users WHERE login = ?").get(login);
  if (!user) {
    console.error(`Usuário "${login}" não encontrado.`);
    process.exit(1);
  }
  const temp = `Sgpi${crypto.randomInt(100000, 999999)}`;
  db.prepare("UPDATE users SET password_hash = ?, must_change_password = 1, failed_attempts = 0, locked_until = NULL, active = 1 WHERE id = ?").run(hashPassword(temp), user.id);
  console.log(`Senha temporária de ${user.name} (${login}): ${temp}`);
  console.log("Ela deverá ser trocada no próximo acesso.");
  process.exit(0);
}

// ---------------------------------------------------------------------------
// Roteamento
// ---------------------------------------------------------------------------
function hostAllowed(req) {
  const host = String(req.headers.host ?? "");
  return host === `127.0.0.1:${PORT}` || host === `localhost:${PORT}`;
}

function originAllowed(req) {
  const origin = req.headers.origin;
  if (!origin) return true;
  return origin === `http://127.0.0.1:${PORT}` || origin === `http://localhost:${PORT}`;
}

function tokenOk(req, url) {
  const provided = req.headers["x-sgpi-token"] ?? url.searchParams.get("token") ?? "";
  const a = Buffer.from(String(provided));
  const b = Buffer.from(TOKEN);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function serveStatic(res, urlPath) {
  const relative = urlPath === "/" ? "index.html" : decodeURIComponent(urlPath.replace(/^\/+/, ""));
  const target = path.resolve(DIST_DIR, relative);
  if (!target.startsWith(DIST_DIR + path.sep) || !fs.existsSync(target) || fs.statSync(target).isDirectory()) {
    return false;
  }
  let data = fs.readFileSync(target);
  if (path.basename(target) === "index.html") {
    data = Buffer.from(
      data.toString("utf8").replace(
        "<!--SGPI_RUNTIME-->",
        `<script>window.__SGPI_TOKEN__=${JSON.stringify(TOKEN)};window.__SGPI_LOCAL__=true;</script>`
      )
    );
  }
  res.writeHead(200, {
    "Content-Type": mimeFor(target),
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy":
      "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' blob: data:; connect-src 'self'; object-src 'none'; frame-ancestors 'none'"
  });
  res.end(data);
  return true;
}

async function handleApi(req, res, url) {
  if (!originAllowed(req)) return json(res, 403, { error: "Origem não permitida." });
  if (!tokenOk(req, url)) return json(res, 401, { error: "Token de sessão inválido. Recarregue a página." });

  if (url.pathname.startsWith("/api/auth/")) {
    const authBody = req.method === "POST" ? await readBody(req) : {};
    try {
      return await handleAuth(req, res, url, authBody);
    } catch (error) {
      return json(res, 400, { error: error instanceof Error ? error.message : String(error) });
    }
  }

  // Todas as demais rotas exigem usuário autenticado.
  const user = sessionUser(req);
  if (!user) return json(res, 401, { error: "Sessão encerrada. Entre novamente.", needsLogin: true });

  // Arquivo armazenado (somente leitura, dentro da pasta de dados)
  if (req.method === "GET" && url.pathname === "/api/files/raw") {
    const target = resolveDataPath(url.searchParams.get("path"));
    if (!fs.existsSync(target)) return json(res, 404, { error: "Arquivo não encontrado." });
    const data = fs.readFileSync(target);
    res.writeHead(200, { "Content-Type": mimeFor(target), "Content-Length": data.length, "Cache-Control": "no-store" });
    return res.end(data);
  }

  if (req.method !== "POST") return json(res, 405, { error: "Método não permitido." });
  const body = await readBody(req);

  if (url.pathname === "/api/db") {
    const sql = String(body.sql ?? "");
    // Usuários e senhas só pelas rotas de autenticação.
    if (/\busers\b/i.test(sql)) return json(res, 403, { error: "Acesso direto à tabela de usuários não é permitido." });
    if (/^\s*(DROP|ATTACH|DETACH|VACUUM\s+INTO)/i.test(sql) || (/^\s*PRAGMA\s+\w+\s*=/i.test(sql) && !/^\s*PRAGMA\s+foreign_keys\s*=/i.test(sql))) return json(res, 403, { error: "Operação não permitida." });
    const statement = prepare(sql);
    const params = normalizeParams(body.params);
    if (body.op === "select") {
      return json(res, 200, { rows: statement.all(...params) });
    }
    const info = statement.run(...params);
    // Auditoria: o autor é registrado pelo servidor a partir da sessão (não pelo navegador).
    if (/^\s*INSERT\s+INTO\s+audit_log\b/i.test(sql) && info.lastInsertRowid) {
      try {
        db.prepare("UPDATE audit_log SET actor = ? WHERE rowid = ?").run(`${user.name} (${user.login})`, info.lastInsertRowid);
      } catch {
        // coluna ainda não criada
      }
    }
    return json(res, 200, { rowsAffected: Number(info.changes), lastInsertId: Number(info.lastInsertRowid) });
  }

  if (url.pathname === "/api/files/upload") {
    const kind = safeComponent(body.kind);
    const owner = safeComponent(body.ownerId);
    const dir = path.join(DATA_DIR, "arquivos", kind, owner);
    fs.mkdirSync(dir, { recursive: true });
    // Preserva o original: nunca sobrescreve um arquivo já armazenado.
    const stamp = new Date().toISOString().replace(/[-:.TZ]/g, "").slice(0, 14);
    const fileName = `${stamp}_${safeFileName(body.fileName)}`;
    const target = path.join(dir, fileName);
    fs.writeFileSync(target, Buffer.from(String(body.dataBase64 ?? ""), "base64"), { flag: "wx" });
    return json(res, 200, { storedPath: path.relative(DATA_DIR, target).split(path.sep).join("/") });
  }

  if (url.pathname === "/api/export/save") {
    const fileName = `${new Date().toISOString().replace(/[-:.TZ]/g, "").slice(0, 14)}_${safeFileName(body.fileName)}`;
    const target = path.join(DATA_DIR, "exportacoes", fileName);
    fs.writeFileSync(target, Buffer.from(String(body.dataBase64 ?? ""), "base64"));
    return json(res, 200, { path: path.relative(DATA_DIR, target).split(path.sep).join("/") });
  }

  const match = url.pathname.match(/^\/api\/cmd\/([a-z_]+)$/);
  if (match && commands[match[1]]) {
    // Política de IA: somente Material Acessível pode usar a OpenAI; demais processos são locais.
    const AI_ALLOWED = new Set(["propose_content_plan_with_openai", "generate_material_with_openai", "adapt_test_with_openai"]);
    if (match[1].endsWith("_with_openai") && !AI_ALLOWED.has(match[1])) {
      return json(res, 403, { error: "Este processo não usa IA externa: é feito pelo motor local, no próprio computador." });
    }
    const adminOnly = ["ai_config_set"];
    const managers = ["backup_database"];
    if (adminOnly.includes(match[1]) && user.role !== "ADMIN") return json(res, 403, { error: "Somente o administrador pode alterar esta configuração." });
    if (managers.includes(match[1]) && user.role === "TEACHER") return json(res, 403, { error: "Sem permissão." });
    return json(res, 200, { result: await commands[match[1]](body) });
  }

  return json(res, 404, { error: "Rota não encontrada." });
}

const server = http.createServer(async (req, res) => {
  try {
    if (!hostAllowed(req)) {
      res.writeHead(403);
      return res.end("Host não permitido.");
    }
    const url = new URL(req.url ?? "/", `http://127.0.0.1:${PORT}`);
    if (url.pathname.startsWith("/api/")) return await handleApi(req, res, url);
    if (req.method === "GET" && serveStatic(res, url.pathname)) return;
    if (req.method === "GET" && !fs.existsSync(path.join(DIST_DIR, "index.html"))) {
      res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
      return res.end("Interface não compilada. Execute: node scripts/build-local.mjs");
    }
    res.writeHead(404);
    res.end("Não encontrado.");
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (!res.headersSent) json(res, 500, { error: message });
  }
});

server.listen(PORT, "127.0.0.1", () => {
  const address = `http://127.0.0.1:${PORT}/`;
  console.log("");
  console.log("==========================================================");
  console.log(` SGPI–PAPI · Sistema de Gestão da Inclusão  v${VERSION}`);
  console.log(" Modo local (navegador) — somente dados FICTÍCIOS (alpha)");
  console.log("==========================================================");
  console.log(` Endereço : ${address}`);
  console.log(` Dados    : ${DATA_DIR}`);
  console.log(` IA       : ${OPENAI_KEY ? `OpenAI (${OPENAI_MODEL})` : "motor local determinístico (sem OPENAI_API_KEY)"}`);
  console.log(" Para encerrar: feche esta janela ou pressione Ctrl+C.");
  console.log("");
  if (process.env.SGPI_PRINT_TOKEN === "1") console.log(`TOKEN=${TOKEN}`);
  if (OPEN_BROWSER) openBrowser(address);
});

server.on("error", error => {
  if (error.code === "EADDRINUSE") {
    console.error(`\nA porta ${PORT} já está em uso. O sistema pode já estar aberto em http://127.0.0.1:${PORT}/`);
    console.error("Ou inicie em outra porta: node server/servidor.mjs --port=4180\n");
  } else {
    console.error(error);
  }
  process.exit(1);
});

async function openBrowser(address) {
  const { spawn } = await import("node:child_process");
  const command =
    process.platform === "win32" ? ["cmd", ["/c", "start", "", address]] :
    process.platform === "darwin" ? ["open", [address]] : ["xdg-open", [address]];
  try {
    spawn(command[0], command[1], { stdio: "ignore", detached: true }).unref();
  } catch {
    /* abrir manualmente */
  }
}

function shutdown() {
  try { db.close(); } catch { /* ignore */ }
  process.exit(0);
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
