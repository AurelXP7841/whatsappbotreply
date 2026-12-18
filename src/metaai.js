// Moteur Meta AI : envoie UN message a la discussion "Meta AI" de WhatsApp et attend la reponse.
// Logique portee de serveur-metaai.js (lecture des rich_response, relecture du fil, edition progressive...),
// mais SANS serveur HTTP : le bot l'appelle directement en interne.
const fs = require("fs");
const path = require("path");

function httpError(status, message) {
  const e = new Error(message);
  e.status = status;
  return e;
}
const preview = (t) => String(t || "").replace(/\s+/g, " ").slice(0, 100);

// Meta AI affiche d'abord une "reflexion" en italique (_User wants ..._) puis la remplace par la vraie reponse
const isThinkingPara = (p) => /^\s*_[^]*_\s*$/.test(p);
function stripThinking(text) {
  const paras = String(text || "").split(/\n\s*\n/);
  const keep = paras.filter((p) => !isThinkingPara(p));
  return (keep.length ? keep : paras).join("\n\n").trim();
}
function onlyThinking(text) {
  const paras = String(text || "").split(/\n\s*\n/).filter((p) => p.trim());
  return paras.length > 0 && paras.every(isThinkingPara);
}

function collectText(raw) {
  const out = [];
  const KEYS = /^(messageText|text|body|caption|content|markdown|answer|response)$/i;
  const visit = (v, key, d) => {
    if (d > 14 || v == null) return;
    if (typeof v === "string" && v.length >= 24 && /^[A-Za-z0-9+/]+=*$/.test(v)) {      // base64 -> JSON eventuel
      try { const t = Buffer.from(v, "base64").toString("utf8"); if (/^\s*[\[{]/.test(t)) { visit(JSON.parse(t), key, d + 1); return; } } catch (e) { /* ignore */ }
    }
    if (typeof v === "object" && !Array.isArray(v)) {                                     // octets serialises en {0:..,1:..}
      const ks = Object.keys(v);
      if (ks.length > 20 && ks.every((k, i) => k === String(i) && typeof v[k] === "number")) {
        try { visit(Buffer.from(ks.map((k) => v[k])).toString("utf8"), key, d + 1); } catch (e) { /* ignore */ }
        return;
      }
    }
    if (Array.isArray(v) && v.length > 20 && v.every((x) => typeof x === "number" && x >= 0 && x < 256)) {
      try { visit(Buffer.from(v).toString("utf8"), key, d + 1); } catch (e) { /* ignore */ }
      return;
    }
    if (typeof v === "string") {
      if (/^\s*[\[{]/.test(v)) { try { visit(JSON.parse(v), key, d + 1); return; } catch (e) { /* ignore */ } }
      if (KEYS.test(key || "") && v.trim() && !/^[A-Za-z0-9+/=_-]{40,}$/.test(v)) out.push(v.trim());
      return;
    }
    if (Array.isArray(v)) return v.forEach((x) => visit(x, key, d + 1));
    if (typeof v === "object") for (const k of Object.keys(v)) visit(v[k], k, d + 1);
  };
  visit(raw, "", 0);
  return [...new Set(out)].join("\n\n");
}

class MetaAI {
  // client : un client whatsapp-web.js. opts : { log, getOpts() -> {quietMs, timeoutMs}, debugDir, botId }
  constructor(client, opts = {}) {
    this.client = client;
    this.log = opts.log || console;
    this.getOpts = opts.getOpts || (() => ({}));
    this.debugDir = opts.debugDir || null;
    this.targetId = opts.botId || null;
    this.ready = false;
    this.waiter = null;
    this.chain = Promise.resolve();
    this.dumpCount = new Map();
    this.rawWarned = false;

    client.on("message", (m) => this.onIncoming(m));
    client.on("message_create", (m) => this.onIncoming(m));
    // Meta AI "ecrit" souvent en modifiant son message au fur et a mesure
    client.on("message_edit", (msg, newBody) => {
      const w = this.waiter;
      const id = msg && msg.id && msg.id._serialized;
      const body = newBody || (msg && msg.body);
      if (w && id && body && this.isFromBot(msg) && w.parts.get(id) !== body) {
        this.log.info("[Meta AI edite] " + preview(body));
        w.parts.set(id, body);
        w.bump();
      }
    });
  }

  isUsable() { return this.ready && !!this.targetId; }

  async find() {
    const chats = await this.client.getChats();
    const bots = chats.filter((c) => c.id.server === "bot" || /meta ai/i.test(c.name || ""));
    bots.forEach((c) => this.log.info("Discussion Meta AI trouvee : " + c.name + " " + c.id._serialized));
    return bots.length ? bots[0].id._serialized : null;
  }

  // A appeler quand le client WhatsApp est pret. Renvoie true si Meta AI a ete trouve.
  async init() {
    try {
      if (!this.targetId) this.targetId = await this.find();
    } catch (e) {
      this.log.error("Recherche de Meta AI impossible : " + e.message);
    }
    this.ready = true;
    return !!this.targetId;
  }

  isFromBot(msg) {
    const chatId = (msg.id && msg.id.remote) || msg.from;
    return chatId === this.targetId || msg.from === this.targetId || String(msg.from).endsWith("@bot");
  }

  // ----- lecture des messages "sans texte" (rich_response) -----
  async rawModel(id) {
    return this.client.pupPage.evaluate((mid) => {
      let Msg = window.Store && window.Store.Msg;
      if (!Msg && window.require) { try { Msg = window.require("WAWebCollections").Msg; } catch (e) {} }
      const m = Msg && Msg.get(mid);
      if (!m) return null;
      let nodes = 0;
      const walk = (v, d) => {
        if (v == null || typeof v === "function") return undefined;
        if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") return v;
        if (ArrayBuffer.isView(v)) {
          try { return new TextDecoder("utf-8").decode(v); } catch (e) { return "[bytes " + v.length + "]"; }
        }
        if (d > 9 || ++nodes > 6000) return "[...]";
        if (Array.isArray(v)) return v.slice(0, 40).map((x) => walk(x, d + 1));
        const o = {};
        for (const k of Object.keys(v)) {
          if (k.startsWith("_") || k === "collection" || k === "parent") continue;
          try { const r = walk(v[k], d + 1); if (r !== undefined) o[k] = r; } catch (e) {}
        }
        return o;
      };
      return walk(m.attributes || m, 0);
    }, id);
  }

  saveDump(id, type, raw, text) {
    if (!this.debugDir) return;
    const n = (this.dumpCount.get(id) || 0) + 1;
    this.dumpCount.set(id, n);
    if (n > 4) return;
    try {
      const json = JSON.stringify({ id, type, texte_extrait: text, brut: raw }, (k, v) => (typeof v === "string" && v.length > 400 ? v.slice(0, 400) + "...[coupe]" : v), 2);
      fs.writeFileSync(path.join(this.debugDir, "debug-meta-ai.json"), json);
      this.log.info("[debug] structure du message enregistree dans data/debug-meta-ai.json (texte extrait : " + (text ? "oui" : "NON") + ")");
    } catch (e) { this.log.warn("[debug] ecriture du fichier de debug impossible : " + e.message); }
  }

  async processEmpty(msg, w) {
    const id = msg.id && msg.id._serialized;
    const type = msg.type;
    let raw = msg._data;
    if (!raw || typeof raw !== "object") {
      try { raw = await this.rawModel(id); } catch (e) {
        if (!this.rawWarned) { this.rawWarned = true; this.log.warn("[debug] lecture brute impossible : " + e.message); }
        return false;
      }
    }
    if (!raw) return false;
    const text = collectText(raw);
    if (!text || w.parts.get(id) !== text) this.saveDump(id, type, raw, text);
    if (text && this.waiter === w && w.parts.get(id) !== text) {
      this.log.info("[Meta AI ->] (extrait) " + preview(text));
      w.parts.set(id, text);
      clearTimeout(w.unreadable);
      w.bump();
      return true;
    }
    if (!text && this.waiter === w && type === "rich_response" && w.parts.size === 0 && !w.unreadable) {
      w.unreadable = setTimeout(() => {
        if (this.waiter === w && w.parts.size === 0) w.fail(new Error("Meta AI a repondu dans un format illisible (rich_response). Envoyez data/debug-meta-ai.json."));
      }, 15000);
    }
    return false;
  }

  onIncoming(msg) {
    if (msg.fromMe) return;
    if (!this.isFromBot(msg)) return;
    const w = this.waiter;
    const id = (msg.id && msg.id._serialized) || String(Math.random());
    if (!msg.body) {
      if (w) this.processEmpty(msg, w).catch(() => {});
      return;
    }
    if (w && w.parts.get(id) === msg.body) return;
    if (!w) return;
    this.log.info("[Meta AI ->] " + preview(msg.body));
    w.parts.set(id, msg.body);
    w.bump();
  }

  // Filet de securite : en plus des evenements, on relit regulierement le fil WhatsApp
  async pollOnce(w) {
    const chat = await this.client.getChatById(this.targetId);
    const msgs = await chat.fetchMessages({ limit: 15 });
    let changed = false;
    for (const m of msgs) {
      if (m.fromMe || m.timestamp < w.since) continue;
      const id = m.id._serialized;
      if (!m.body) { if (await this.processEmpty(m, w)) changed = true; continue; }
      if (w.parts.get(id) !== m.body) { w.parts.set(id, m.body); changed = true; this.log.info("[Meta AI (relecture)] " + preview(m.body)); }
    }
    if (changed) w.bump();
  }

  async dumpChat() {
    try {
      const chat = await this.client.getChatById(this.targetId);
      const msgs = await chat.fetchMessages({ limit: 6 });
      this.log.info("[Diagnostic] 6 derniers messages du fil Meta AI :");
      msgs.forEach((m) => this.log.info("   fromMe=" + m.fromMe + " type=" + m.type + " from=" + m.from + " | " + preview(m.body)));
    } catch (e) { this.log.warn("[Diagnostic] lecture du fil impossible : " + e.message); }
  }

  waitForReply() {
    const { quietMs = 4000, timeoutMs = 120000 } = this.getOpts();
    return new Promise((resolve, reject) => {
      const w = { parts: new Map(), quiet: null, overall: null, poll: null, since: 0, unreadable: null };
      const joined = () => [...w.parts.values()].join("\n\n").trim();
      const stop = () => { clearTimeout(w.quiet); clearTimeout(w.overall); clearTimeout(w.unreadable); clearInterval(w.poll); if (this.waiter === w) this.waiter = null; };
      const arm = () => {
        clearTimeout(w.quiet);
        w.quiet = setTimeout(() => {
          const text = joined();
          if (onlyThinking(text)) { arm(); return; }     // il n'y a encore que la "reflexion" en italique : on attend la vraie reponse
          stop();
          resolve(text);
        }, quietMs);
      };
      w.bump = arm;
      w.startPolling = () => { w.poll = setInterval(() => this.pollOnce(w).catch((e) => this.log.warn("[relecture] " + e.message)), 1000); };
      w.cancel = stop;
      w.fail = (err) => { stop(); reject(err); };
      w.overall = setTimeout(async () => {
        stop();
        this.log.error("[Timeout] Meta AI n'a rien renvoye que le programme ait reconnu.");
        await this.dumpChat();
        reject(new Error("Meta AI n'a pas repondu en " + Math.round(timeoutMs / 1000) + " s"));
      }, timeoutMs);
      this.waiter = w;
    });
  }

  async _ask(prompt) {
    if (!this.ready) throw httpError(503, "WhatsApp n'est pas encore connecte (scannez le QR code ou attendez le chargement).");
    if (!this.targetId) this.targetId = await this.find();
    if (!this.targetId) throw httpError(503, "Meta AI introuvable : envoyez-lui d'abord un message depuis WhatsApp sur le telephone.");

    const reply = this.waitForReply();       // on ecoute AVANT d'envoyer pour ne rien rater
    reply.catch(() => {});
    const w = this.waiter;
    try {
      const sent = await this.client.sendMessage(this.targetId, prompt, { sendSeen: false });
      w.since = ((sent && sent.timestamp) || Math.floor(Date.now() / 1000)) - 1;
      w.startPolling();
    } catch (err) {
      w.cancel();
      throw err;
    }
    const answer = stripThinking(await reply);
    if (!answer) throw httpError(502, "Meta AI a renvoye une reponse vide");
    return answer;
  }

  // Une seule requete a la fois (un seul fil WhatsApp avec Meta AI)
  ask(prompt) {
    const r = this.chain.then(() => this._ask(prompt), () => this._ask(prompt));
    this.chain = r.catch(() => {});
    return r;
  }
}

module.exports = { MetaAI, stripThinking, onlyThinking, collectText };
