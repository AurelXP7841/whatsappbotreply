// Maintenance depuis le panneau : version, mises a jour, redemarrage, diagnostic.
// Equivalent des commandes "bot-reply ..." du serveur. Le service tourne sans droits root : les actions qui
// en demandent (mise a jour, arret, mises a jour auto) passent par un "pont" a liste blanche :
//   le panneau depose un mot-cle dans un dossier (ctl-in), un service systemd root (bot-reply-ctl.path)
//   l'execute via "bot-reply ctl-run" et ecrit le resultat dans /var/lib/bot-reply-ctl/last.json.
// Aucune commande, aucun argument venant du panneau n'est jamais passe a un shell.
const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFile } = require("child_process");

const HELPER_ACTIONS = new Set(["update", "force-update", "autoupdate-on", "autoupdate-off", "stop", "clean-reinstall"]);
const REPO_RE = /^[\w.-]+\/[\w.-]+$/;
const REF_RE = /^[\w./-]+$/;
const DEFAULT_REPO = "AurelXP7841/whatsappbotreply";

const httpErr = (status, msg) => Object.assign(new Error(msg), { status });

// 1 si a > b, -1 si a < b, 0 si egales (1.10.0 > 1.9.0)
function cmpVersions(a, b) {
  const pa = String(a).split(/[.-]/).map((x) => parseInt(x, 10) || 0), pb = String(b).split(/[.-]/).map((x) => parseInt(x, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length, 3); i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d) return d > 0 ? 1 : -1;
  }
  return 0;
}

function tailOf(file, lines, maxBytes = 40000) {
  const fd = fs.openSync(file, "r");
  try {
    const size = fs.fstatSync(fd).size, len = Math.min(size, maxBytes), buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, size - len);
    return buf.toString("utf8").split("\n").filter(Boolean).slice(-lines).join("\n");
  } finally { fs.closeSync(fd); }
}

function create(opts) {
  const { cfgMod, log } = opts;
  const env = opts.env || process.env;
  const exec = opts.exec || execFile;
  const fetchImpl = opts.fetchImpl || globalThis.fetch;
  const dataDir = cfgMod.paths.data;
  const ctlIn = env.BOT_REPLY_CTL_IN || path.join(path.dirname(dataDir), "ctl-in");
  const ctlOut = env.BOT_REPLY_CTL_OUT || "/var/lib/bot-reply-ctl";
  const upLog = env.BOT_REPLY_UPLOG || "/var/log/bot-reply-update.log";
  const platform = opts.platform || process.platform;
  const version = () => require("../package.json").version;
  const repo = () => (REPO_RE.test(env.BOT_REPLY_REPO || "") ? env.BOT_REPLY_REPO : DEFAULT_REPO);
  const ref = () => (REF_RE.test(env.BOT_REPLY_REF || "") ? env.BOT_REPLY_REF : "main");
  // lance par systemd (Linux) ou par start-bot-reply.bat (Windows) : un arret du programme le relance tout seul
  const supervised = () => !!(env.INVOCATION_ID || env.BOT_REPLY_SUPERVISED);
  const helperReady = () => { try { return fs.existsSync(path.join(ctlOut, "ready")) && fs.statSync(ctlIn).isDirectory(); } catch (e) { return false; } };

  const run = (file, args, timeout = 4000) => new Promise((resolve) => {
    try { exec(file, args, { timeout, windowsHide: true }, (err, stdout) => resolve({ err, out: String(stdout || "").trim() })); }
    catch (e) { resolve({ err: e, out: "" }); }
  });

  async function autoupdateState() {
    if (platform !== "linux") return null;
    const r = await run("systemctl", ["is-enabled", "bot-reply-update.timer"]);
    if (r.out === "enabled") return true;
    if (r.out === "disabled") return false;
    return null;
  }

  function readLast() {
    try {
      const j = JSON.parse(fs.readFileSync(path.join(ctlOut, "last.json"), "utf8"));
      if (!j || typeof j.action !== "string") return null;
      const out = { action: j.action, state: String(j.state), at: Number(j.at) || 0, message: String(j.message || "") };
      if (out.state === "running" && Date.now() - out.at > 3600e3) { out.state = "error"; out.message = "Opération sans nouvelle depuis plus d'une heure."; }
      return out;
    } catch (e) { return null; }
  }

  async function info() {
    const total = os.totalmem(), free = os.freemem();
    return {
      now: Date.now(),
      version: version(),
      repo: repo(), ref: ref(),
      node: process.version, platform, arch: process.arch,
      uptime: Math.round(process.uptime()),
      memory: { totalMb: Math.round(total / 1048576), freeMb: Math.round(free / 1048576), rssMb: Math.round(process.memoryUsage().rss / 1048576) },
      supervised: supervised(),
      helper: helperReady(),
      autoupdate: await autoupdateState(),
      last: readLast(),
    };
  }

  async function latest() {
    const url = "https://raw.githubusercontent.com/" + repo() + "/" + ref() + "/package.json";
    if (typeof fetchImpl !== "function") throw httpErr(501, "Vérification impossible (Node trop ancien).");
    let r;
    try { r = await fetchImpl(url, { signal: AbortSignal.timeout(15000), headers: { "Cache-Control": "no-cache" } }); }
    catch (e) { throw httpErr(502, "GitHub est injoignable depuis le serveur (" + (e && e.message || e) + ")."); }
    if (!r.ok) throw httpErr(502, "GitHub a répondu " + r.status + " (dépôt privé, introuvable ou nom de branche erroné ?).");
    let v;
    try { v = String(JSON.parse(await r.text()).version || ""); } catch (e) { v = ""; }
    if (!/^\d+\.\d+\.\d+/.test(v)) throw httpErr(502, "package.json illisible sur GitHub.");
    return { current: version(), latest: v, newer: cmpVersions(v, version()) > 0, repo: repo(), ref: ref() };
  }

  // Depose une demande pour le service root. Le contenu est un mot-cle de la liste blanche, rien d'autre.
  function queue(action) {
    fs.mkdirSync(ctlIn, { recursive: true });
    const f = path.join(ctlIn, Date.now() + "-" + Math.random().toString(36).slice(2, 8) + ".req");
    fs.writeFileSync(f, action, { mode: 0o600, flag: "wx" });
  }

  async function act(action) {
    if (action === "restart") {
      if (!supervised()) throw httpErr(409, "Le bot n'a pas été lancé par le service : il ne pourrait pas se relancer seul. Relancez-le à la main (Windows : start-bot-reply.bat ; serveur : sudo bot-reply restart).");
      if (typeof opts.restart !== "function") throw httpErr(501, "Redémarrage indisponible.");
      log.info("[panneau] redemarrage demande depuis les reglages");
      setTimeout(() => { try { opts.restart(); } catch (e) { log.error("[panneau] redemarrage impossible : " + (e && e.message || e)); } }, 800);
      return { message: "Redémarrage en cours… la page se reconnecte toute seule." };
    }
    if (!HELPER_ACTIONS.has(action)) throw httpErr(400, "Action inconnue.");
    if (!helperReady()) throw httpErr(503, platform === "linux"
      ? "Cette fonction n'est pas encore installée sur le serveur. Une seule fois, tapez en SSH :  sudo bot-reply update  (ensuite tout se fait depuis le panneau)."
      : "Disponible uniquement sur le serveur Ubuntu installé avec install.sh. Sur Windows : remplacez les fichiers puis relancez start-bot-reply.bat.");
    const last = readLast();
    if (last && last.state === "running") throw httpErr(409, "Une opération est déjà en cours (" + last.message + ").");
    queue(action);
    log.info("[panneau] action serveur demandee : " + action);
    return {
      message: action === "stop" ? "Arrêt demandé. Pour relancer : sudo bot-reply start (SSH)." : "Demande envoyée au serveur.",
    };
  }

  function updateLog() {
    try { return tailOf(upLog, 40) || "Aucune mise à jour pour l'instant."; }
    catch (e) { return "Aucune mise à jour pour l'instant."; }
  }

  // Rapport a copier-coller en cas de probleme (ne contient ni mot de passe ni jeton).
  async function diag() {
    const i = await info();
    const L = [];
    const fdt = (t) => new Date(t).toLocaleString("fr-FR");
    L.push("===== bot-reply diag (" + fdt(Date.now()) + ") =====");
    L.push("Systeme : " + platform + " " + i.arch + " | " + os.release() + " | Node " + i.node);
    L.push("RAM : " + i.memory.totalMb + " Mo (libre " + i.memory.freeMb + " Mo, bot " + i.memory.rssMb + " Mo) | en marche depuis " + Math.round(i.uptime / 60) + " min");
    L.push("bot-reply : v" + i.version + " | depot " + i.repo + "@" + i.ref + " | mises a jour auto : " + (i.autoupdate === null ? "inconnu" : i.autoupdate ? "oui" : "non") + " | pont panneau->root : " + (i.helper ? "installe" : "absent") + " | relance auto : " + (i.supervised ? "oui" : "non"));
    if (i.last) L.push("Derniere operation du pont : " + i.last.action + " / " + i.last.state + " - " + i.last.message + " (" + fdt(i.last.at) + ")");
    if (platform === "linux") { const s = await run("systemctl", ["is-active", "bot-reply"]); L.push("Service systemd : " + (s.out || "?")); }
    const cfg = cfgMod.get();
    L.push("Panneau : port " + cfg.panel.port);
    try {
      const b = typeof opts.findBrowsers === "function" ? opts.findBrowsers(cfg.chromePath) : [];
      L.push("Navigateurs trouves : " + (b.length ? b.join(" | ") : "AUCUN"));
    } catch (e) { /* ignore */ }
    for (const s of (opts.getSessions ? opts.getSessions() : [])) L.push("Session " + s.name + " : " + s.state + (s.browser ? " (" + s.browser + ")" : "") + (s.lastError ? " | erreur : " + s.lastError : ""));
    const br = opts.getBrain ? opts.getBrain() : null;
    if (br) L.push("Meta AI : " + (br.engine && br.engine.isUsable() ? "pret (" + br.where + ")" : "en attente" + (br.note ? " - " + br.note : "")));
    L.push("--- mises a jour (15 dernieres lignes) ---");
    L.push(updateLog().split("\n").slice(-15).join("\n"));
    L.push("--- journal du bot (120 dernieres lignes) ---");
    for (const r of log.recent(0).slice(-120)) L.push(new Date(r.t).toLocaleTimeString("fr-FR") + " [" + r.level + "] " + r.msg);
    L.push("===== fin =====");
    return L.join("\n");
  }

  return { info, latest, act, updateLog, diag, helperReady, paths: { ctlIn, ctlOut, upLog } };
}

module.exports = { create, cmpVersions };
