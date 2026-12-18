// Client EcoleDirecte (API NON officielle) : lit UNIQUEMENT le cahier de texte, en texte.
// - Connexion + question de securite (2FA) geres depuis le panneau web.
// - Memorise (data/ecoledirecte.json) : jeton 2FA, reponses aux questions deja vues, derniere copie du cahier de texte.
// - Session expiree -> reconnexion automatique (et re-reponse automatique aux questions deja connues).
// - Si EcoleDirecte est injoignable -> on renvoie la derniere copie reussie, datee.
// Le mot de passe ne va jamais dans les journaux.
const fs = require("fs");
const path = require("path");
const { stripTags } = require("./search");
const { norm } = require("./docs");

const API = "https://api.ecoledirecte.com";
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36";
const TTL = 5 * 60 * 1000;          // copie recente : pas de nouvel appel
const LOCK_MS = 30 * 60 * 1000;     // identifiants refuses : pause (evite de bloquer le compte)
const PENDING_MS = 10 * 60 * 1000;  // question inconnue en attente : on ne relance pas la connexion en boucle
const MAX_CACHE = 60;
const MSG_2FA = "question de sécurité à valider dans le panneau (Réglages > EcoleDirecte)";

class EDError extends Error { constructor(kind, msg) { super(msg); this.kind = kind; } }

function b64text(s) {
  if (!s) return "";
  try {
    const html = Buffer.from(String(s), "base64").toString("utf8").replace(/<(br|\/p|\/li|\/div|\/tr)\b[^>]*>/gi, "\n");
    return stripTags(html.replace(/\n/g, "\u0001")).replace(/\u0001\s*/g, "\n").trim();
  } catch (e) { return ""; }
}
const dayLabel = (iso) => { try { return new Intl.DateTimeFormat("fr-FR", { weekday: "long", day: "numeric", month: "long", timeZone: "UTC" }).format(new Date(iso + "T12:00:00Z")); } catch (e) { return iso; } };

class EcoleDirecte {
  // opts : { getCfg() -> config complete, log, stateFile (optionnel), fetchImpl (tests), now() }
  constructor(opts) {
    this.getCfg = opts.getCfg;
    this.log = opts.log;
    this.stateFile = opts.stateFile || null;
    this.fetch = opts.fetchImpl || ((...a) => fetch(...a));
    this.now = opts.now || (() => Date.now());
    this.token = null; this.student = null; this.gtk = null;
    this.pending = null;                 // { question, choices:[{raw,label}], at } : question 2FA qui attend une reponse
    this.inflight = null;
    this.blockedUntil = 0; this.lastLogin = 0; this.lastError = ""; this.sig = undefined;
    this.state = { user: "", fa: [], qa: [], cache: {}, lastOkAt: 0 };
    this.loadState();
  }

  // ---------- etat memorise ----------
  loadState() {
    if (!this.stateFile) return;
    try {
      if (fs.existsSync(this.stateFile)) {
        const j = JSON.parse(fs.readFileSync(this.stateFile, "utf8").replace(/^\uFEFF/, ""));
        this.state = {
          user: String(j.user || ""),
          fa: Array.isArray(j.fa) ? j.fa.filter((x) => x && x.cn && x.cv).slice(0, 5) : [],
          qa: Array.isArray(j.qa) ? j.qa.filter((x) => x && x.question && x.raw).slice(0, 200) : [],
          cache: j.cache && typeof j.cache === "object" ? j.cache : {},
          lastOkAt: Number(j.lastOkAt) || 0,
        };
      }
    } catch (e) { this.log.warn("ecoledirecte.json illisible, on repart de zero : " + e.message); }
  }
  saveState() {
    if (!this.stateFile) return;
    try {
      const keys = Object.keys(this.state.cache);
      if (keys.length > MAX_CACHE) keys.sort((a, b) => this.state.cache[a].at - this.state.cache[b].at).slice(0, keys.length - MAX_CACHE).forEach((k) => delete this.state.cache[k]);
      fs.mkdirSync(path.dirname(this.stateFile), { recursive: true });
      const tmp = this.stateFile + ".tmp";
      fs.writeFileSync(tmp, JSON.stringify(this.state, null, 2), "utf8");
      fs.renameSync(tmp, this.stateFile);
    } catch (e) { this.log.warn("ecoledirecte.json : ecriture impossible : " + e.message); }
  }
  clearState() {
    this.state = { user: this.conf().username || "", fa: [], qa: [], cache: {}, lastOkAt: 0 };
    this.token = null; this.student = null; this.pending = null; this.blockedUntil = 0;
    this.saveState();
  }
  removeAnswer(i) { if (this.state.qa[i]) { this.state.qa.splice(i, 1); this.saveState(); } }

  conf() { return (this.getCfg().tools || {}).ecoledirecte || {}; }
  isConfigured() { const c = this.conf(); return !!(c.enabled && c.username && c.password); }

  // Identifiants changes dans le panneau : on repart proprement (et on oublie les jetons d'un autre compte).
  syncCreds() {
    const c = this.conf();
    const sig = (c.username || "") + "\u0000" + (c.password || "");
    if (this.sig !== undefined && this.sig !== sig) {
      this.token = null; this.student = null; this.pending = null; this.blockedUntil = 0; this.lastLogin = 0; this.lastError = "";
    }
    this.sig = sig;
    if (c.username && this.state.user && this.state.user !== c.username) {
      this.state = { user: c.username, fa: [], qa: [], cache: {}, lastOkAt: 0 };
      this.saveState();
    } else if (c.username && this.state.user !== c.username) { this.state.user = c.username; this.saveState(); }
  }

  // ---------- reseau ----------
  async request(pathname, data, token) {
    const c = this.conf();
    const url = API + pathname + (pathname.includes("?") ? "&" : "?") + "v=" + (c.apiVersion || "4.75.0");
    const headers = { "User-Agent": UA, "Content-Type": "application/x-www-form-urlencoded", Origin: "https://www.ecoledirecte.com", Referer: "https://www.ecoledirecte.com/" };
    if (token) headers["X-Token"] = token;
    if (this.gtk) { headers["X-GTK"] = this.gtk.value; headers.Cookie = this.gtk.cookie; }
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 10000);
    try {
      const res = await this.fetch(url, { method: "POST", headers, body: "data=" + JSON.stringify(data === undefined ? {} : data), signal: ctl.signal });
      let json = null;
      try { json = await res.json(); } catch (e) { throw new EDError("net", "reponse illisible (HTTP " + res.status + ")"); }
      const nt = res.headers && res.headers.get && res.headers.get("x-token");
      if (nt) this.token = nt;
      return json;
    } catch (e) {
      if (e instanceof EDError) throw e;
      this.log.warn("[EcoleDirecte] requete echouee : " + (e && (e.cause && e.cause.code || e.name + " " + e.message)));
      throw new EDError("net", "EcoleDirecte injoignable");
    } finally { clearTimeout(timer); }
  }

  async fetchGtk() {
    const c = this.conf();
    const res = await this.fetch(API + "/v3/login.awp?gtk=1&v=" + (c.apiVersion || "4.75.0"), { method: "GET", headers: { "User-Agent": UA } });
    const raw = res.headers.getSetCookie ? res.headers.getSetCookie() : [res.headers.get("set-cookie")].filter(Boolean);
    const pairs = raw.map((x) => String(x).split(";")[0].trim()).filter(Boolean);
    const g = pairs.find((x) => /^GTK=/i.test(x));
    this.gtk = g ? { value: g.split("=").slice(1).join("="), cookie: pairs.join("; ") } : null;
  }

  // ---------- connexion ----------
  ensureSession(force) {
    this.syncCreds();
    if (!force && this.token && this.student) return Promise.resolve();
    if (!this.inflight) this.inflight = this._login(!!force).finally(() => { this.inflight = null; });
    return this.inflight;
  }

  async _login(force) {
    const c = this.conf();
    if (force) { this.blockedUntil = 0; this.lastLogin = 0; this.pending = null; }
    if (this.now() < this.blockedUntil) throw new EDError("locked", "connexion suspendue apres un echec (identifiants ?)");
    if (!force && this.pending && this.now() - this.pending.at < PENDING_MS) throw new EDError("2fa", MSG_2FA);
    if (this.now() - this.lastLogin < 5000) throw new EDError("net", "trop de connexions rapprochees");   // apres un echec seulement
    this.lastLogin = 0;
    this.token = null; this.student = null;
    try { await this.fetchGtk(); } catch (e) { this.gtk = null; }

    for (let attempt = 0; attempt < 2; attempt++) {
      const body = { identifiant: encodeURIComponent(c.username), motdepasse: encodeURIComponent(c.password), isReLogin: false, uuid: "", fa: this.state.fa };
      const j = await this.request("/v3/login.awp", body);
      if (j.code === 250) {                                        // question de securite demandee
        this.token = j.token || this.token;
        this.state.fa = [];                                        // jeton absent ou expire
        if (attempt === 0 && await this.autoTwoFactor()) continue;  // reponse deja memorisee : on reessaie une fois
        this.lastLogin = this.now();
        throw new EDError("2fa", MSG_2FA);
      }
      if ((j.code === 520 || j.code === 525) && attempt === 0) {   // jeton/cookie expire ou invalide : on repart de zero une fois
        this.state.fa = []; this.token = null;
        try { await this.fetchGtk(); } catch (e) { this.gtk = null; }
        continue;
      }
      if (j.code !== 200) {
        this.lastLogin = this.now();
        const detail = "code " + j.code + (j.message ? " : " + String(j.message).slice(0, 160) : "");
        this.log.warn("[EcoleDirecte] connexion refusee (" + detail + ", version API " + (c.apiVersion || "4.75.0") + ")");
        if (j.code === 517) throw new EDError("version", "version de l'API obsolete (" + detail + ") : changez la version dans Reglages > EcoleDirecte");
        if (j.code === 505 || j.code === 74) this.blockedUntil = this.now() + LOCK_MS;
        throw new EDError("auth", "connexion refusee (" + detail + ")");
      }
      this.token = j.token || this.token;
      const acc = j.data && j.data.accounts && j.data.accounts[0];
      if (!acc || !this.token) throw new EDError("auth", "compte introuvable");
      let kids = [];
      if (acc.typeCompte === "E") kids = [{ id: acc.id, prenom: acc.prenom }];
      else kids = ((acc.profile && acc.profile.eleves) || []).map((e) => ({ id: e.id, prenom: e.prenom }));
      const kid = kids.find((k) => String(k.id) === String(c.studentId)) || kids[0];
      if (!kid) throw new EDError("auth", "aucun eleve sur ce compte");
      this.student = kid; this.pending = null; this.lastError = "";
      this.state.lastOkAt = this.now(); this.saveState();
      return;
    }
    throw new EDError("2fa", MSG_2FA);
  }

  async fetchQuestion() {
    const q = await this.request("/v3/connexion/doubleauth.awp?verbe=get", {}, this.token);
    if (q.code !== 200 || !q.data) throw new EDError("api", "question de securite indisponible (code " + q.code + ")");
    return { question: b64text(q.data.question), choices: (q.data.propositions || []).map((p) => ({ raw: p, label: b64text(p) })) };
  }
  async postAnswer(raw) {
    const r = await this.request("/v3/connexion/doubleauth.awp?verbe=post", { choix: raw }, this.token);
    if (r.code !== 200 || !r.data || !r.data.cn) throw new EDError("auth", "mauvaise reponse a la question de securite (code " + r.code + ")");
    return [{ cn: r.data.cn, cv: r.data.cv }];
  }

  // Question deja vue ? On y repond toute seule. Sinon elle attend dans le panneau.
  async autoTwoFactor() {
    let q = await this.fetchQuestion();
    const hit = this.state.qa.find((e) => norm(e.question) === norm(q.question) && q.choices.some((c) => c.raw === e.raw || norm(c.label) === norm(e.label)));
    if (hit) {
      const ch = q.choices.find((c) => c.raw === hit.raw) || q.choices.find((c) => norm(c.label) === norm(hit.label));
      try {
        this.state.fa = await this.postAnswer(ch.raw);
        this.saveState();
        this.log.info("[EcoleDirecte] question de securite validee avec la reponse memorisee");
        return true;
      } catch (e) {
        this.state.qa = this.state.qa.filter((x) => x !== hit);   // reponse refusee : on ne la rejoue pas
        this.saveState();
        this.log.warn("[EcoleDirecte] la reponse memorisee a ete refusee : elle est oubliee");
        try { q = await this.fetchQuestion(); } catch (e2) { /* on garde la question precedente */ }
      }
    }
    this.pending = { question: q.question, choices: q.choices, at: this.now() };
    this.log.warn("[EcoleDirecte] nouvelle question de securite : repondez-y dans le panneau (Reglages)");
    return false;
  }

  // Appele par le panneau : bouton "Se connecter"
  async connect() {
    try { await this.ensureSession(true); }
    catch (e) { this.lastError = this.reason(e); }
    return this.status();
  }
  // Appele par le panneau : l'utilisateur choisit la reponse a la question de securite
  async answer(index) {
    this.syncCreds();
    const p = this.pending;
    if (!p) throw new EDError("api", "Aucune question en attente : cliquez sur « Se connecter ».");
    const ch = p.choices[index];
    if (!ch) throw new EDError("api", "Choix invalide.");
    let fa;
    try { fa = await this.postAnswer(ch.raw); }
    catch (e) {
      try { const q = await this.fetchQuestion(); this.pending = { question: q.question, choices: q.choices, at: this.now() }; } catch (e2) { this.pending = null; }
      throw e;
    }
    const i = this.state.qa.findIndex((x) => norm(x.question) === norm(p.question));
    const entry = { question: p.question, raw: ch.raw, label: ch.label };
    if (i >= 0) this.state.qa[i] = entry; else this.state.qa.push(entry);
    this.state.fa = fa; this.pending = null; this.saveState();
    try { await this.ensureSession(true); }
    catch (e) { this.lastError = this.reason(e); }
    return this.status();
  }

  reason(e) {
    if (e.kind === "auth" || e.kind === "version" || e.kind === "api") return String(e.message).slice(0, 220);
    return ({ "2fa": "question de sécurité à valider dans le panneau", locked: "connexion suspendue 30 min (identifiants refusés)", net: "EcoleDirecte injoignable" })[e.kind] || String(e.message).slice(0, 220);
  }

  status() {
    this.syncCreds();
    const caches = Object.values(this.state.cache).map((x) => x.at);
    return {
      configured: this.isConfigured(),
      connected: !!(this.token && this.student),
      student: this.student ? this.student.prenom : "",
      lastOkAt: this.state.lastOkAt,
      lastError: this.lastError,
      blockedUntil: this.now() < this.blockedUntil ? this.blockedUntil : 0,
      hasToken: this.state.fa.length > 0,
      cachedAt: caches.length ? Math.max(...caches) : 0,
      pending: this.pending ? { question: this.pending.question, choices: this.pending.choices.map((c) => c.label) } : null,
      answers: this.state.qa.map((x) => ({ question: x.question, label: x.label })),
    };
  }

  // ---------- donnees ----------
  async call(pathname) {
    for (let attempt = 0; attempt < 2; attempt++) {
      await this.ensureSession(false);
      const j = await this.request(pathname.replace("{id}", this.student.id), {}, this.token);
      if (j.code === 200) { this.state.lastOkAt = this.now(); return j.data; }
      if ((j.code === 520 || j.code === 525) && attempt === 0) { this.token = null; this.student = null; continue; }   // session expiree : reconnexion auto
      throw new EDError("api", "reponse inattendue (code " + j.code + (j.message ? " : " + String(j.message).slice(0, 120) : "") + ")");
    }
    throw new EDError("api", "echec");
  }

  remember(key, text) { this.state.cache[key] = { at: this.now(), text }; this.saveState(); }

  async day(date) {
    const d = await this.call("/v3/Eleves/{id}/cahierdetexte/" + date + ".awp?verbe=get");
    const lines = [];
    for (const m of (d && d.matieres) || []) {
      const todo = m.aFaire ? b64text(m.aFaire.contenu) : "";
      const seance = m.contenuDeSeance ? b64text(m.contenuDeSeance.contenu) : "";
      if (!todo && !seance) continue;
      let l = "• " + (m.matiere || "Matière") + (m.interrogation ? " [CONTRÔLE/INTERROGATION]" : "");
      if (todo) l += "\n  À faire" + (m.aFaire && m.aFaire.effectue ? " (marqué fait)" : "") + " : " + todo.replace(/\n+/g, " / ");
      if (seance) l += "\n  Cours : " + seance.replace(/\n+/g, " / ").slice(0, 300);
      lines.push(l);
    }
    const text = lines.length ? "Cahier de texte du " + dayLabel(date) + " (" + date + ") :\n" + lines.join("\n") : "Rien dans le cahier de texte pour le " + dayLabel(date) + ".";
    this.remember(date, text);
    return text;
  }

  // arg : "a_faire" (prochains jours) ou "AAAA-MM-JJ". Repli : derniere copie reussie, datee.
  async homework(arg) {
    const key = String(arg).trim().toLowerCase();
    const hit = this.state.cache[key];
    if (hit && this.now() - hit.at < TTL) return hit.text;
    try {
      let text;
      if (/^\d{4}-\d{2}-\d{2}$/.test(key)) text = await this.day(key);
      else {
        const list = await this.call("/v3/Eleves/{id}/cahierdetexte.awp?verbe=get");
        const today = new Date(this.now()).toISOString().slice(0, 10);
        const dates = Object.keys(list || {}).filter((x) => x >= today).sort().slice(0, 3);
        if (!dates.length) text = "Aucun travail à faire n'est noté dans le cahier de texte.";
        else { const parts = []; for (const dt of dates) parts.push(await this.day(dt)); text = parts.join("\n\n"); }
      }
      text = text.slice(0, 3000);
      this.remember(key, text);
      this.lastError = "";
      return text;
    } catch (e) {
      this.lastError = this.reason(e);
      const old = this.state.cache[key];
      if (!old) throw e;
      const tz = (this.getCfg().timezone) || "Europe/Paris";
      let when;
      try { when = new Date(old.at).toLocaleString("fr-FR", { timeZone: tz, dateStyle: "long", timeStyle: "short" }); } catch (e2) { when = new Date(old.at).toISOString(); }
      this.log.warn("[EcoleDirecte] " + this.lastError + " : on renvoie la copie du " + when);
      return "[ATTENTION : EcoleDirecte est injoignable (" + this.lastError + "). Ces informations datent du " + when + " et ne sont peut-être plus à jour : dis-le à la personne.]\n" + old.text;
    }
  }
}

module.exports = { EcoleDirecte, EDError, b64text };
