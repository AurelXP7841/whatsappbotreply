// Outils utilisables par le bot. Meta AI n'a pas d'appel d'outils natif : on convient d'un protocole texte.
//   [OUTIL: recherche_web | requete]          -> le programme cherche, puis re-demande a Meta AI avec le resultat
//   [OUTIL: cahier_de_texte | a_faire]        (ou AAAA-MM-JJ)
//   [NOTE: texte]                             -> note sur l'interlocuteur (retiree du message envoye)
//   [OUBLIER_TOUT]                            -> efface les notes de l'interlocuteur (JAMAIS celles d'un autre)
const { norm } = require("./docs");

const CALL_RE = /\[\s*OUTIL\s*:\s*([^\]|]+?)\s*(?:\|\s*([^\]]*?))?\s*\]/gi;
const NOTE_RE = /\[\s*NOTE\s*:\s*([^\]]+?)\s*\]/gi;
const FORGET_RE = /\[\s*OUBLIER[_\s-]*TOUT\s*\]/gi;

const ALIASES = {
  recherche_web: "recherche_web", recherche: "recherche_web", search: "recherche_web", web: "recherche_web",
  cahier_de_texte: "cahier_de_texte", cahier: "cahier_de_texte", devoirs: "cahier_de_texte", ecoledirecte: "cahier_de_texte",
};

function extract(raw) {
  let text = String(raw || "");
  const calls = [], notes = [];
  let forget = false;
  text = text.replace(CALL_RE, (m, name, arg) => { calls.push({ tool: ALIASES[norm(name).replace(/[\s-]+/g, "_")] || norm(name), arg: String(arg || "").trim() }); return ""; });
  text = text.replace(NOTE_RE, (m, t) => { notes.push(t); return ""; });
  text = text.replace(FORGET_RE, () => { forget = true; return ""; });
  text = text.replace(/`\s*`/g, "").replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
  return { text, calls, notes, forget };
}

class Tools {
  // deps : { getCfg, log, ed (EcoleDirecte|null), search (fn) }
  constructor(deps) { this.getCfg = deps.getCfg; this.log = deps.log; this.ed = deps.ed || null; this.searchFn = deps.search; }

  available() {
    const t = this.getCfg().tools || {};
    const out = [];
    if (t.search && this.searchFn) out.push("recherche_web");
    if (this.ed && this.ed.isConfigured()) out.push("cahier_de_texte");
    return out;
  }

  describe() {
    const av = this.available();
    const lines = [];
    if (av.includes("recherche_web")) lines.push("[OUTIL: recherche_web | requête courte] : cherche sur internet (actualité, faits récents ou incertains, infos précises que tu ne connais pas avec certitude).");
    if (av.includes("cahier_de_texte")) lines.push("[OUTIL: cahier_de_texte | a_faire] ou [OUTIL: cahier_de_texte | AAAA-MM-JJ] : lit le cahier de texte (devoirs et cours) du propriétaire de la ligne. Convertis toi-même « demain », « lundi »... en date AAAA-MM-JJ à partir de la date actuelle.");
    return lines;
  }

  async run(call) {
    const av = this.available();
    if (!av.includes(call.tool)) return "(outil indisponible : réponds sans)";
    try {
      if (call.tool === "recherche_web") {
        if (!call.arg) return "(requête vide)";
        this.log.info("[outil] recherche web : " + call.arg.slice(0, 80));
        return await this.searchFn(call.arg, this.log);
      }
      const arg = norm(call.arg).replace(/[\s-]+/g, "_");
      if (arg !== "a_faire" && !/^\d{4}-\d{2}-\d{2}$/.test(call.arg.trim())) return "(argument invalide : utilise a_faire ou AAAA-MM-JJ)";
      this.log.info("[outil] cahier de texte : " + (arg === "a_faire" ? "a_faire" : call.arg.trim()));
      return await this.ed.homework(arg === "a_faire" ? "a_faire" : call.arg.trim());
    } catch (e) {
      this.log.warn("[outil] " + call.tool + " : " + e.message);
      return "(outil momentanément indisponible : " + String(e.message).slice(0, 120) + ". Dis-le honnêtement à la personne.)";
    }
  }
}

module.exports = { Tools, extract };
