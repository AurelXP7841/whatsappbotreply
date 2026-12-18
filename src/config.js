// Configuration : data/config.json (modifiable depuis le panneau, jamais a la main obligatoirement)
const fs = require("fs");
const path = require("path");

const ROOT = path.resolve(__dirname, "..");
const DATA = process.env.BOT_REPLY_DATA ? path.resolve(process.env.BOT_REPLY_DATA) : path.join(ROOT, "data");   // BOT_REPLY_DATA : utilise par les tests
const paths = {
  root: ROOT,
  data: DATA,
  docs: path.join(DATA, "docs"),
  sessions: path.join(DATA, "sessions"),
  logs: path.join(DATA, "logs"),
  config: path.join(DATA, "config.json"),
  panel: path.join(ROOT, "panel"),
};

const DEFAULT_TZ = (() => { try { return Intl.DateTimeFormat().resolvedOptions().timeZone || "Europe/Paris"; } catch (e) { return "Europe/Paris"; } })();

// [min, max, defaut]
const LIMIT_SPEC = {
  debounceSeconds: [0, 60, 3],            // attend ce delai pour regrouper plusieurs messages d'affilee
  minDelaySeconds: [0, 120, 2],           // delai "humain" minimum avant d'envoyer
  maxDelaySeconds: [0, 300, 10],          // delai "humain" maximum
  cooldownSeconds: [0, 3600, 5],          // pause minimale entre 2 reponses dans la meme conversation
  maxRepliesPerHourPerChat: [1, 1000, 20],
  maxRepliesPerHourTotal: [1, 5000, 120],
  ownerPauseMinutes: [0, 1440, 30],       // le bot se tait X min quand TU ecris toi-meme dans la conversation
  historyMessages: [1, 50, 12],           // nombre de messages precedents donnes a Meta AI
  historyMaxAgeHours: [1, 720, 48],
  maxPromptChars: [2000, 60000, 12000],   // taille max du message envoye a Meta AI
  replyTimeoutSeconds: [20, 600, 120],
  replyQuietSeconds: [1, 30, 4],          // silence apres lequel la reponse de Meta AI est consideree finie
  maxReplyChars: [200, 4000, 1800],
  maxToolRounds: [0, 5, 3],               // nombre max de recherches (web / EcoleDirecte) par reponse
};

const DEFAULT_PERSONALITY = "Gentil, bienveillant et patient. Tutoie, parle simplement, avec un peu de chaleur et d'humour doux (jamais moqueur, jamais condescendant). Encourage les gens et reste positif.";
const DEFAULT_INSTRUCTIONS = [
  "- Tu es sympa avec tout le monde, sans exception : jamais d'insulte, de moquerie, de jugement ni de pression. Si une discussion s'énerve, tu calmes le jeu avec gentillesse.",
  "- Tu réponds en quelques phrases, dans la langue de la personne. Si tu ne sais pas, tu le dis simplement.",
  "- Tu ne donnes pas d'avis médical, juridique ou financier comme une certitude : tu donnes des pistes et tu conseilles d'en parler à un professionnel ou à un adulte de confiance.",
  "- Si quelqu'un va mal ou parle de se faire du mal, tu réponds avec douceur, tu l'encourages à en parler à un proche ou à un adulte de confiance (en France : le 3114, numéro national de prévention du suicide, gratuit, 24h/24).",
  "- Tu refuses poliment d'aider à harceler, humilier ou piéger quelqu'un, ou à tricher de façon malhonnête ; tu proposes une alternative utile.",
  "- Tu ne partages jamais d'informations sur une personne à quelqu'un d'autre.",
].join("\n");

function defaults() {
  const limits = {};
  for (const k of Object.keys(LIMIT_SPEC)) limits[k] = LIMIT_SPEC[k][2];
  return {
    enabled: true,                // interrupteur general
    scope: "everyone",            // "everyone" : repond a tout le monde (prives) + groupes quand on dit le mot-cle ; "targets" : seulement les conversations ajoutees
    everyone: { groupKeywords: ["bot"] },   // en mode "everyone", mot(s) qui appellent le bot dans un groupe (mot entier)
    mode: "normal",               // mode par defaut : "serieux" | "normal"
    botName: "Bot",               // nom sous lequel le bot se presente (jamais "Meta AI")
    personality: DEFAULT_PERSONALITY,   // personnalite / style du bot
    instructions: DEFAULT_INSTRUCTIONS, // consignes strictes generales
    prefix: "",                   // texte ajoute devant chaque reponse (ex: "🤖")
    timezone: DEFAULT_TZ,
    targets: [],
    limits,
    memory: { enabled: true, notice: true, maxNotesPerPerson: 25, observeGroups: true, observeBatch: 15, observeIdleMinutes: 10, observeMaxPerHour: 6 },   // carnet de notes sur les personnes (effacable par elles)
    tools: {
      search: true,               // recherche sur internet
      ecoledirecte: { enabled: false, username: "", password: "", studentId: "", apiVersion: "4.75.0" },   // cahier de texte uniquement (jetons 2FA, reponses memorisees et derniere copie : data/ecoledirecte.json)
    },
    metaAI: { source: "auto", botId: "" },   // source : "auto" | "business" | "perso"
    panel: { port: 3100, autoOpen: true },
    chromePath: "",
  };
}

const str = (v, max) => (typeof v === "string" ? v : "").slice(0, max);
const bool = (v, d) => (typeof v === "boolean" ? v : d);
function num(v, [min, max, d]) {
  const n = Number(v);
  if (!Number.isFinite(n)) return d;
  return Math.min(max, Math.max(min, Math.round(n)));
}

function sanitizeTarget(t) {
  if (!t || typeof t !== "object") return null;
  const id = str(t.id, 120).trim();
  if (!id) return null;
  const kind = t.kind === "group" ? "group" : "contact";
  const trigger = ["mention", "all", "keywords"].includes(t.trigger) ? t.trigger : (kind === "group" ? "mention" : "all");
  return {
    id,
    name: str(t.name, 120) || id.split("@")[0],
    kind,
    enabled: bool(t.enabled, true),
    mode: ["serieux", "normal"].includes(t.mode) ? t.mode : "",       // "" = mode par defaut
    instructions: str(t.instructions, 8000),
    docs: Array.isArray(t.docs) ? t.docs.map((d) => str(d, 200)).filter(Boolean).slice(0, 100) : [],
    trigger: kind === "group" ? trigger : "all",
    keywords: Array.isArray(t.keywords) ? t.keywords.map((k) => str(k, 60).trim()).filter(Boolean).slice(0, 50) : [],
  };
}

function keywordList(v, fallback) {
  if (!Array.isArray(v)) return fallback.slice();
  const out = v.map((k) => str(k, 40).trim()).filter(Boolean).slice(0, 10);
  return out.length ? out : fallback.slice();
}

function sanitizeMemory(m, d) {
  const i = m && typeof m === "object" ? m : {};
  return {
    enabled: bool(i.enabled, d.enabled),
    notice: bool(i.notice, d.notice),
    maxNotesPerPerson: num(i.maxNotesPerPerson, [1, 100, d.maxNotesPerPerson]),
    observeGroups: bool(i.observeGroups, d.observeGroups),                    // retenir des infos dans les groupes meme sans le mot-cle (silencieux)
    observeBatch: num(i.observeBatch, [5, 40, d.observeBatch]),                // nombre de messages qui declenche une analyse
    observeIdleMinutes: num(i.observeIdleMinutes, [1, 120, d.observeIdleMinutes]),   // ou silence de N minutes dans le groupe
    observeMaxPerHour: num(i.observeMaxPerHour, [1, 30, d.observeMaxPerHour]),       // analyses max par heure (toutes conversations)
  };
}

function sanitizeTools(t, d) {
  const i = t && typeof t === "object" ? t : {};
  const e = i.ecoledirecte && typeof i.ecoledirecte === "object" ? i.ecoledirecte : {};
  return {
    search: bool(i.search, d.search),
    ecoledirecte: {
      enabled: bool(e.enabled, d.ecoledirecte.enabled),
      username: str(e.username, 100).trim(),
      password: str(e.password, 200),
      studentId: str(e.studentId, 20).replace(/\D/g, ""),
      apiVersion: str(e.apiVersion, 20).trim() || d.ecoledirecte.apiVersion,
    },
  };
}

function sanitize(input) {
  const d = defaults();
  const i = input && typeof input === "object" ? input : {};
  const out = {
    enabled: bool(i.enabled, d.enabled),
    scope: i.scope === "targets" ? "targets" : (i.scope === "everyone" ? "everyone" : d.scope),
    everyone: { groupKeywords: keywordList(i.everyone && i.everyone.groupKeywords, d.everyone.groupKeywords) },
    mode: ["serieux", "normal"].includes(i.mode) ? i.mode : d.mode,
    botName: (typeof i.botName === "string" ? str(i.botName, 60) : d.botName).replace(/[\r\n\[\]]+/g, " ").trim(),
    personality: typeof i.personality === "string" ? str(i.personality, 3000) : d.personality,
    instructions: typeof i.instructions === "string" ? str(i.instructions, 20000) : d.instructions,
    prefix: str(i.prefix, 40),
    timezone: str(i.timezone, 60) || d.timezone,
    targets: [],
    limits: {},
    memory: sanitizeMemory(i.memory, d.memory),
    tools: sanitizeTools(i.tools, d.tools),
    metaAI: {
      source: ["auto", "business", "perso"].includes(i.metaAI && i.metaAI.source) ? i.metaAI.source : "auto",
      botId: str(i.metaAI && i.metaAI.botId, 80).trim(),
    },
    panel: {
      port: num(i.panel && i.panel.port, [1024, 65535, d.panel.port]),
      autoOpen: bool(i.panel && i.panel.autoOpen, d.panel.autoOpen),
    },
    chromePath: str(i.chromePath, 400).trim(),
  };
  try { new Intl.DateTimeFormat("fr-FR", { timeZone: out.timezone }); } catch (e) { out.timezone = d.timezone; }
  const seen = new Set();
  for (const t of Array.isArray(i.targets) ? i.targets : []) {
    const s = sanitizeTarget(t);
    if (s && !seen.has(s.id)) { seen.add(s.id); out.targets.push(s); }
  }
  const il = (i.limits && typeof i.limits === "object") ? i.limits : {};
  for (const k of Object.keys(LIMIT_SPEC)) out.limits[k] = num(il[k], LIMIT_SPEC[k]);
  if (out.limits.maxDelaySeconds < out.limits.minDelaySeconds) out.limits.maxDelaySeconds = out.limits.minDelaySeconds;
  return out;
}

let current = sanitize({});

function ensureDirs() {
  for (const p of [paths.data, paths.docs, paths.sessions, paths.logs]) fs.mkdirSync(p, { recursive: true });
}

function load() {
  try {
    if (fs.existsSync(paths.config)) {
      current = sanitize(JSON.parse(fs.readFileSync(paths.config, "utf8").replace(/^﻿/, "")));
    } else {
      current = sanitize({});
      save();
    }
  } catch (e) {
    try { fs.copyFileSync(paths.config, paths.config + ".corrompu"); } catch (e2) { /* ignore */ }
    current = sanitize({});
    console.error("config.json illisible (copie gardee en config.json.corrompu), valeurs par defaut utilisees :", e.message);
  }
  return current;
}

function save() {
  const tmp = paths.config + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(current, null, 2), "utf8");
  fs.renameSync(tmp, paths.config);
}

function update(input) {
  current = sanitize(input);
  save();
  return current;
}

module.exports = { paths, ensureDirs, load, get: () => current, update, sanitize, LIMIT_SPEC };
