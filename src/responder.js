// Le coeur du bot : decide s'il faut repondre, demande la reponse a Meta AI, l'envoie "comme un humain".
const P = require("./prompt");
const { norm } = require("./docs");
const { intent } = require("./memory");
const { extract } = require("./tools");
const { Observer } = require("./observer");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const preview = (t) => String(t || "").replace(/\s+/g, " ").slice(0, 90);
const HOUR = 3600 * 1000;

// Types de messages qui peuvent declencher une reponse (texte, ou media avec legende)
const TRIGGER_TYPES = new Set(["chat", "image", "video", "document"]);

class Responder {
  // deps : { getConfig(), log, docs, getMeta() }
  constructor(deps) {
    this.cfg = deps.getConfig;
    this.log = deps.log;
    this.docs = deps.docs;
    this.getMeta = deps.getMeta;
    this.memory = deps.memory || null;     // carnet de notes (optionnel)
    this.tools = deps.tools || null;       // recherche web / EcoleDirecte (optionnel)
    this.observer = this.memory ? new Observer({ getCfg: this.cfg, log: this.log, memory: this.memory, getMeta: () => this.getMeta(), isBusy: () => this.busyNow() }) : null;
    this.client = null;
    this.chats = new Map();          // chatId -> etat
    this.botSent = new Set();        // ids des messages envoyes par le bot
    this.sendingUntil = new Map();   // chatId -> timestamp : on est en train d'envoyer, on ignore nos propres echos
    this.totalTimes = [];
    this.myUser = null;
    this.myLid = null;
    this.stats = { replies: 0, silent: 0, errors: 0, lastReplyAt: 0 };
  }

  attach(client) {
    this.client = client;
    client.on("message", (m) => this.onMessage(m).catch((e) => this.log.error("[onMessage] " + (e && e.stack || e))));
    client.on("message_create", (m) => this.onCreate(m).catch((e) => this.log.error("[onCreate] " + (e && e.stack || e))));
  }

  // appele quand la session business est prete
  async onReady() {
    const c = this.client;
    this.myUser = c.info && c.info.wid ? c.info.wid.user : null;
    try {   // meilleur effort : notre identifiant LID (les mentions en groupe peuvent l'utiliser)
      const lid = await c.pupPage.evaluate(() => {
        const S = window.Store;
        const w = S && S.User && S.User.getMaybeMeLidUser && S.User.getMaybeMeLidUser();
        return w ? (w._serialized || String(w)) : null;
      });
      this.myLid = lid ? String(lid).split("@")[0] : null;
    } catch (e) { this.myLid = null; }
  }

  state(chatId) {
    let s = this.chats.get(chatId);
    if (!s) {
      s = { timer: null, busy: false, pending: false, lastReplyAt: 0, times: [], humanUntil: 0, chat: null, targetId: null, triggers: [] };
      this.chats.set(chatId, s);
    }
    return s;
  }

  // Une conversation ajoutee dans le panneau (activee OU desactivee = bloquee) passe toujours en premier.
  // Sinon, en mode "everyone", on fabrique une cible : prives = tout est repondu ; groupes = seulement si on dit le mot-cle.
  findTarget(ids, info = {}) {
    const cfg = this.cfg();
    for (const id of ids) {
      if (!id) continue;
      const t = cfg.targets.find((x) => x.id === id);
      if (t) return t;
    }
    if (cfg.scope !== "everyone") return null;
    const id = ids.find(Boolean);
    if (!id) return null;
    const kind = info.kind || (String(id).endsWith("@g.us") ? "group" : "contact");
    return {
      id, name: info.name || String(id).split("@")[0], kind, enabled: true, mode: "", instructions: "", docs: [],
      trigger: kind === "group" ? "keywords" : "all", keywords: kind === "group" ? cfg.everyone.groupKeywords : [], virtual: true,
    };
  }

  busyNow() { return [...this.chats.values()].some((s) => s.busy || s.pending || s.triggers.length); }

  status() {
    const now = Date.now();
    const hour = this.totalTimes.filter((t) => now - t < HOUR).length;
    return { ...this.stats, lastHour: hour, busyChats: [...this.chats.values()].filter((s) => s.busy).length };
  }

  // ---- Le proprietaire ecrit lui-meme dans la conversation : le bot se tait un moment ----
  async onCreate(msg) {
    if (!msg.fromMe) return;
    const chatId = msg.to;
    if (!chatId || /@(bot|broadcast|newsletter)$/.test(chatId) || chatId === "status@broadcast") return;
    const id = msg.id && msg.id._serialized;
    if (id && this.botSent.has(id)) return;
    if ((this.sendingUntil.get(chatId) || 0) > Date.now()) return;      // c'est l'echo de notre propre envoi
    const target = this.findTarget([chatId]);
    if (!target || !target.enabled) return;
    const pause = this.cfg().limits.ownerPauseMinutes;
    if (pause > 0) {
      this.state(chatId).humanUntil = Date.now() + pause * 60000;
      this.log.info("[" + target.name + "] tu as ecrit toi-meme : le bot se tait " + pause + " min dans cette conversation");
    }
  }

  async onMessage(msg) {
    const cfg = this.cfg();
    if (!cfg.enabled || (cfg.scope !== "everyone" && !cfg.targets.length)) return;
    if (msg.fromMe || msg.isStatus || msg.broadcast || msg.from === "status@broadcast") return;

    let chat;
    try { chat = await msg.getChat(); } catch (e) { return; }
    const chatId = chat.id._serialized;
    if (["bot", "broadcast", "newsletter"].includes(chat.id.server)) return;

    const target = this.findTarget([chatId, msg.from], { kind: chat.isGroup ? "group" : "contact", name: chat.name });
    if (!target || !target.enabled) return;                 // conversation non selectionnee / bloquee : on ne fait RIEN

    const body = (msg.body || "").trim();
    if (!TRIGGER_TYPES.has(msg.type) || !body) {
      this.log.info("[" + target.name + "] message de type '" + msg.type + "' sans texte : ignore");
      return;
    }
    if (chat.isGroup && !(await this.groupTriggered(msg, target, body))) {
      // pas de reponse : mais on peut "ecouter" en silence pour retenir des infos sur les gens (reglable)
      if (this.observer && msg.type === "chat") this.observer.add(chatId, chat.name || target.name, { key: this.senderKey(msg, true), name: this.senderName(msg), body });
      return;
    }

    const st = this.state(chatId);
    if (Date.now() < st.humanUntil) {
      this.log.info("[" + target.name + "] message recu mais le bot est en pause (tu as repondu toi-meme) : " + preview(body));
      return;
    }
    st.chat = chat;
    st.targetId = target.id;
    st.triggers.push({ key: this.senderKey(msg, chat.isGroup), name: this.senderName(msg), body, id: msg.id && msg.id._serialized });
    if (st.triggers.length > 30) st.triggers.shift();
    this.log.info("[" + target.name + "] message recu : " + preview(body));
    this.schedule(chatId);
  }

  async groupTriggered(msg, target, body) {
    const mode = target.trigger || "mention";
    if (mode === "all") return true;
    if (this.keywordHit(body, target.keywords)) return true;
    if (mode === "keywords") return false;
    // mode "mention" : on repond si on nous @mentionne ou si on repond a un de nos messages
    const mine = [this.myUser, this.myLid].filter(Boolean);
    if (mine.length) {
      if ((msg.mentionedIds || []).some((id) => mine.includes(String(id).split("@")[0]))) return true;
      if (mine.some((u) => body.includes("@" + u))) return true;
    }
    if (msg.hasQuotedMsg) {
      try { const q = await msg.getQuotedMessage(); if (q && q.fromMe) return true; } catch (e) { /* ignore */ }
    }
    return false;
  }

  // Mot ENTIER (pas "robot", "bottes"...), avec pluriel tolere : "bot", "Bot,", "@bot", "bots"
  keywordHit(body, keywords) {
    const nb = norm(body);
    return (keywords || []).some((k) => {
      const kw = norm(k).trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      return kw && new RegExp("(^|[^a-z0-9])" + kw + "(s|x)?($|[^a-z0-9])").test(nb);
    });
  }

  senderKey(m, isGroup) {
    const raw = m.author || (isGroup ? "" : m.from) || "";
    return String(raw).split("@")[0].split(":")[0] || null;
  }

  schedule(chatId) {
    const st = this.state(chatId);
    if (st.busy) { st.pending = true; return; }
    clearTimeout(st.timer);
    st.timer = setTimeout(() => this.run(chatId), this.cfg().limits.debounceSeconds * 1000);
  }

  async run(chatId) {
    const st = this.state(chatId);
    if (st.busy) { st.pending = true; return; }
    st.busy = true;
    st.pending = false;
    try {
      const triggers = st.triggers.splice(0);
      await this.process(st.chat, st, triggers);
    } catch (e) {
      this.stats.errors++;
      this.log.error("[" + chatId + "] " + (e && e.message || e));
    } finally {
      st.busy = false;
      if (st.pending) { st.pending = false; this.schedule(chatId); }
    }
  }

  // ---- Historique de la conversation ----
  senderName(m) {
    const n = m._data && m._data.notifyName;
    return String(n || (m.author || m.from || "").split("@")[0] || "Inconnu").replace(/[\r\n\[\]:]+/g, " ").trim().slice(0, 40);
  }

  describe(m) {
    const body = (m.body || "").trim();
    switch (m.type) {
      case "chat": return body;
      case "image": return "[image]" + (body ? " " + body : "");
      case "video": return "[video]" + (body ? " " + body : "");
      case "document": return "[document]" + (body ? " " + body : "");
      case "ptt": case "audio": return "[message vocal]";
      case "sticker": return "[sticker]";
      case "location": return "[position partagee]";
      case "vcard": case "multi_vcard": return "[contact partage]";
      default: return "";
    }
  }

  async readHistory(chat) {
    const L = this.cfg().limits;
    const msgs = await chat.fetchMessages({ limit: L.historyMessages + 5 });
    const minTs = Date.now() / 1000 - L.historyMaxAgeHours * 3600;
    const peer = String(chat.name || "Interlocuteur").replace(/[\r\n\[\]:]+/g, " ").trim().slice(0, 40) || "Interlocuteur";
    const out = [];
    for (const m of msgs) {
      if (m.timestamp && m.timestamp < minTs) continue;
      let text = this.describe(m);
      if (!text) continue;
      if (text.length > 1500) text = text.slice(0, 1500) + "...";
      out.push({
        id: m.id && m.id._serialized,
        fromMe: !!m.fromMe,
        key: m.fromMe ? null : this.senderKey(m, chat.isGroup),
        who: m.fromMe ? "Assistant" : (chat.isGroup ? this.senderName(m) : peer),
        text,
      });
    }
    return out.slice(-L.historyMessages);
  }

  // ---- Prompt (partage entre le vrai fonctionnement et le testeur du panneau) ----
  memoryOn(cfg) { return !!(this.memory && cfg.memory && cfg.memory.enabled); }

  async makePrompt({ cfg, target, chatKind, chatName, convKey, hist, addressee, toolResults, toolsLeft }) {
    const mode = (target && target.mode) || cfg.mode;
    const lines = hist.map((h) => h.who + " : " + h.text.replace(/\n+/g, " / "));
    const memOn = this.memoryOn(cfg) && !(addressee && addressee.key && this.memory.isOptOut(addressee.key));
    const people = [];
    if (this.memoryOn(cfg)) {
      const seen = new Set();
      for (const h of hist) {
        if (!h.key || h.fromMe || seen.has(h.key)) continue;
        seen.add(h.key);
        const notes = this.memory.notesOf(h.key);
        if (notes.length) people.push({ who: h.who, notes, current: !!(addressee && addressee.key === h.key) });
      }
    }
    const toolsHelp = this.tools ? this.tools.describe() : [];
    const plan = P.planReply({
      convKey,
      mode,
      botName: cfg.botName,
      personality: cfg.personality,
      instructions: cfg.instructions,
      targetInstructions: target ? target.instructions : "",
      chatKind,
      chatName,
      tz: cfg.timezone,
      lines,
      maxChars: cfg.limits.maxPromptChars,
      toolsHelp, toolsLeft: toolsLeft || 0,
      memoryOn: memOn, people, toolResults: toolResults || [],
      focus: chatKind === "group" && addressee ? addressee.name + " : " + addressee.body : "",
    });
    const query = hist.filter((h) => !h.fromMe).slice(-3).map((h) => h.text).join("\n");
    const sel = await this.docs.select({ names: target ? target.docs : [], query, budget: plan.docsBudget });
    return { prompt: plan.build(sel.parts), mode, docs: sel.parts.map((p) => p.name), docsMode: sel.mode };
  }

  // Demande la reponse a Meta AI, en executant les outils qu'il reclame (recherche web, cahier de texte).
  async generate(ctx) {
    const cfg = ctx.cfg;
    const meta = ctx.meta;
    const maxRounds = this.tools && this.tools.available().length ? cfg.limits.maxToolRounds : 0;
    const results = [], ran = [], seen = new Set();
    let mp, parsed;
    for (let round = 0; ; round++) {
      mp = await this.makePrompt({ ...ctx, toolResults: results, toolsLeft: maxRounds - round });
      if (round === 0) this.log.info(ctx.tag + "question envoyee a Meta AI (mode " + mp.mode + ", " + mp.prompt.length + " car." + (mp.docs.length ? ", docs : " + mp.docs.join(", ") + " [" + mp.docsMode + "]" : "") + ")");
      const raw = await meta.ask(mp.prompt);
      parsed = extract(raw);
      const calls = round < maxRounds ? parsed.calls.filter((c) => { const k = c.tool + "|" + c.arg; if (seen.has(k)) return false; seen.add(k); return true; }).slice(0, 2) : [];
      if (!calls.length) break;
      for (const c of calls) {
        const text = await this.tools.run(c);
        results.push({ tool: c.tool, arg: c.arg, text });
        ran.push(c.tool + (c.arg ? " : " + c.arg : ""));
      }
    }
    return { parsed, mp, ran };
  }

  async process(chat, st, triggers = []) {
    const cfg = this.cfg();
    const chatId = chat.id._serialized;
    const target = this.findTarget([st.targetId, chatId], { kind: chat.isGroup ? "group" : "contact", name: chat.name });
    if (!cfg.enabled || !target || !target.enabled) return;
    const L = cfg.limits;
    const tag = "[" + target.name + "] ";

    const now = Date.now();
    st.times = st.times.filter((t) => now - t < HOUR);
    this.totalTimes = this.totalTimes.filter((t) => now - t < HOUR);
    if (st.times.length >= L.maxRepliesPerHourPerChat) { this.log.warn(tag + "limite de " + L.maxRepliesPerHourPerChat + " reponses/heure atteinte pour cette conversation : pas de reponse"); return; }
    if (this.totalTimes.length >= L.maxRepliesPerHourTotal) { this.log.warn("limite globale de " + L.maxRepliesPerHourTotal + " reponses/heure atteinte : pas de reponse"); return; }

    const wait = st.lastReplyAt + L.cooldownSeconds * 1000 - now;
    if (wait > 0) await sleep(wait);

    // 1) Demandes sur la memoire (oublier / ne plus noter / voir) : traitees SANS Meta AI, pour que ca marche toujours
    const mem = await this.handleMemoryRequests(chat, st, triggers, tag);
    if (mem.handled && !mem.remaining.length) return;
    triggers = mem.remaining;

    const meta = this.getMeta();
    if (!meta || !meta.isUsable()) { this.stats.errors++; this.log.error(tag + "Meta AI indisponible (voir l'onglet Accueil du panneau) : pas de reponse"); return; }

    const hist = await this.readHistory(chat);
    if (!hist.length || hist[hist.length - 1].fromMe) return;          // rien de nouveau a traiter
    const lastIn = [...hist].reverse().find((h) => !h.fromMe);
    const trig = triggers.length ? triggers[triggers.length - 1] : null;
    const addressee = trig && trig.key ? trig : (lastIn ? { key: lastIn.key, name: lastIn.who, body: lastIn.text, id: lastIn.id } : null);

    let gen;
    try {
      gen = await this.generate({
        cfg, target, chatKind: chat.isGroup ? "group" : "contact", chatName: chat.name || target.name, convKey: chatId, hist, addressee, meta, tag,
      });
    } catch (e) { this.stats.errors++; this.log.error(tag + "Meta AI : " + e.message); return; }
    if (gen.ran.length) this.log.info(tag + "outils utilises : " + gen.ran.join(" | "));

    const out = P.cleanReply(gen.parsed.text, cfg.botName);
    if (!out.text) { this.stats.silent++; this.log.info(tag + "pas de reponse envoyee (" + out.reason + ")"); return; }

    const cur = this.cfg();
    const tgt = this.findTarget([st.targetId, chatId], { kind: chat.isGroup ? "group" : "contact", name: chat.name });
    if (!cur.enabled || !tgt || !tgt.enabled) { this.log.info(tag + "reponse abandonnee (bot desactive entre-temps)"); return; }
    if (Date.now() < st.humanUntil) { this.log.info(tag + "reponse abandonnee : tu as repondu toi-meme entre-temps"); return; }

    let text = P.clip(out.text, L.maxReplyChars);
    text = this.applyMemory(cur, addressee, gen.parsed, text, mem.skipKeys, chat.isGroup, tag);
    if (cur.prefix) text = cur.prefix + " " + text;
    await this.send(chat, text, st, chat.isGroup ? ((addressee && addressee.id) || (lastIn && lastIn.id)) : null, tag);
  }

  // ---- Memoire : notes enregistrees APRES la decision d'envoyer ; avertissement unique a la premiere reponse ----
  applyMemory(cfg, addressee, parsed, text, skipKeys, isGroup, tag) {
    if (!this.memoryOn(cfg) || !addressee || !addressee.key) return text;
    const key = addressee.key;
    if (skipKeys && skipKeys.has(key)) return text;
    const mem = this.memory;
    if (parsed.forget) {
      const n = mem.forget(key);
      this.log.info(tag + "le modele a efface " + n + " note(s) sur " + addressee.name + " (demande de la personne)");
      return text;
    }
    if (mem.isOptOut(key)) return text;
    for (const note of parsed.notes.slice(0, 2)) {
      const r = mem.addNote(key, addressee.name, note);
      this.log.info(tag + (r.ok ? "note enregistree sur " + addressee.name : "note refusee : " + r.reason));
    }
    if (cfg.memory.notice && !mem.isInformed(key)) {
      mem.markInformed(key, addressee.name);
      text += "\n\n_(Petite info : je note deux ou trois trucs sur toi pour mieux discuter. Dis « " + (isGroup ? "bot " : "") + "oublie-moi » pour tout effacer, ou « " + (isGroup ? "bot " : "") + "que sais-tu de moi » pour voir.)_";
    }
    return text;
  }

  async handleMemoryRequests(chat, st, triggers, tag) {
    const cfg = this.cfg();
    const res = { handled: 0, remaining: triggers, skipKeys: new Set() };
    if (!this.memoryOn(cfg)) return res;
    const remaining = [], replies = [];
    for (const t of triggers) {
      const it = t.key ? intent(t.body) : null;
      if (!it) { remaining.push(t); continue; }
      if (res.skipKeys.has(t.key)) continue;                     // une seule reponse par personne
      res.skipKeys.add(t.key);
      let text;
      if (it === "forget") {
        const n = this.memory.forget(t.key);
        text = n ? "C'est fait 🙂 j'ai effacé les " + n + " note" + (n > 1 ? "s" : "") + " que j'avais sur toi. Tu repars de zéro !" : "Je n'avais rien noté sur toi, donc il n'y a rien à effacer 🙂";
      } else if (it === "optout") {
        this.memory.setOptOut(t.key, t.name, true);
        text = "Compris 👍 j'ai tout effacé et je ne noterai plus rien sur toi. Si tu changes d'avis, dis-moi « tu peux me noter à nouveau ».";
      } else if (it === "optin") {
        this.memory.setOptOut(t.key, t.name, false);
        text = "Avec plaisir 😊 je retiendrai à nouveau quelques petites choses pour mieux discuter avec toi. Tu peux toujours dire « oublie-moi » pour tout effacer.";
      } else {
        const notes = this.memory.notesOf(t.key);
        if (!notes.length) text = "Je n'ai encore rien noté sur toi 🙂";
        else if (chat.isGroup) text = "J'ai " + notes.length + " note" + (notes.length > 1 ? "s" : "") + " sur toi. Pour ne pas les afficher devant tout le monde, demande-moi le détail en privé 😉 (et « bot oublie-moi » les efface).";
        else text = "Voilà ce que j'ai noté sur toi :\n" + notes.map((n) => "• " + n).join("\n") + "\n\nDis « oublie-moi » pour tout effacer.";
      }
      this.log.info(tag + "demande memoire (" + it + ") de " + t.name);
      replies.push({ text, id: t.id });
    }
    for (const r of replies) {
      const cur = this.cfg();
      await this.send(chat, (cur.prefix ? cur.prefix + " " : "") + r.text, st, chat.isGroup ? r.id : null, tag);
      res.handled++;
    }
    res.remaining = remaining;
    return res;
  }

  // ---- Envoi "humain" : indicateur d'ecriture + delai proportionnel a la longueur ----
  async send(chat, text, st, quotedId, tag) {
    const L = this.cfg().limits;
    const chatId = chat.id._serialized;
    this.sendingUntil.set(chatId, Date.now() + 10 * 60000);
    try {
      try { await chat.sendStateTyping(); } catch (e) { /* ignore */ }
      const ms = Math.min(L.maxDelaySeconds * 1000, Math.max(L.minDelaySeconds * 1000, (text.length / 25) * 1000)) + Math.floor(Math.random() * 1000);
      await sleep(ms);
      const opts = { sendSeen: false };
      if (quotedId) opts.quotedMessageId = quotedId;
      const sent = await chat.sendMessage(text, opts);
      if (sent && sent.id && sent.id._serialized) {
        this.botSent.add(sent.id._serialized);
        if (this.botSent.size > 500) this.botSent.delete(this.botSent.values().next().value);
      }
      try { await chat.clearState(); } catch (e) { /* ignore */ }
    } finally {
      this.sendingUntil.set(chatId, Date.now() + 5000);
    }
    const now = Date.now();
    st.lastReplyAt = now;
    st.times.push(now);
    this.totalTimes.push(now);
    this.stats.replies++;
    this.stats.lastReplyAt = now;
    this.log.info(tag + "reponse envoyee : " + preview(text));
  }

  // ---- Testeur du panneau : meme chemin que le vrai bot, mais RIEN n'est envoye sur WhatsApp et rien n'est enregistre ----
  async dryRun({ message, targetId, mode, instructions }) {
    const cfg = this.cfg();
    const meta = this.getMeta();
    if (!meta || !meta.isUsable()) throw new Error("Meta AI n'est pas pret (voir l'onglet Accueil).");
    const base = targetId ? cfg.targets.find((t) => t.id === targetId) : null;
    const target = base ? { ...base } : { name: "Test", docs: [], instructions: "", mode: "" };
    if (mode === "serieux" || mode === "normal") target.mode = mode;
    if (typeof instructions === "string" && instructions.trim()) target.instructions = instructions;
    const who = target.kind === "group" ? "Test" : "Interlocuteur";
    const body = String(message || "").slice(0, 1500);
    const hist = [{ id: "t", fromMe: false, key: "test-user", who, text: body }];
    const gen = await this.generate({
      cfg, target, chatKind: target.kind === "group" ? "group" : "contact", chatName: target.name, convKey: "test-" + (target.id || "global"),
      hist, addressee: { key: "test-user", name: who, body, id: "t" }, meta, tag: "[test] ",
    });
    const out = P.cleanReply(gen.parsed.text, cfg.botName);
    return {
      answer: out.text, silent: !out.text, reason: out.reason, mode: gen.mp.mode, docs: gen.mp.docs, docsMode: gen.mp.docsMode, promptChars: gen.mp.prompt.length,
      tools: gen.ran, notes: gen.parsed.notes,
    };
  }
}

module.exports = { Responder };
