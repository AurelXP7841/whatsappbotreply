// Journal : console + fichier data/logs/bot-reply.log + tampon memoire pour le panneau
const fs = require("fs");
const path = require("path");

const ring = [];
let seq = 0;
let file = null;

function init(dir) {
  try {
    fs.mkdirSync(dir, { recursive: true });
    file = path.join(dir, "bot-reply.log");
    try {
      if (fs.existsSync(file) && fs.statSync(file).size > 5 * 1024 * 1024) fs.renameSync(file, file + ".old");
    } catch (e) { /* ignore */ }
  } catch (e) {
    file = null;
  }
}

const p2 = (n) => String(n).padStart(2, "0");
function stamp(d = new Date()) {
  return d.getFullYear() + "-" + p2(d.getMonth() + 1) + "-" + p2(d.getDate()) + " " + p2(d.getHours()) + ":" + p2(d.getMinutes()) + ":" + p2(d.getSeconds());
}

function fmt(a) {
  if (typeof a === "string") return a;
  if (a && a.stack) return a.stack;
  try { return JSON.stringify(a); } catch (e) { return String(a); }
}

function write(level, args) {
  const msg = args.map(fmt).join(" ");
  const line = stamp() + " [" + level + "] " + msg;
  ring.push({ n: ++seq, t: Date.now(), level, msg });
  if (ring.length > 500) ring.shift();
  (level === "error" ? console.error : console.log)(line);
  if (file) { try { fs.appendFileSync(file, line + "\n"); } catch (e) { /* ignore */ } }
}

module.exports = {
  init,
  info: (...a) => write("info", a),
  warn: (...a) => write("warn", a),
  error: (...a) => write("error", a),
  recent: (since = 0) => ring.filter((r) => r.n > since),
};
