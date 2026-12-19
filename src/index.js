// bot-reply : reponses automatiques WhatsApp Business propulsees par Meta AI.
// Aucun serveur public : seul un panneau de controle ecoute, uniquement sur 127.0.0.1 (ce PC).
const { spawn } = require("child_process");
const cfgMod = require("./config");
const log = require("./log");
const { Docs } = require("./docs");
const { MetaAI } = require("./metaai");
const { Responder } = require("./responder");
const { Memory } = require("./memory");
const { Tools } = require("./tools");
const { EcoleDirecte } = require("./ecoledirecte");
const { search } = require("./search");
const { Session, findBrowsers } = require("./wa");
const { startPanel } = require("./panel");

process.on("unhandledRejection", (err) => log.error("[ERREUR non geree]", err));
process.on("uncaughtException", (err) => log.error("[ERREUR fatale]", err));

cfgMod.ensureDirs();
log.init(cfgMod.paths.logs);
const cfg = cfgMod.load();

console.log("==============================================");
console.log("  bot-reply v" + require("../package.json").version + "  -  WhatsApp Business + Meta AI");
console.log("==============================================");

const browsers = findBrowsers(cfg.chromePath);
if (!browsers.length) {
  log.error("Chrome est introuvable. Installez Google Chrome (https://www.google.com/chrome) ou indiquez son chemin dans le panneau > Reglages, puis relancez.");
  process.exit(99);
}
log.info("Navigateurs trouves (essayes dans cet ordre si l'un echoue) : " + browsers.join("  |  "));

const docs = new Docs(cfgMod.paths.docs, log);
const metaOpts = () => {
  const l = cfgMod.get().limits;
  return { quietMs: l.replyQuietSeconds * 1000, timeoutMs: l.replyTimeoutSeconds * 1000 };
};

// ---- Session principale : le compte WhatsApp Business (ligne fixe) ----
const sessions = [];
const biz = new Session({ name: "business", label: "WhatsApp Business", clientId: "business", sessionsDir: cfgMod.paths.sessions, browsers, log });
sessions.push(biz);

// ---- Meta AI : sur le compte Business si Meta AI y existe, sinon sur un 2e compte WhatsApp ("perso") ----
const brain = { engine: null, where: null, note: "" };
const bizEngine = new MetaAI(biz.client, { log, getOpts: metaOpts, debugDir: cfgMod.paths.data, botId: cfg.metaAI.botId });
// Le 2e compte existe toujours dans le panneau (carte + bouton QR), mais ne demarre que sur demande
// (ou tout seul s'il a deja une session enregistree et que Meta AI doit passer par lui).
const perso = new Session({ name: "perso", label: "WhatsApp Meta AI (2e compte)", clientId: "perso", sessionsDir: cfgMod.paths.sessions, browsers, log });
sessions.push(perso);
const persoEngine = new MetaAI(perso.client, { log, getOpts: metaOpts, debugDir: cfgMod.paths.data, botId: cfg.metaAI.botId });
perso.on("ready", async () => {
  const ok = await persoEngine.init();
  if (ok) {
    brain.engine = persoEngine; brain.where = "perso"; brain.note = "";
    log.info("Meta AI pret sur le 2e compte WhatsApp. === PRET ===");
  } else {
    brain.note = "Meta AI introuvable sur le 2e compte : envoyez-lui un message depuis ce telephone, puis cliquez sur Arreter puis sur Connecter (carte du 2e compte).";
    log.error(brain.note);
  }
});
perso.on("lost", () => { persoEngine.ready = false; if (brain.engine === persoEngine) brain.engine = null; });

const memory = new Memory(require("path").join(cfgMod.paths.data, "memory.json"), log, cfgMod.get);
const ed = new EcoleDirecte({ getCfg: cfgMod.get, log, stateFile: require("path").join(cfgMod.paths.data, "ecoledirecte.json") });
const tools = new Tools({ getCfg: cfgMod.get, log, ed, search });
const responder = new Responder({ getConfig: cfgMod.get, log, docs, getMeta: () => brain.engine, memory, tools });
responder.attach(biz.client);

biz.on("ready", async () => {
  await responder.onReady();
  const source = cfgMod.get().metaAI.source;
  if (source === "perso") {
    if (perso.state !== "ready") brain.note = "Meta AI passe par le 2e compte : cliquez sur le bouton de la carte « WhatsApp Meta AI (2e compte) » pour le connecter.";
    return;
  }
  const ok = await bizEngine.init();
  if (ok) {
    brain.engine = bizEngine; brain.where = "business"; brain.note = "";
    log.info("Meta AI trouve sur le compte Business. === PRET ===");
    return;
  }
  if (source === "business") {
    brain.note = "Meta AI introuvable sur le compte Business. Passez la source sur 'auto' ou 'perso' dans Reglages.";
    log.error(brain.note);
    return;
  }
  if (perso.state === "ready") return;     // le 2e compte est deja la
  brain.note = "Meta AI introuvable sur le compte Business : cliquez sur le bouton de la carte « WhatsApp Meta AI (2e compte) » (panneau > Accueil) pour afficher son QR code.";
  log.warn(brain.note);
  if (perso.hasSaved()) perso.connect();
});
biz.on("lost", () => { bizEngine.ready = false; if (brain.engine === bizEngine) brain.engine = null; });

// ---- Panneau de controle ----
const panel = startPanel({
  cfgMod, log, docs, responder, memory, ed,
  getSessions: () => sessions,
  getBrain: () => brain,
  getBizClient: () => biz.client,
  getBizSession: () => biz,
  findBrowsers,
  restart: () => shutdown(3),    // code 3 : systemd (Restart=always) et start-bot-reply.bat relancent tout seuls
});

panel.on("listening", (port) => {
  const url = "http://127.0.0.1:" + port;
  log.info("Panneau de controle : " + url + (panel.auth ? "  (protege par mot de passe" + (panel.host === "0.0.0.0" ? ", accessible depuis internet sur le port " + port : "") + ")" : "  (accessible uniquement depuis ce PC)"));
  if (cfgMod.get().panel.autoOpen && !process.env.BOT_PANEL_PASSWORD) {
    try {
      // explorer.exe ouvre le navigateur habituel de l'utilisateur (pas en mode administrateur)
      if (process.platform === "win32") spawn("explorer.exe", [url], { detached: true, stdio: "ignore" }).unref();
      else spawn(process.platform === "darwin" ? "open" : "xdg-open", [url], { detached: true, stdio: "ignore" }).unref();
    } catch (e) { /* ignore */ }
  }
  // Pas de QR code automatique : on ne reconnecte seul que les comptes deja enregistres. Sinon, bouton dans le panneau.
  const src = cfgMod.get().metaAI.source;
  if (biz.hasSaved()) biz.connect(); else log.info("WhatsApp Business : pas encore de session. Ouvrez le panneau et cliquez sur « Afficher le QR code ».");
  if (src !== "business" && perso.hasSaved()) perso.connect();
});
panel.on("port-busy", (port) => {
  log.error("Le port " + port + " du panneau est deja utilise : bot-reply est peut-etre deja lance ? (changez le port dans data/config.json si besoin)");
  process.exit(99);
});

let closing = false;
async function shutdown(code) {
  if (closing) return;
  closing = true;
  log.info("Arret en cours...");
  setTimeout(() => process.exit(typeof code === "number" ? code : 0), 15000).unref();   // filet : une session bloquee ne doit pas empecher l'arret
  await Promise.all(sessions.map((s) => s.stop()));
  process.exit(typeof code === "number" ? code : 0);
}
process.on("SIGINT", () => shutdown(0));
process.on("SIGTERM", () => shutdown(0));
