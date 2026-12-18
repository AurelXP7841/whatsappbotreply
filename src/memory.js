// Carnet de notes sur les personnes (data/memory.json).
// - Les notes sont rangees par identifiant WhatsApp de la personne (jamais par un nom qu'elle donne).
// - Une personne peut TOUT effacer, ou demander qu'on ne note plus rien, en MP ou dans le groupe.
// - Garde-fou : les notes qui ressemblent a des donnees sensibles ne sont jamais enregistrees.
const fs = require("fs");
const path = require("path");
const { norm } = require("./docs");

const SENSITIVE = [
  /\+?\d[\d .-]{7,}\d/,                                  // numero de telephone
  /\S+@\S+\.\S+/,                                        // e-mail
  /\b(sante|malad|depress|suicid|cancer|handicap|medicament|therapie|psychiatr|psycholog|anorex|boulim|automutil|diagnostic|enceinte|grossesse)/,
  /\b(religio|musulman|chretien|catholique|juif|juive|athee|politique|vote |votes |parti )/,
  /\b(orientation|homosexuel|gay|lesbienne|bisexuel|transgenre|sexuel|sexualite|amoureux de|petit(e)? ami)/,
  /\b(mot de passe|password|mdp|code secret|adresse|habite (au|a|rue)|\brue\b|code postal|iban|carte bancaire)/,
  /\b(secret|confie|ne le dis a personne)/,
];

function cleanNote(t) {
  return String(t || "").replace(/[\r\n\[\]]+/g, " ").replace(/\s+/g, " ").trim();
}

// ---- Intentions deterministes (ne passent PAS par le modele : l'effacement doit toujours marcher) ----
function intent(text) {
  const t = norm(String(text || "").replace(/[’‘]/g, "'"));
  if (/\bn'?oublie pas\b/.test(t)) return null;
  if (/\boubli(e|ez|er)[ -]?(moi|tout)\b/.test(t)
    || /\b(oublie|oubliez|efface|effacez|supprime|supprimez|enleve|enlevez|retire|retirez|vide|videz)\b.{0,40}\b(ce que (tu|vous) (sais|savez|as|avez)|sur moi|de moi|me concernant|mes (notes|infos|informations|donnees|souvenirs)|mon (profil|dossier))/.test(t)
    || /\bforget (me|everything|all)\b/.test(t)
    || /\b(rgpd|droit a l.?oubli)\b/.test(t)) return "forget";
  if (/\b(ne|n') ?(me )?(note|notes|retiens|retenez|garde|gardes|enregistre|fiche|fiches) (plus|rien|jamais)\b/.test(t)
    || /\b(ne|n') ?(prends?|prenez) (plus|jamais) (de )?notes?\b/.test(t)
    || /\barrete.{0,25}(notes?\b|noter|retenir|fiche)/.test(t)) return "optout";
  if (/\b(reprends?|recommence|reprenez)\b.{0,25}(notes?\b|noter|retenir)/.test(t)
    || /\b(noter|notes?|retenir)\b.{0,25}\b(a|de) nouveau\b/.test(t)
    || /\b(a|de) nouveau\b.{0,25}(noter|notes?\b|retenir)/.test(t)) return "optin";
  if (/\b(qu'?est[- ]?ce que|ce que|que|quoi) (tu|vous) (sais|savez|as|avez|retiens|retenez|notes?|gardes?)\b.{0,40}\b(sur moi|de moi|me concernant)/.test(t)
    || /\bque (sais|savez)[- ]?(tu|vous)\b.{0,15}\b(de|sur) moi/.test(t)
    || /\b(montre|affiche|donne|envoie|liste)[a-z]*\b.{0,20}\b(mes notes|mon profil|mon dossier|ce que (tu|vous) (sais|savez))/.test(t)) return "show";
  return null;
}

class Memory {
  constructor(file, log, getCfg) {
    this.file = file;
    this.log = log || console;
    this.getCfg = getCfg || (() => ({ memory: { maxNotesPerPerson: 25 } }));
    this.data = { people: {} };
    this.load();
  }

  load() {
    try {
      if (fs.existsSync(this.file)) {
        const j = JSON.parse(fs.readFileSync(this.file, "utf8").replace(/^﻿/, ""));
        if (j && typeof j.people === "object") this.data = { people: j.people };
      }
    } catch (e) {
      try { fs.copyFileSync(this.file, this.file + ".corrompu"); } catch (e2) { /* ignore */ }
      this.log.error("memory.json illisible (copie gardee en .corrompu) : " + e.message);
    }
  }

  save() {
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      const tmp = this.file + ".tmp";
      fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2), "utf8");
      fs.renameSync(tmp, this.file);
    } catch (e) { this.log.error("memory.json : ecriture impossible : " + e.message); }
  }

  person(key, create) {
    key = String(key || "");
    if (!key) return null;
    let p = this.data.people[key];
    if (!p && create) p = this.data.people[key] = { name: "", notes: [], optOut: false, informed: false };
    return p || null;
  }

  notesOf(key) { const p = this.person(key); return p && !p.optOut ? p.notes.map((n) => n.t) : []; }
  isOptOut(key) { const p = this.person(key); return !!(p && p.optOut); }
  isInformed(key) { const p = this.person(key); return !!(p && p.informed); }
  markInformed(key, name) { const p = this.person(key, true); if (!p) return; p.informed = true; if (name) p.name = name; this.save(); }

  addNote(key, name, text) {
    const p = this.person(key, true);
    if (!p) return { ok: false, reason: "personne inconnue" };
    if (p.optOut) return { ok: false, reason: "cette personne a demande qu'on ne note rien" };
    const t = cleanNote(text).slice(0, 200);
    if (t.length < 3) return { ok: false, reason: "note vide" };
    const n = norm(t);
    if (SENSITIVE.some((re) => re.test(n))) return { ok: false, reason: "note ecartee (information potentiellement sensible)" };
    if (p.notes.some((x) => norm(x.t) === n)) return { ok: false, reason: "deja notee" };
    p.notes.push({ t, at: Date.now() });
    const max = (this.getCfg().memory || {}).maxNotesPerPerson || 25;
    while (p.notes.length > max) p.notes.shift();
    if (name) p.name = name;
    this.save();
    return { ok: true };
  }

  // Efface tout ce qui concerne la personne (notes + drapeaux). Renvoie le nombre de notes effacees.
  forget(key) {
    const p = this.person(key);
    if (!p) return 0;
    const n = p.notes.length;
    delete this.data.people[String(key)];
    this.save();
    return n;
  }

  setOptOut(key, name, value) {
    if (value) {
      const n = this.forget(key);
      const p = this.person(key, true);
      p.optOut = true; p.informed = true; if (name) p.name = name;
      this.save();
      return n;
    }
    const p = this.person(key);
    if (p) { p.optOut = false; this.save(); }
    return 0;
  }

  all() {
    return Object.entries(this.data.people)
      .map(([key, p]) => ({ key, name: p.name || "", notes: p.notes.slice(), optOut: !!p.optOut }))
      .filter((p) => p.notes.length || p.optOut);
  }

  clearAll() { const n = Object.keys(this.data.people).length; this.data = { people: {} }; this.save(); return n; }
}

module.exports = { Memory, intent, cleanNote };
