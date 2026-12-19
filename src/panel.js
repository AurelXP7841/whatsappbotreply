// Panneau de controle (127.0.0.1 par defaut ; a distance seulement avec mot de passe) : choisir les conversations, ecrire les consignes,
// ajouter des documents, tester, voir le journal. Ce n'est PAS une API publique.
const http = require("http");
const fs = require("fs");
const path = require("path");
const EventEmitter = require("events");
const crypto = require("crypto");
const P = require("./prompt");

const HIDDEN_SERVERS = new Set(["bot", "broadcast", "newsletter"]);


// Le mot de passe EcoleDirecte et les jetons de double authentification ne quittent jamais le serveur.
function redact(cfg) {
  const c = JSON.parse(JSON.stringify(cfg));
  const e = c.tools && c.tools.ecoledirecte;
  if (e) { e.passwordSet = !!e.password; e.password = ""; }
  return c;
}
// Corps recu du panneau : mot de passe vide = on garde l'ancien ; passwordClear = on l'efface.
function keepSecrets(body, current) {
  const cur = (current.tools && current.tools.ecoledirecte) || {};
  body.tools = body.tools || {};
  const e = body.tools.ecoledirecte = body.tools.ecoledirecte || {};
  if (e.passwordClear) e.password = "";
  else if (!e.password) e.password = cur.password || "";
  delete e.passwordClear; delete e.passwordSet;
}

// ---------- Mot de passe du panneau (mode serveur) ----------
// Active si BOT_PANEL_PASSWORD est defini (ou ctx.password). Cookie signe (HMAC), 30 jours, anti force brute par IP.
const LOGIN_HTML = `<!doctype html><html lang="fr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>bot-reply</title>
<style>body{font-family:system-ui,sans-serif;background:#0f1419;color:#e6e6e6;display:flex;min-height:100vh;align-items:center;justify-content:center;margin:0}
form{background:#1a212b;padding:28px;border-radius:12px;width:min(340px,90vw);box-shadow:0 4px 24px #0006}h1{font-size:20px;margin:0 0 16px}
input,button{width:100%;box-sizing:border-box;padding:11px;border-radius:8px;border:1px solid #33404f;font-size:16px;margin-top:10px}
input{background:#0f1419;color:inherit}button{background:#25d366;color:#04210f;border:0;font-weight:600;cursor:pointer}#e{color:#ff7b72;min-height:20px;margin-top:10px;font-size:14px}</style></head>
<body><form id="f"><h1>bot-reply</h1><input id="p" type="password" placeholder="Mot de passe" autofocus autocomplete="current-password"><button>Entrer</button><div id="e"></div></form>
<script>f.onsubmit=async(ev)=>{ev.preventDefault();e.textContent="";const r=await fetch("/login",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({password:p.value})});
if(r.ok)location.href="/";else{const j=await r.json().catch(()=>({}));e.textContent=j.error||"Erreur";p.select();}};</script></body></html>`;

function makeAuth(password, file) {
  let rec = null;
  if (file) { try { const j = JSON.parse(fs.readFileSync(file, "utf8")); if (j.salt && j.hash) rec = { salt: Buffer.from(j.salt, "hex"), hash: Buffer.from(j.hash, "hex") }; } catch (e) { /* pas de fichier */ } }
  if (!rec && !password) return null;
  const derive = (pw, salt) => crypto.scryptSync(String(pw), salt, 32);
  if (!rec) { const salt = crypto.createHash("sha256").update("bot-reply-salt").digest().subarray(0, 16); rec = { salt, hash: derive(password, salt) }; }
  const keyOf = () => crypto.createHash("sha256").update(Buffer.concat([Buffer.from("bot-reply-panel"), rec.hash])).digest();
  let key = keyOf();
  let dflt = null;
  const same = (a, b) => { const x = crypto.createHash("sha256").update(String(a)).digest(), y = crypto.createHash("sha256").update(String(b)).digest(); return crypto.timingSafeEqual(x, y); };
  const sign = (t) => crypto.createHmac("sha256", key).update(String(t)).digest("hex");
  const fails = new Map();   // ip -> { n, until }
  return {
    check: (pw) => crypto.timingSafeEqual(derive(pw, rec.salt), rec.hash),
    isDefault: () => { if (dflt === null) dflt = crypto.timingSafeEqual(derive("azerty123", rec.salt), rec.hash); return dflt; },
    token: () => { const t = Date.now() + 30 * 864e5; return t + "." + sign(t); },
    valid: (cookieHeader) => {
      const m = /(?:^|;\s*)br_sess=([0-9]+)\.([0-9a-f]{64})/.exec(cookieHeader || "");
      if (!m || Number(m[1]) < Date.now()) return false;
      return same(m[2], sign(m[1]));
    },
    // nouveau mot de passe : enregistre (hash scrypt) dans data/panel-auth.json, prioritaire sur BOT_PANEL_PASSWORD ; les anciens cookies deviennent invalides
    setPassword: (pw) => {
      const salt = crypto.randomBytes(16);
      rec = { salt, hash: derive(pw, salt) };
      if (file) { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify({ salt: salt.toString("hex"), hash: rec.hash.toString("hex") }), { mode: 0o600 }); }
      key = keyOf(); dflt = false;
    },
    locked: (ip) => { const f = fails.get(ip); return f && f.until > Date.now() ? Math.ceil((f.until - Date.now()) / 60000) : 0; },
    fail: (ip) => { const f = fails.get(ip) || { n: 0, until: 0 }; f.n++; if (f.n >= 5) { f.until = Date.now() + 15 * 60000; f.n = 0; } fails.set(ip, f); },
    ok: (ip) => fails.delete(ip),
  };
}

function startPanel(ctx) {
  const { cfgMod, log, docs, responder } = ctx;
  const ee = new EventEmitter();
  const port = cfgMod.get().panel.port;
  const auth = makeAuth(ctx.password !== undefined ? ctx.password : process.env.BOT_PANEL_PASSWORD, path.join(cfgMod.paths.data, "panel-auth.json"));
  const bindHost = ctx.host || process.env.BOT_PANEL_HOST || (auth ? "0.0.0.0" : "127.0.0.1");
  if (!auth && bindHost !== "127.0.0.1") throw new Error("Panneau accessible a distance sans mot de passe : refuse (definissez BOT_PANEL_PASSWORD).");
  ctx.auth = auth;
  let chatsCache = { at: 0, list: [] };
  const system = ctx.system || require("./system").create(Object.assign({
    cfgMod, log, getSessions: ctx.getSessions, getBrain: ctx.getBrain, restart: ctx.restart, findBrowsers: ctx.findBrowsers,
  }, ctx.systemOpts));

  const sendJson = (res, status, obj) => {
    res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
    res.end(JSON.stringify(obj));
  };
  const fail = (res, status, msg) => sendJson(res, status, { error: msg });

  function readBody(req, limit) {
    return new Promise((resolve, reject) => {
      let size = 0;
      const chunks = [];
      req.on("data", (c) => {
        size += c.length;
        if (size > limit) { reject(Object.assign(new Error("Requete trop grosse"), { status: 413 })); req.destroy(); return; }
        chunks.push(c);
      });
      req.on("end", () => {
        try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {}); }
        catch (e) { reject(Object.assign(new Error("JSON invalide"), { status: 400 })); }
      });
      req.on("error", reject);
    });
  }

  // Protection : seul ce PC, et seulement notre propre page (pas un autre site ouvert dans le navigateur)
  function allowed(req) {
    if (auth) {   // mode serveur : le mot de passe protege ; on exige seulement que l'origine soit la meme que le site
      const origin = req.headers.origin;
      if (origin && !/^https?:\/\//.test(origin)) return false;
      if (origin && origin.replace(/^https?:\/\//, "").toLowerCase() !== String(req.headers.host || "").toLowerCase()) return false;
      if (req.method !== "GET" && !String(req.headers["content-type"] || "").startsWith("application/json")) return false;
      return true;
    }
    const okHosts = ["127.0.0.1:" + port, "localhost:" + port];
    if (!okHosts.includes(String(req.headers.host || "").toLowerCase())) return false;
    const origin = req.headers.origin;
    if (origin && !okHosts.map((h) => "http://" + h).includes(origin)) return false;
    if (req.method !== "GET" && !String(req.headers["content-type"] || "").startsWith("application/json")) return false;
    return true;
  }

  async function listChats(force) {
    const bizSession = ctx.getBizSession();
    if (bizSession.state !== "ready") throw Object.assign(new Error("Le compte WhatsApp Business n'est pas encore connecte."), { status: 503 });
    if (!force && Date.now() - chatsCache.at < 60000 && chatsCache.list.length) return chatsCache.list;
    const chats = await ctx.getBizClient().getChats();
    const list = chats
      .filter((c) => !HIDDEN_SERVERS.has(c.id.server) && c.id._serialized !== "status@broadcast")
      .map((c) => ({
        id: c.id._serialized,
        name: c.name || c.id.user,
        kind: c.isGroup ? "group" : "contact",
        ts: c.timestamp || 0,
      }))
      .sort((a, b) => b.ts - a.ts)
      .slice(0, 600);
    chatsCache = { at: Date.now(), list };
    return list;
  }

  function status() {
    const brain = ctx.getBrain();
    const cfg = cfgMod.get();
    return {
      now: Date.now(),
      enabled: cfg.enabled,
      version: require("../package.json").version,
      passwordMode: !!auth, defaultPassword: !!(auth && auth.isDefault()),
      sessions: ctx.getSessions().filter((s) => !(s.name === "perso" && cfg.metaAI.source === "business" && s.state === "idle")).map((s) => ({
        name: s.name, label: s.label, state: s.state, qr: s.state === "qr" ? s.qrDataUrl : null, account: s.account, error: s.lastError, browser: s.browser || "",
        note: s.note || "", progress: s.progress || "", since: s.since || 0, saved: typeof s.hasSaved === "function" ? !!s.hasSaved() : false,
      })),
      meta: {
        usable: !!(brain.engine && brain.engine.isUsable()),
        where: brain.where,
        note: brain.note,
        source: cfg.metaAI.source,
      },
      stats: responder.status(),
      ed: ctx.ed && ctx.ed.isConfigured() ? ctx.ed.status() : null,
      targets: cfg.targets.filter((t) => t.enabled).length,
    };
  }

  async function handleApi(req, res, url) {
    const p = url.pathname;
    const m = req.method;

    if (m === "POST" && p === "/api/password") {
      if (!ctx.auth) return fail(res, 400, "Pas de mot de passe en mode local.");
      const body = await readBody(req, 2000);
      const ip = req.socket.remoteAddress || "?";
      if (ctx.auth.locked(ip)) return fail(res, 429, "Trop d'essais, reessayez plus tard.");
      if (!ctx.auth.check(String(body.current || ""))) { ctx.auth.fail(ip); return fail(res, 401, "Mot de passe actuel incorrect."); }
      const np = String(body.next || "");
      if (np.length < 8) return fail(res, 400, "Au moins 8 caracteres.");
      if (np.length > 200) return fail(res, 400, "Trop long.");
      ctx.auth.setPassword(np);
      log.info("[panneau] mot de passe modifie depuis " + ip);
      res.writeHead(200, { "Content-Type": "application/json", "Set-Cookie": "br_sess=" + ctx.auth.token() + "; HttpOnly; SameSite=Strict; Path=/; Max-Age=2592000" });
      return res.end("{}");
    }

    // Maintenance (Reglages > Serveur et mises a jour) : equivalent des commandes "bot-reply ..."
    if (p.startsWith("/api/system")) {
      if (m === "GET" && p === "/api/system") return sendJson(res, 200, await system.info());
      if (m === "GET" && p === "/api/system/latest") return sendJson(res, 200, await system.latest());
      if (m === "GET" && p === "/api/system/updatelog") return sendJson(res, 200, { text: system.updateLog() });
      if (m === "GET" && p === "/api/system/diag") return sendJson(res, 200, { text: await system.diag() });
      if (m === "POST" && p === "/api/system/action") {
        const body = await readBody(req, 2000);
        return sendJson(res, 200, await system.act(String(body.action || "")));
      }
      return fail(res, 404, "Route inconnue");
    }
    {
      const sm = /^\/api\/session\/([a-z]+)\/screenshot$/.exec(p);
      if (sm && m === "GET") {
        const s = ctx.getSessions().find((x) => x.name === sm[1]);
        if (!s || typeof s.screenshot !== "function") return fail(res, 404, "Compte inconnu");
        try {
          const png = await s.screenshot();
          res.writeHead(200, { "Content-Type": "image/png", "Cache-Control": "no-store" });
          return res.end(png);
        } catch (e) { return fail(res, 503, e.message); }
      }
    }
    {
      const rm = /^\/api\/session\/([a-z]+)\/remote\/(click|key|type|scroll)$/.exec(p);
      if (rm) {
        if (m !== "POST") return fail(res, 405, "Methode non autorisee");
        const s = ctx.getSessions().find((x) => x.name === rm[1]);
        if (!s || typeof s[rm[2]] !== "function") return fail(res, 404, "Compte inconnu");
        const body = await readBody(req, 5000);
        try {
          if (rm[2] === "click") await s.click(body.x, body.y);
          else if (rm[2] === "key") await s.key(String(body.key || ""));
          else if (rm[2] === "type") await s.type(body.text);
          else await s.scroll(body.dy);
        } catch (e) { return fail(res, 400, e.message); }
        return sendJson(res, 200, { ok: true });
      }
    }
    // Connexion WhatsApp a la demande : afficher le QR code (connect), arreter (disconnect), effacer la session (reset)
    {
      const mm = /^\/api\/session\/([a-z]+)\/(connect|disconnect|reset)$/.exec(p);
      if (mm) {
        if (m !== "POST") return fail(res, 405, "Methode non autorisee");
        const s = ctx.getSessions().find((x) => x.name === mm[1]);
        if (!s || typeof s[mm[2]] !== "function") return fail(res, 404, "Compte inconnu");
        log.info("[panneau] " + s.label + " : " + ({ connect: "connexion / QR code demandes", disconnect: "arret demande", reset: "effacement de la session demande" })[mm[2]]);
        if (mm[2] === "connect") s.connect(); else await s[mm[2]]();
        return sendJson(res, 200, status());
      }
    }
    if (m === "GET" && p === "/api/status") return sendJson(res, 200, status());
    if (m === "GET" && p === "/api/config") return sendJson(res, 200, redact(cfgMod.get()));
    if (m === "POST" && p === "/api/config") {
      const body = await readBody(req, 2e6);
      const clearing = !!(body.tools && body.tools.ecoledirecte && body.tools.ecoledirecte.passwordClear);
      keepSecrets(body, cfgMod.get());
      const saved = cfgMod.update(body);
      if (clearing && ctx.ed) ctx.ed.clearState();      // mot de passe efface : on oublie aussi jetons, reponses 2FA et copie
      log.info("Configuration enregistree depuis le panneau (" + saved.targets.length + " conversation(s) selectionnee(s)).");
      return sendJson(res, 200, redact(saved));
    }

    // EcoleDirecte : connexion et question de securite (2FA) depuis la page
    if (p.startsWith("/api/ed")) {
      if (!ctx.ed) return fail(res, 404, "EcoleDirecte indisponible");
      if (m === "GET" && p === "/api/ed") return sendJson(res, 200, ctx.ed.status());
      if (m === "POST" && p === "/api/ed/connect") return sendJson(res, 200, await ctx.ed.connect());
      if (m === "POST" && p === "/api/ed/2fa") {
        const body = await readBody(req, 1e4);
        try { return sendJson(res, 200, await ctx.ed.answer(Number(body.index))); }
        catch (e) { return sendJson(res, 400, { error: e.message, status: ctx.ed.status() }); }
      }
      if (m === "DELETE" && p.startsWith("/api/ed/answers/")) { ctx.ed.removeAnswer(Number(p.slice("/api/ed/answers/".length))); return sendJson(res, 200, ctx.ed.status()); }
      if (m === "DELETE" && p === "/api/ed/state") { ctx.ed.clearState(); log.info("EcoleDirecte : jetons, reponses 2FA et copie effaces depuis le panneau."); return sendJson(res, 200, ctx.ed.status()); }
      return fail(res, 404, "Route inconnue");
    }

    // Carnet de notes : le proprietaire peut voir et effacer (les personnes peuvent aussi le faire en ecrivant au bot)
    if (m === "GET" && p === "/api/memory") return sendJson(res, 200, ctx.memory ? ctx.memory.all() : []);
    if (m === "DELETE" && p === "/api/memory") { if (ctx.memory) { ctx.memory.clearAll(); log.info("Carnet de notes entierement efface depuis le panneau."); } return sendJson(res, 200, []); }
    if (m === "DELETE" && p.startsWith("/api/memory/")) {
      if (ctx.memory) { ctx.memory.forget(decodeURIComponent(p.slice("/api/memory/".length))); log.info("Notes d'une personne effacees depuis le panneau."); }
      return sendJson(res, 200, ctx.memory ? ctx.memory.all() : []);
    }

    if (m === "GET" && p === "/api/chats") return sendJson(res, 200, await listChats(url.searchParams.get("refresh") === "1"));

    if (m === "POST" && p === "/api/add-number") {
      const body = await readBody(req, 1e4);
      const number = String(body.number || "").replace(/\D/g, "");
      if (number.length < 6) return fail(res, 400, "Numero invalide (format international sans +, ex : 33612345678).");
      if (ctx.getBizSession().state !== "ready") return fail(res, 503, "Le compte WhatsApp Business n'est pas encore connecte.");
      const client = ctx.getBizClient();
      const r = await client.getNumberId(number);
      if (!r) return fail(res, 404, "Ce numero n'a pas de compte WhatsApp.");
      let name = number;
      try { const c = await client.getContactById(r._serialized); name = c.name || c.pushname || number; } catch (e) { /* ignore */ }
      const cfg = JSON.parse(JSON.stringify(cfgMod.get()));
      if (!cfg.targets.some((t) => t.id === r._serialized)) cfg.targets.push({ id: r._serialized, name, kind: "contact", enabled: true });
      return sendJson(res, 200, cfgMod.update(cfg));
    }

    if (m === "GET" && p === "/api/docs") return sendJson(res, 200, await docs.list());
    if (m === "POST" && p === "/api/docs") {
      const body = await readBody(req, 25e6);
      if (!body.name || !body.data) return fail(res, 400, "Fichier manquant.");
      const saved = await docs.save(body.name, Buffer.from(String(body.data), "base64"));
      log.info("Document ajoute : " + saved);
      return sendJson(res, 200, await docs.list());
    }
    if (m === "DELETE" && p.startsWith("/api/docs/")) {
      const name = decodeURIComponent(p.slice("/api/docs/".length));
      docs.remove(name);
      log.info("Document supprime : " + name);
      return sendJson(res, 200, await docs.list());
    }

    if (m === "POST" && p === "/api/test") {
      const body = await readBody(req, 5e5);
      if (!String(body.message || "").trim()) return fail(res, 400, "Ecrivez un message de test.");
      return sendJson(res, 200, await responder.dryRun(body));
    }

    if (m === "POST" && p === "/api/generate") {
      const body = await readBody(req, 5e5);
      const brain = ctx.getBrain();
      if (!brain.engine || !brain.engine.isUsable()) return fail(res, 503, "Meta AI n'est pas pret (voir l'onglet Accueil).");
      const list = await docs.list();
      const prompt = P.buildGeneratorPrompt({
        description: body.description,
        current: body.current,
        docNames: list.filter((d) => !d.error).map((d) => d.name),
        mode: body.mode,
        botName: cfgMod.get().botName,
        personality: cfgMod.get().personality,
      });
      const text = P.cleanGenerated(await brain.engine.ask(prompt));
      if (!text) return fail(res, 502, "Meta AI a renvoye un texte vide.");
      return sendJson(res, 200, { text });
    }

    if (m === "GET" && p === "/api/logs") {
      return sendJson(res, 200, log.recent(Number(url.searchParams.get("since")) || 0));
    }

    return fail(res, 404, "Route inconnue");
  }

  const server = http.createServer(async (req, res) => {
    try {
      if (!allowed(req)) { res.writeHead(403); return res.end("Acces refuse"); }
      const url = new URL(req.url, "http://127.0.0.1");
      if (auth) {
        const ip = req.socket.remoteAddress || "?";
        if (req.method === "POST" && url.pathname === "/login") {
          const wait = auth.locked(ip);
          if (wait) return fail(res, 429, "Trop d'essais. Reessayez dans " + wait + " min.");
          const body = await readBody(req, 2000);
          await new Promise((r) => setTimeout(r, 600));
          if (!auth.check(body.password || "")) { auth.fail(ip); log.warn("[panneau] mot de passe incorrect depuis " + ip); return fail(res, 401, "Mot de passe incorrect."); }
          auth.ok(ip); log.info("[panneau] connexion reussie depuis " + ip);
          const secure = String(req.headers["x-forwarded-proto"] || "") === "https" ? "; Secure" : "";
          res.writeHead(200, { "Content-Type": "application/json", "Set-Cookie": "br_sess=" + auth.token() + "; HttpOnly; SameSite=Strict; Path=/; Max-Age=2592000" + secure });
          return res.end("{}");
        }
        if (url.pathname === "/logout") { res.writeHead(302, { "Set-Cookie": "br_sess=; Max-Age=0; Path=/", Location: "/" }); return res.end(); }
        if (!auth.valid(req.headers.cookie)) {
          if (url.pathname.startsWith("/api/")) return fail(res, 401, "Connexion requise");
          res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
          return res.end(LOGIN_HTML);
        }
      }
      if (url.pathname.startsWith("/api/")) return await handleApi(req, res, url);
      if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/index.html")) {
        const html = fs.readFileSync(path.join(cfgMod.paths.panel, "index.html"));
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
        return res.end(html);
      }
      res.writeHead(404);
      res.end("Introuvable");
    } catch (e) {
      const status = e.status || 500;
      if (status >= 500) log.error("[panneau] " + (e && e.message || e));
      if (!res.headersSent) fail(res, status, e.message || "Erreur");
      else res.end();
    }
  });

  server.on("error", (err) => {
    if (err.code === "EADDRINUSE") ee.emit("port-busy", port);
    else log.error("Erreur du panneau : " + err.message);
  });
  server.listen(port, bindHost, () => ee.emit("listening", port));
  ee.auth = !!auth; ee.host = bindHost;
  ee.server = server;
  return ee;
}

module.exports = { startPanel };
