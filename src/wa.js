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

const START_WAIT_MS = 180000;     // WhatsApp Web peut etre lent (serveur modeste, profil vide = tout retelecharger) : 3 min avant d'abandonner (la bibliotheque n'en laisse que 30 s par defaut)
const QR_VISIBLE_MS = 180000;     // un QR code non scanne est masque (navigateur arrete) apres 3 min : on le reaffiche d'un clic

const ALL = [];                  // toutes les sessions : on ne lance qu'un Chrome a la fois au demarrage (2 en parallele saturent un petit serveur)
const AUTH_TO_READY_MS = 150000;  // "authentifie" mais jamais "pret" : WhatsApp charge ses donnees trop lentement -> on relance (la session est deja enregistree)

class Session extends EventEmitter {
  // opts : { name, label, clientId, sessionsDir, browsers, chromePath, log }
  // Demarrage A LA DEMANDE : rien ne se lance tant que connect() n'est pas appele (bouton du panneau),
  // sauf si une session est deja enregistree (hasSaved()), que index.js reconnecte seul au demarrage.
  constructor(opts) {
    super();
    this.name = opts.name;
    this.label = opts.label;
    this.log = opts.log;
    this.state = "idle";            // idle | starting | qr | authenticated | ready | disconnected | error
    this.qrDataUrl = null;
    this.account = null;            // { number, name }
    this.lastError = "";
    this.note = "";                 // message d'information (pas une erreur) affiche dans le panneau
    this.stopped = false;           // arret definitif du programme
    this.wanted = false;            // l'utilisateur (ou une session enregistree) veut cette connexion
    this.wasReady = false;
    this.progress = "";             // avancement du chargement de WhatsApp Web ("45% WhatsApp"), affiche dans le panneau
    this.since = Date.now();        // depuis quand l'etat actuel
    this.browsers = (opts.browsers && opts.browsers.length) ? opts.browsers : [opts.chromePath].filter(Boolean);
    this.bi = 0;                    // navigateur en cours d'essai
    this.fails = 0;                 // echecs de demarrage d'affilee
    this.attemptOk = false;         // le QR ou la session a ete atteint pendant cet essai
    this.dir = path.join(path.resolve(opts.sessionsDir), "session-" + opts.clientId);

    const { Client, LocalAuth } = require("whatsapp-web.js");
    this.client = new Client({
      authStrategy: new LocalAuth({ clientId: opts.clientId, dataPath: opts.sessionsDir }),
      authTimeoutMs: START_WAIT_MS,
      puppeteer: {
        executablePath: this.browsers[0], headless: true, protocolTimeout: 240000, defaultViewport: { width: 1100, height: 760 },
        args: ["--no-sandbox", "--disable-setuid-sandbox", "--disable-dev-shm-usage", "--disable-gpu", "--no-first-run", "--disable-extensions", "--mute-audio"],
      },
    });
    // Anti-doublon : si la finalisation de secours (forceReady) rattache des ecouteurs deja poses, un meme message ne doit pas etre traite deux fois.
    const rawEmit = this.client.emit.bind(this.client), seenMsg = new Map();
    this.client.emit = (ev, ...args) => {
      if ((ev === "message" || ev === "message_create") && args[0] && args[0].id && args[0].id._serialized) {
        const k = ev + args[0].id._serialized, now = Date.now();
        if (now - (seenMsg.get(k) || 0) < 60000) return false;
        seenMsg.set(k, now);
        if (seenMsg.size > 2000) for (const [kk, t] of seenMsg) if (now - t > 60000) seenMsg.delete(kk);
      }
      return rawEmit(ev, ...args);
    };
    this.wire();
    ALL.push(this);
  }

  set(state) {
    if (state !== this.state) { this.since = Date.now(); if (state !== "starting" && state !== "authenticated") this.progress = ""; }
    this.state = state;
    clearTimeout(this.authWatch); if (state !== "authenticated") { clearTimeout(this.diagTimer); clearTimeout(this.forceTimer); }
    if (state === "qr" || state === "authenticated" || state === "ready") { this.attemptOk = true; clearTimeout(this.watch); }
    if (state === "qr" || state === "ready") this.fails = 0;
    if (state === "authenticated") {
      // le QR est scanne mais WhatsApp ne devient jamais "pret" : on relance au lieu de rester bloque indefiniment
      clearTimeout(this.diagTimer);
      clearTimeout(this.forceTimer);
      this.forceTimer = setTimeout(() => { if (this.state === "authenticated") this.forceReady(); }, 25000);
      this.diagTimer = setTimeout(() => { if (this.state === "authenticated") this.diagnose(); }, 60000);
      this.authWatch = setTimeout(() => { if (this.state === "authenticated" && this.wanted && !this.stopped) { this.lastError = "chargement trop long apres l'authentification"; this.failover("WhatsApp met trop de temps a charger vos conversations", 3000); } }, AUTH_TO_READY_MS);
    }
    this.emit("state", state);
  }

  get browser() { return this.browsers[this.bi] || null; }

  // Une session WhatsApp est-elle deja enregistree (appareil deja connecte une fois) ?
  hasSaved() { try { return fs.existsSync(path.join(this.dir, "Default")); } catch (e) { return false; } }

  // Echec de demarrage : on passe au navigateur suivant (Chrome -> Chromium -> Edge ...) puis on relance.
  failover(why, delay) {
    clearTimeout(this.watch);
    if (this.stopped || !this.wanted) return;
    this.fails++;
    const old = this.browser;
    if (this.browsers.length > 1) {
      this.bi = (this.bi + 1) % this.browsers.length;
      this.client.options.puppeteer.executablePath = this.browser;
      this.log.warn("[" + this.label + "] " + why + " avec " + nameOf(old) + " : on essaie " + nameOf(this.browser) + " (" + this.browser + ")");
    } else this.log.warn("[" + this.label + "] " + why + " (un seul navigateur trouve : " + old + ")");
    // apres 2 tours complets sans succes on s'arrete au lieu de boucler : l'utilisateur relance d'un clic
    if (this.fails >= Math.max(2, this.browsers.length * 2)) {
      this.giveUp("Impossible de charger WhatsApp Web (" + why + "). Verifiez la connexion internet et la memoire du serveur, puis cliquez sur le bouton pour reessayer.");
      return;
    }
    this.restart(delay || 5000);
  }

  wire() {
    const c = this.client;
    const tag = "[" + this.label + "] ";
    c.on("qr", (qr) => {
      const first = this.state !== "qr";
      this.set("qr");
      this.note = "";
      if (first) {
        this.log.info(tag + "QR code a scanner (WhatsApp > Appareils connectes > Connecter un appareil). Il est affiche dans le panneau.");
        try { require("qrcode-terminal").generate(qr, { small: true }); } catch (e) { /* ignore */ }
        // QR non scanne apres 3 min : on arrete le navigateur (economie de memoire), un clic le reaffiche
        clearTimeout(this.qrTimer);
        this.qrTimer = setTimeout(() => { if (this.state === "qr") this.disconnect("QR code expire (non scanne). Cliquez pour en afficher un nouveau."); }, QR_VISIBLE_MS);
      }
      require("qrcode").toDataURL(qr, { margin: 1, width: 320 }).then((u) => { this.qrDataUrl = u; }).catch(() => {});
    });
    c.on("loading_screen", (p, m) => { this.progress = p + "% " + m; this.log.info(tag + "chargement WhatsApp Web : " + p + "% " + m); });
    // WhatsApp Web re-emet "authenticated" (puis "ready") a chaque resynchronisation (petite coupure reseau, reveil du telephone...) :
    // quand on est deja connecte, on l'ignore, sinon l'etat clignote sur "Authentifie" et les relances de secours s'enclenchent pour rien.
    c.on("authenticated", () => { if (this.state === "ready") return; clearTimeout(this.qrTimer); this.qrDataUrl = null; this.set("authenticated"); this.log.info(tag + "authentifie."); });
    c.on("auth_failure", (m) => { this.lastError = String(m); this.set("error"); this.log.error(tag + "echec d'authentification : " + m); this.failover("echec d'authentification", 5000); });
    c.on("ready", () => {
      if (this.state === "ready") return;      // 2e "ready" (finalisation de secours puis bibliotheque) : deja traite
      clearTimeout(this.qrTimer);
      this.qrDataUrl = null; this.wasReady = true; this.note = ""; this.lastError = "";
      const wid = c.info && c.info.wid;
      this.account = { number: wid ? wid.user : "", name: (c.info && c.info.pushname) || "" };
      this.set("ready");
      this.log.info(tag + "connecte (" + (this.account.name || "?") + " +" + this.account.number + ", " + ((c.info && c.info.platform) || "?") + ").");
      this.emit("ready");
    });
    c.on("disconnected", (reason) => {
      this.log.error(tag + "deconnecte : " + reason);
      this.emit("lost");
      if (String(reason) === "LOGOUT") {
        // WhatsApp Web se reinitialise TOUT SEUL apres un LOGOUT (profil efface, nouveau QR dans la meme page) :
        // ne surtout pas relancer le navigateur par-dessus (c'etait la cause de la boucle de redemarrages).
        this.qrDataUrl = null;
        if (this.wasReady) {
          // l'appareil a ete deconnecte depuis le telephone : on s'arrete, le QR se redemande d'un clic
          this.wasReady = false; this.account = null;
          setTimeout(() => this.disconnect("Appareil deconnecte depuis le telephone. Cliquez pour afficher un nouveau QR code."), 4000);
        } else {
          // pendant le jumelage : la page affiche un nouveau QR dans quelques secondes
          this.set("starting");
          this.note = "Le telephone a interrompu la connexion : un nouveau QR code arrive, rescannez-le.";
        }
        return;
      }
      this.set("disconnected");
      if (!this.wanted) return;
      if (this.attemptOk) this.restart(15000); else this.failover("deconnecte avant la connexion", 5000);
    });
  }

  // Bouton "Afficher le QR code / Connecter" du panneau.
  connect() {
    if (this.stopped) return false;
    if (["starting", "qr", "authenticated", "ready"].includes(this.state) && this.wanted) return false;   // deja en cours
    this.wanted = true; this.fails = 0; this.lastError = ""; this.note = "";
    this.restart(0);
    return true;
  }

  // Bouton "Arreter" : coupe le navigateur, garde la session enregistree.
  async disconnect(note) {
    this.wanted = false; this.wasReady = false;
    clearTimeout(this.watch); clearTimeout(this.qrTimer); clearTimeout(this.authWatch);
    await this.closeBrowser();
    this.qrDataUrl = null; this.account = null; this.lastError = ""; this.note = note || "";
    this.set("idle");
    this.emit("lost");
  }

  // Bouton "Reinitialiser" : arrete et efface la session enregistree (il faudra rescanner un QR code).
  async reset() {
    await this.disconnect("Session effacee. Cliquez pour afficher un nouveau QR code.");
    try { fs.rmSync(this.dir, { recursive: true, force: true, maxRetries: 4 }); } catch (e) { this.lastError = "impossible d'effacer la session : " + e.message; this.log.error("[" + this.label + "] " + this.lastError); }
    this.log.info("[" + this.label + "] session enregistree effacee.");
  }

  giveUp(msg) {
    this.wanted = false; this.lastError = msg; this.qrDataUrl = null;
    this.log.error("[" + this.label + "] " + msg);
    this.set("error");
    this.closeBrowser();
  }

  // Ferme le navigateur pour de bon (destroy, puis kill si ca traine).
  async closeBrowser() {
    const proc = this.client.pupBrowser && this.client.pupBrowser.process && this.client.pupBrowser.process();
    try { await Promise.race([this.client.destroy(), new Promise((r) => setTimeout(r, 8000))]); } catch (e) { /* ignore */ }
    try { if (proc && proc.exitCode === null) proc.kill("SIGKILL"); } catch (e) { /* ignore */ }
    this.client.lastLoggedOut = false;
  }

  // Les erreurs de la bibliotheque pendant le chargement sont avalees en silence (fonctions exposees a la page) :
  // on les intercepte pour les ecrire dans le journal, sinon un blocage sur "authentifie" est impossible a comprendre.
  instrument() {
    const pg = this.client.pupPage, tag = "[" + this.label + "] ";
    if (!pg || pg.__bw) return;
    pg.__bw = true;
    const seen = new Map();
    const say = (kind, msg) => { const k = kind + msg; if (Date.now() - (seen.get(k) || 0) < 30000) return; seen.set(k, Date.now()); this.log.warn(tag + "WhatsApp Web (" + kind + ") : " + msg); };
    for (const name of ["evaluate", "waitForFunction"]) {
      const orig = pg[name].bind(pg);
      pg[name] = async (...a) => {
        try { return await orig(...a); }
        catch (e) { if (this.state === "starting" || this.state === "authenticated") say(name, String(e && e.message || e).split("\n")[0].slice(0, 300)); throw e; }
      };
    }
    pg.on("pageerror", (e) => { if (this.state === "starting" || this.state === "authenticated") say("erreur de page", String(e && e.message || e).slice(0, 300)); });
  }

  // Finalisation de secours : WhatsApp Web est charge et synchronise mais la bibliotheque n'a jamais dit "pret"
  // (une etape interne echoue en silence, souvent un module renomme par une mise a jour de WhatsApp Web).
  // On refait les memes etapes une a une, en journalisant chacune, et en tolerant les modules manquants non essentiels.
  async forceReady() {
    if (this.forcing || this.state !== "authenticated" || !this.wanted) return;
    this.forcing = true;
    const c = this.client, pg = c.pupPage, tag = "[" + this.label + "] ";
    const fail = (step, e) => { this.log.error(tag + "finalisation de secours, etape « " + step + " » : " + String(e && e.message || e).split("\n")[0].slice(0, 300)); return false; };
    try {
      this.log.warn(tag + "WhatsApp Web est charge mais la bibliotheque n'a pas confirme la connexion : finalisation de secours.");
      const { LoadUtils } = require("whatsapp-web.js/src/util/Injected/Utils");
      const ClientInfo = require("whatsapp-web.js/src/structures/ClientInfo");
      const InterfaceController = require("whatsapp-web.js/src/util/InterfaceController");
      await pg.evaluate(() => {      // require() tolerant : un module introuvable renvoie un faux objet au lieu de tout faire echouer
        if (window.__tolReq) return;
        const mk = () => new Proxy(function () {}, { get: (t, p) => (p === Symbol.toPrimitive ? () => "" : p === "then" ? undefined : mk()), apply: () => mk(), construct: () => mk(), set: () => true });
        const orig = window.require; window.__missing = [];
        window.require = function (n) { try { return orig.apply(this, arguments); } catch (e) { if (window.__missing.indexOf(n) < 0) window.__missing.push(n); return mk(); } };
        window.__tolReq = true;
      });
      if (!(await pg.evaluate(() => typeof window.WWebJS !== "undefined"))) {
        try { await pg.evaluate(LoadUtils); await pg.waitForFunction('typeof window.WWebJS !== "undefined"', { timeout: 20000 }); } catch (e) { return fail("outils du bot", e); }
      }
      let data;
      try {
        data = await pg.evaluate(() => {
          const Conn = window.require("WAWebConnModel").Conn; let wid;
          try { const U = window.require("WAWebUserPrefsMeUser"); wid = (U.getMaybeMePnUser && U.getMaybeMePnUser()) || (U.getMaybeMeLidUser && U.getMaybeMeLidUser()); } catch (e) { /* ignore */ }
          return Object.assign({}, Conn.serialize(), { wid });
        });
      } catch (e) { return fail("informations du compte", e); }
      c.info = new ClientInfo(c, data);
      c.interface = new InterfaceController(c);
      try { await c.attachEventListeners(); } catch (e) { return fail("ecouteurs de messages", e); }
      const missing = await pg.evaluate(() => window.__missing || []).catch(() => []);
      if (missing.length) this.log.warn(tag + "modules WhatsApp Web introuvables (ignores) : " + missing.join(", "));
      const essential = missing.filter((m) => ["WAWebCollections", "WAWebSocketModel", "WAWebConnModel", "WAWebCmd"].includes(m));
      if (essential.length) return fail("modules indispensables", new Error("manquants : " + essential.join(", ") + " (WhatsApp Web a change : mettre a jour whatsapp-web.js)"));
      if (this.state !== "authenticated") return true;
      this.log.info(tag + "finalisation de secours reussie.");
      c.emit("ready");
      return true;
    } catch (e) { return fail("generale", e); }
    finally { this.forcing = false; }
  }

  // Etat de la page quand on est bloque apres le scan : ecrit dans le journal (et visible via "Voir l'ecran du navigateur").
  async diagnose() {
    const tag = "[" + this.label + "] ", pg = this.client.pupPage;
    if (!pg) return;
    try {
      const d = await Promise.race([pg.evaluate(() => ({
        url: location.href, title: document.title, text: (document.body && document.body.innerText || "").replace(/\s+/g, " ").slice(0, 200),
        wwebjs: typeof window.WWebJS !== "undefined",
        socket: (() => { try { const S = window.require("WAWebSocketModel").Socket; return S.state + " / synchronise : " + S.hasSynced; } catch (e) { return "inconnu (" + e.message + ")"; } })(),
      })), new Promise((_, rej) => setTimeout(() => rej(new Error("la page ne repond pas")), 10000))]);
      this.log.warn(tag + "diagnostic apres le scan : connexion " + d.socket + " | outils du bot charges : " + (d.wwebjs ? "oui" : "NON") + " | page : " + d.url + " | texte a l'ecran : \"" + d.text + "\"");
    } catch (e) { this.log.warn(tag + "diagnostic impossible : " + e.message); }
  }

  // Capture d'ecran du navigateur sans ecran (PNG) : pour voir ce que voit WhatsApp Web.
  async screenshot() {
    const pg = this.client.pupPage;
    if (!pg || !this.wanted) throw new Error("Le navigateur n'est pas demarre.");
    return await Promise.race([pg.screenshot({ type: "png" }), new Promise((_, rej) => setTimeout(() => rej(new Error("la page ne repond pas")), 15000))]);
  }

  // Commandes a distance (panneau > "Voir et controler le navigateur") : clic, touche, texte, defilement.
  page() { const pg = this.client.pupPage; if (!pg || !this.wanted) throw new Error("Le navigateur n'est pas demarre."); return pg; }
  async click(x, y) {
    x = Number(x); y = Number(y);
    if (!(x >= 0 && x <= 4000 && y >= 0 && y <= 4000)) throw new Error("Position invalide.");
    await this.page().mouse.click(Math.round(x), Math.round(y));
  }
  async key(k) {
    if (!["Escape", "Enter", "Tab", "Backspace", "ArrowDown", "ArrowUp", "PageDown", "PageUp"].includes(k)) throw new Error("Touche non autorisee.");
    await this.page().keyboard.press(k);
  }
  async type(text) {
    text = String(text || "");
    if (!text || text.length > 200) throw new Error("Texte vide ou trop long (200 caracteres max).");
    await this.page().keyboard.type(text, { delay: 30 });
  }
  async scroll(dy) {
    dy = Math.max(-2000, Math.min(2000, Number(dy) || 0));
    await this.page().mouse.wheel({ deltaY: dy });
  }

  // Verrous laisses par un Chrome tue brutalement : sinon le navigateur croit que le profil est utilise.
  cleanLocks() {
    for (const f of ["SingletonLock", "SingletonCookie", "SingletonSocket"]) { try { fs.rmSync(path.join(this.dir, f), { force: true }); } catch (e) { /* ignore */ } }
  }

  start() {
    if (this.stopped || !this.wanted) return;
    if (!this.browser) { this.lastError = "aucun navigateur trouve"; this.set("error"); this.log.error("[" + this.label + "] aucun navigateur (Chrome, Chromium, Edge...) trouve."); return; }
    this.attemptOk = false;
    this.cleanLocks();
    this.set("starting");
    this.log.info("[" + this.label + "] demarrage de WhatsApp Web avec " + nameOf(this.browser) + " (20 secondes a 2 minutes)...");
    clearTimeout(this.watch);
    // ni QR code ni session apres 4 minutes : ce navigateur ne charge pas WhatsApp Web -> suivant
    this.watch = setTimeout(() => { if (!this.attemptOk && !this.stopped && this.wanted) { this.lastError = "delai depasse"; this.failover("WhatsApp Web ne s'affiche pas (delai depasse)", 1000); } }, START_WAIT_MS + 60000);
    this.instrTimer = setInterval(() => { if (this.client.pupPage) { clearInterval(this.instrTimer); this.instrument(); } }, 300);
    setTimeout(() => clearInterval(this.instrTimer), 60000);
    this.client.initialize().catch((err) => {
      if (!this.wanted || this.stopped) return;      // arret demande pendant le demarrage : pas une erreur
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
      try { await this.closeBrowser(); } catch (e) { /* ignore */ }
      // un seul Chrome a la fois pendant le demarrage : on attend que l'autre compte ait fini de charger
      for (let i = 0; i < 90 && this.wanted && !this.stopped && ALL.some((o) => o !== this && o.wanted && (o.state === "starting" || o.state === "authenticated")); i++) {
        this.note = "En attente : l'autre compte WhatsApp finit de se charger (un seul a la fois).";
        await new Promise((r) => setTimeout(r, 2000));
      }
      if (this.note.startsWith("En attente")) this.note = "";
      this.restarting = false;
      this.start();
    }, delay);
  }

  async stop() {
    this.stopped = true; this.wanted = false; clearTimeout(this.watch); clearTimeout(this.qrTimer);
    await this.closeBrowser();
  }
}

module.exports = { Session, findChrome, findBrowsers };
