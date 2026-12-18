// Documents d'information : lecture (txt, md, csv, json, pdf, docx) et selection des passages utiles.
// Si tous les documents tiennent dans le budget, ils sont donnes en entier ; sinon on garde les extraits
// les plus proches du message recu (recherche par mots-cles, pondere par rarete).
const fs = require("fs");
const path = require("path");

const EXTS = new Set([".txt", ".md", ".csv", ".json", ".pdf", ".docx"]);
const MAX_BYTES = 15 * 1024 * 1024;

const STOP = new Set(("le la les un une des de du et ou en au aux est sont je tu il elle on nous vous ils elles ce cet cette ces mon ma mes ton ta tes son sa ses " +
  "que qui quoi dont pour par sur sous dans avec sans ne pas plus se si mais donc car the of and to in is it for you are bonjour merci svp").split(" "));

const norm = (s) => String(s || "").toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "");
const stem = (w) => (w.length > 4 ? w.replace(/(s|x)$/, "") : w);
function tokens(s) {
  return norm(s).split(/[^a-z0-9]+/).filter((w) => (w.length >= 3 || /^\d+$/.test(w)) && !STOP.has(w)).map(stem);
}

function cleanText(t) {
  return String(t || "").replace(/\u0000/g, "").replace(/\r\n?/g, "\n").replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
}

function chunkify(text, target = 700) {
  const paras = text.split(/\n\s*\n/).map((p) => p.trim()).filter(Boolean);
  const chunks = [];
  let cur = "";
  const flush = () => { if (cur) { chunks.push(cur); cur = ""; } };
  for (const p of paras) {
    if (p.length > target * 1.7) {                          // gros paragraphe : on coupe aux fins de phrase / lignes
      flush();
      let rest = p;
      while (rest.length > target * 1.3) {
        let cut = Math.max(rest.lastIndexOf("\n", target), rest.lastIndexOf(". ", target) + 1, rest.lastIndexOf(" ", target));
        if (cut < target * 0.4) cut = target;
        chunks.push(rest.slice(0, cut).trim());
        rest = rest.slice(cut).trim();
      }
      if (rest) chunks.push(rest);
      continue;
    }
    if (cur && cur.length + p.length + 2 > target) flush();
    cur = cur ? cur + "\n\n" + p : p;
  }
  flush();
  return chunks;
}

let pdfjsLib = null;
function loadPdfjs() {
  if (pdfjsLib) return pdfjsLib;
  // pdfjs-dist affiche des avertissements sans gravite (rendu d'images impossible sans "canvas") : on les masque
  const oLog = console.log, oWarn = console.warn;
  const quiet = (orig) => (...a) => { if (typeof a[0] === "string" && a[0].startsWith("Warning: Cannot polyfill")) return; orig.apply(console, a); };
  console.log = quiet(oLog);
  console.warn = quiet(oWarn);
  try { pdfjsLib = require("pdfjs-dist/legacy/build/pdf.js"); } finally { console.log = oLog; console.warn = oWarn; }
  return pdfjsLib;
}

async function pdfText(file) {
  let lib;
  try { lib = loadPdfjs(); } catch (e) { throw new Error("module pdfjs-dist absent (relancez start-bot-reply.bat)"); }
  let doc;
  try {
    doc = await lib.getDocument({ data: new Uint8Array(fs.readFileSync(file)), useSystemFonts: true, isEvalSupported: false, verbosity: 0 }).promise;
  } catch (e) {
    if (e && e.name === "PasswordException") throw new Error("PDF protege par mot de passe");
    throw e;
  }
  let out = "";
  try {
    for (let i = 1; i <= doc.numPages; i++) {
      const page = await doc.getPage(i);
      const tc = await page.getTextContent();
      out += tc.items.map((it) => it.str + (it.hasEOL ? "\n" : " ")).join("") + "\n\n";
    }
  } finally {
    try { await doc.destroy(); } catch (e) { /* ignore */ }
  }
  return out;
}

async function parseFile(file) {
  const ext = path.extname(file).toLowerCase();
  if (ext === ".pdf") {
    const t = cleanText(await pdfText(file));
    if (!t) throw new Error("aucun texte extractible (PDF scanne ? utilisez un PDF avec du vrai texte)");
    return t;
  }
  if (ext === ".docx") {
    let mammoth;
    try { mammoth = require("mammoth"); } catch (e) { throw new Error("module mammoth absent (relancez start-bot-reply.bat)"); }
    const r = await mammoth.extractRawText({ path: file });
    const t = cleanText(r.value);
    if (!t) throw new Error("document vide");
    return t;
  }
  const t = cleanText(fs.readFileSync(file, "utf8").replace(/^﻿/, ""));
  if (!t) throw new Error("fichier vide");
  return t;
}

class Docs {
  constructor(dir, log) {
    this.dir = dir;
    this.log = log || console;
    this.cache = new Map();     // nom -> { name, size, mtimeMs, text, error }
  }

  static safeName(name) {
    const base = path.basename(String(name || "")).replace(/[^\p{L}\p{N} ._()-]/gu, "_").replace(/^\.+/, "").slice(0, 120);
    return base;
  }

  async refresh() {
    fs.mkdirSync(this.dir, { recursive: true });
    const files = fs.readdirSync(this.dir).filter((f) => EXTS.has(path.extname(f).toLowerCase()));
    const present = new Set(files);
    for (const name of [...this.cache.keys()]) if (!present.has(name)) this.cache.delete(name);
    for (const name of files) {
      const full = path.join(this.dir, name);
      let st;
      try { st = fs.statSync(full); } catch (e) { continue; }
      const old = this.cache.get(name);
      if (old && old.mtimeMs === st.mtimeMs && old.size === st.size) continue;
      const entry = { name, size: st.size, mtimeMs: st.mtimeMs, text: "", error: "" };
      try {
        entry.text = await parseFile(full);
      } catch (e) {
        entry.error = e.message;
        this.log.warn("[docs] " + name + " illisible : " + e.message);
      }
      this.cache.set(name, entry);
    }
  }

  async list() {
    await this.refresh();
    return [...this.cache.values()]
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((d) => ({ name: d.name, size: d.size, chars: d.text.length, mtime: d.mtimeMs, error: d.error }));
  }

  async save(name, buffer) {
    const safe = Docs.safeName(name);
    if (!safe || !EXTS.has(path.extname(safe).toLowerCase())) throw new Error("Type de fichier non pris en charge (txt, md, csv, json, pdf, docx).");
    if (buffer.length > MAX_BYTES) throw new Error("Fichier trop gros (15 Mo max).");
    fs.mkdirSync(this.dir, { recursive: true });
    fs.writeFileSync(path.join(this.dir, safe), buffer);
    await this.refresh();
    return safe;
  }

  remove(name) {
    const safe = Docs.safeName(name);
    if (!safe) throw new Error("Nom invalide");
    const full = path.join(this.dir, safe);        // safe = nom de fichier seul, donc toujours dans le dossier des documents
    if (fs.existsSync(full)) fs.unlinkSync(full);
    this.cache.delete(safe);
  }

  // names : liste de documents autorises (vide = tous). Renvoie { parts:[{name,text}], mode, chars }
  async select({ names, query, budget }) {
    await this.refresh();
    const want = Array.isArray(names) && names.length ? new Set(names) : null;
    const docs = [...this.cache.values()].filter((d) => d.text && (!want || want.has(d.name))).sort((a, b) => a.name.localeCompare(b.name));
    if (!docs.length || budget < 200) return { parts: [], mode: "none", chars: 0 };

    const total = docs.reduce((a, d) => a + d.text.length + d.name.length + 12, 0);
    if (total <= budget) return { parts: docs.map((d) => ({ name: d.name, text: d.text })), mode: "full", chars: total };

    // Trop de contenu : extraits les plus pertinents
    const chunks = [];
    for (const d of docs) chunkify(d.text).forEach((text, i) => {
      const tf = new Map();
      for (const t of tokens(text)) tf.set(t, (tf.get(t) || 0) + 1);
      chunks.push({ doc: d.name, i, text, tf, score: 0 });
    });
    const df = new Map();
    for (const c of chunks) for (const t of c.tf.keys()) df.set(t, (df.get(t) || 0) + 1);
    const q = [...new Set(tokens(query))];
    for (const c of chunks) {
      for (const t of q) {
        const f = c.tf.get(t);
        if (f) c.score += (1 + Math.log(f)) * Math.log(1 + chunks.length / df.get(t));
      }
    }
    let ranked = chunks.filter((c) => c.score > 0).sort((a, b) => b.score - a.score);
    if (!ranked.length) {                                   // rien de correspondant : le debut de chaque document
      ranked = [...chunks].sort((a, b) => a.i - b.i);
    }
    const picked = [];
    let used = 0;
    const seenDocs = new Set();
    for (const c of ranked) {
      const cost = c.text.length + 8 + (seenDocs.has(c.doc) ? 0 : c.doc.length + 12);
      if (used + cost > budget) continue;
      picked.push(c);
      seenDocs.add(c.doc);
      used += cost;
    }
    const parts = [];
    for (const d of docs) {
      const mine = picked.filter((c) => c.doc === d.name).sort((a, b) => a.i - b.i);
      if (mine.length) parts.push({ name: d.name, text: mine.map((c) => c.text).join("\n[...]\n") });
    }
    return { parts, mode: "excerpts", chars: used };
  }
}

module.exports = { Docs, tokens, chunkify, norm, EXTS };
