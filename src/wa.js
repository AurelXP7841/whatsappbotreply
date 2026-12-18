// Une session WhatsApp Web (un "appareil connecte"). Garde le meme client en cas de reconnexion,
// pour que les ecouteurs (bot, Meta AI) restent branches.
const EventEmitter = require("events");
const fs = require("fs");
const path = require("path");

// Tous les navigateurs utilisables, dans l'ordre d'essai : chemin choisi, Chrome, Chromium, Edge, Brave, puis celui de puppeteer.
function findBrowsers(custom) {
  const la = process.env.LOCALAPPDATA || "";
  const pf = process.env.ProgramFiles || "C:\\Program Files";
  const pf86 = process.env["ProgramFiles(x86)"] || "C:\\Program Files (x86)";
  const list = [
    custom,
    process.env.CHROME_PATH,
    pf + "\\Google\\Chrome\\Application\\chrome.exe",
    pf86 + "\\Google\\Chrome\\Application\\chrome.exe",
    la + "\\Google\\Chrome\\Application\\chrome.exe",
    la + "\\Chromium\\Application\\chrome.exe",
    pf + "\\Chromium\\Application\\chrome.exe",
    pf86 + "\\Chromium\\Application\\chrome.exe",
    pf86 + "\\Microsoft\\Edge\\Application\\msedge.exe",
    pf + "\\Microsoft\\Edge\\Application\\msedge.exe",
    pf + "\\BraveSoftware\\Brave-Browser\\Application\\brave.exe",
    la + "\\BraveSoftware\\Brave-Browser\\Application\\brave.exe",
    "/usr/bin/google-chrome", "/usr/bin/google-chrome-stable", "/opt/google/chrome/chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser", "/snap/bin/chromium",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
  ];
  // Chromium installe par Playwright (serveur Linux, y compris ARM) : $PLAYWRIGHT_BROWSERS_PATH/chromium-*/chrome-linux*/chrome
  try {
    const root = process.env.PLAYWRIGHT_BROWSERS_PATH;
    if (root && fs.existsSync(root)) {
      for (const d of fs.readdirSync(root).filter((x) => /^chromium-\d+/.test(x)).sort().reverse()) {
        for (const sub of ["chrome-linux", "chrome-linux64", "chrome-linux-arm64"]) list.push(path.join(root, d, sub, "chrome"));
      }
    }
  } catch (e) { /* ignore */ }
  for (const mod of ["puppeteer", "puppeteer-core"]) {
    try { list.push(require(mod).executablePath()); } catch (e) { /* pas installe */ }
  }
  const seen = new Set();
  return list.filter((x) => {
    if (!x || !fs.existsSync(x)) return false;
    let k = x; try { k = fs.realpathSync(x); } catch (e) { /* ignore */ }
    k = k.toLowerCase();
    if (seen.has(k)) return false;
    seen.add(k); return true;
  });
}
function findChrome(custom) { return findBrowsers(custom)[0] || null; }
const nameOf = (p) => String(p);

class Session extends EventEmitter {
  // opts : { name, label, clientId, sessionsDir, chromePath, log }
  constructor(opts) {
    super();
    this.name = opts.name;
    this.label = opts.label;
    this.log = opts.log;
    this.state = "idle";            // idle | starting | qr | authenticated | ready | disconnected | error
    this.qrDataUrl = null;
    this.account = null;            // { number, name }
    this.lastError = "";
    this.stopped = false;
    this.browsers = (opts.browsers && opts.browsers.length) ? opts.browsers : [opts.chromePath].filter(Boolean);
    this.bi = 0;                    // navigateur en cours d'essai
    this.fails = 0;                 // echecs de demarrage d'affilee
    this.attemptOk = false;         // le QR ou la session a ete atteint pendant cet essai

    const { Client, LocalAuth } = require("whatsapp-web.js");
    this.client = new Client({
      authStrategy: new LocalAuth({ clientId: opts.clientId, dataPath: opts.sessionsDir }),
      puppeteer: { executablePath: this.browsers[0], headless: true, args: ["--no-sandbox", "--disable-setuid-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] },
    });
    this.wire();
  }

  set(state) {
    this.state = state;
    if (state === "qr" || state === "authenticated" || state === "ready") { this.attemptOk = true; this.fails = 0; clearTimeout(this.watch); }
    this.emit("state", state);
  }

  get browser() { return this.browsers[this.bi] || null; }

  // Echec de demarrage : on passe au navigateur suivant (Chrome -> Chromium -> Edge ...) puis on relance.
  failover(why, delay) {
    clearTimeout(this.watch);
    this.fails++;
    const old = this.browser;
    if (this.browsers.length > 1) {
      this.bi = (this.bi + 1) % this.browsers.length;
      this.client.options.puppeteer.executablePath = this.browser;
      this.log.warn("[" + this.label + "] " + why + " avec " + nameOf(old) + " : on essaie " + nameOf(this.browser) + " (" + this.browser + ")");
    } else this.log.warn("[" + this.label + "] " + why + " (un seul navigateur trouve : " + old + ")");
    this.restart(delay || 5000);
  }

  wire() {
    const c = this.client;
    const tag = "[" + this.label + "] ";
    c.on("qr", (qr) => {
      this.set("qr");
      this.log.info(tag + "QR code a scanner (WhatsApp > Appareils connectes > Connecter un appareil). Il est aussi affiche dans le panneau.");
      try { require("qrcode-terminal").generate(qr, { small: true }); } catch (e) { /* ignore */ }
      require("qrcode").toDataURL(qr, { margin: 1, width: 320 }).then((u) => { this.qrDataUrl = u; }).catch(() => {});
    });
    c.on("loading_screen", (p, m) => this.log.info(tag + "chargement WhatsApp Web : " + p + "% " + m));
    c.on("authenticated", () => { this.qrDataUrl = null; this.set("authenticated"); this.log.info(tag + "authentifie."); });
    c.on("auth_failure", (m) => { this.lastError = String(m); this.set("error"); this.log.error(tag + "echec d'authentification : " + m); this.failover("echec d'authentification", 5000); });
    c.on("ready", () => {
      this.qrDataUrl = null;
      const wid = c.info && c.info.wid;
      this.account = { number: wid ? wid.user : "", name: (c.info && c.info.pushname) || "" };
      this.set("ready");
      this.log.info(tag + "connecte (" + (this.account.name || "?") + " +" + this.account.number + ", " + ((c.info && c.info.platform) || "?") + ").");
      this.emit("ready");
    });
    c.on("disconnected", (reason) => {
      this.set("disconnected");
      this.log.error(tag + "deconnecte : " + reason);
      this.emit("lost");
      if (this.attemptOk) this.restart(15000); else this.failover("deconnecte avant la connexion", 5000);
    });
  }

  start() {
    if (this.stopped) return;
    if (!this.browser) { this.lastError = "aucun navigateur trouve"; this.set("error"); this.log.error("[" + this.label + "] aucun navigateur (Chrome, Chromium, Edge...) trouve."); return; }
    this.attemptOk = false;
    this.set("starting");
    this.log.info("[" + this.label + "] demarrage de WhatsApp Web avec " + nameOf(this.browser) + " (20-30 secondes)...");
    clearTimeout(this.watch);
    // ni QR code ni session apres 2 minutes : ce navigateur ne charge pas WhatsApp Web -> suivant
    this.watch = setTimeout(() => { if (!this.attemptOk && !this.stopped) { this.lastError = "delai depasse"; this.failover("WhatsApp Web ne s'affiche pas (delai depasse)", 1000); } }, 120000);
    this.client.initialize().catch((err) => {
      this.lastError = err && err.message || String(err);
      this.set("error");
      this.log.error("[" + this.label + "] erreur au demarrage : " + this.lastError);
      this.failover("erreur au demarrage", 5000);
    });
  }

  restart(delay) {
    if (this.stopped || this.restarting) return;
    this.restarting = true;
    setTimeout(async () => {
      try { await this.client.destroy(); } catch (e) { /* ignore */ }
      this.restarting = false;
      this.start();
    }, delay);
  }

  async stop() {
    this.stopped = true; clearTimeout(this.watch);
    try { await Promise.race([this.client.destroy(), new Promise((r) => setTimeout(r, 6000))]); } catch (e) { /* ignore */ }
  }
}

module.exports = { Session, findChrome, findBrowsers };
