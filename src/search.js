// Recherche sur internet : DuckDuckGo (page HTML), avec Wikipedia FR en secours. Aucune cle d'API.
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36";

const ENT = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", eacute: "é", egrave: "è", agrave: "à", ecirc: "ê", ccedil: "ç", ocirc: "ô", icirc: "î", ugrave: "ù", acirc: "â", euml: "ë" };
function decodeEntities(s) {
  return String(s || "").replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (m, e) => {
    if (e[0] === "#") { const n = e[1].toLowerCase() === "x" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10); return Number.isFinite(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : ""; }
    return ENT[e.toLowerCase()] !== undefined ? ENT[e.toLowerCase()] : m;
  });
}
const stripTags = (s) => decodeEntities(String(s || "").replace(/<[^>]*>/g, "")).replace(/\s+/g, " ").trim();

async function fetchText(url, opts = {}, ms = 8000) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), ms);
  try {
    const res = await fetch(url, { ...opts, signal: ctl.signal, headers: { "User-Agent": UA, "Accept-Language": "fr-FR,fr;q=0.9", ...(opts.headers || {}) } });
    if (!res.ok) throw new Error("HTTP " + res.status);
    return await res.text();
  } finally { clearTimeout(timer); }
}

function realUrl(href) {
  const h = decodeEntities(href);
  const m = h.match(/[?&]uddg=([^&]+)/);
  try { if (m) return decodeURIComponent(m[1]); } catch (e) { /* ignore */ }
  return h.startsWith("//") ? "https:" + h : h;
}
const domainOf = (u) => { try { return new URL(u).hostname.replace(/^www\./, ""); } catch (e) { return ""; } };

function parseDdg(html) {
  const out = [];
  const re = /<a\b[^>]*class="[^"]*result__a[^"]*"[^>]*>([\s\S]*?)<\/a>/gi;
  let m;
  while ((m = re.exec(html)) && out.length < 6) {
    const tag = m[0].slice(0, m[0].indexOf(">") + 1);
    const href = (tag.match(/href="([^"]+)"/) || [])[1];
    if (!href) continue;
    const rest = html.slice(re.lastIndex, re.lastIndex + 3000);
    const next = rest.search(/class="[^"]*result__a/);
    const zone = next >= 0 ? rest.slice(0, next) : rest;
    const sn = zone.match(/class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\/a>/i);
    const url = realUrl(href);
    if (/duckduckgo\.com\/y\.js|[?&]ad_/.test(url)) continue;     // publicites
    out.push({ title: stripTags(m[1]), url, snippet: sn ? stripTags(sn[1]) : "" });
  }
  return out;
}

async function wikipedia(q) {
  const url = "https://fr.wikipedia.org/w/api.php?action=query&list=search&format=json&utf8=1&srlimit=4&srsearch=" + encodeURIComponent(q);
  const j = JSON.parse(await fetchText(url));
  return ((j.query && j.query.search) || []).map((r) => ({
    title: r.title, url: "https://fr.wikipedia.org/wiki/" + encodeURIComponent(String(r.title).replace(/ /g, "_")), snippet: stripTags(r.snippet),
  }));
}

function format(results) {
  return results.slice(0, 5).map((r, i) => (i + 1) + ". " + r.title + (r.snippet ? " : " + r.snippet : "") + (domainOf(r.url) ? " (" + domainOf(r.url) + ")" : "")).join("\n").slice(0, 2500);
}

async function search(query, log) {
  const q = String(query || "").replace(/\s+/g, " ").trim().slice(0, 200);
  if (!q) throw new Error("requete vide");
  let results = [];
  try { results = parseDdg(await fetchText("https://html.duckduckgo.com/html/?kl=fr-fr&q=" + encodeURIComponent(q))); }
  catch (e) { if (log) log.warn("recherche DuckDuckGo en echec : " + e.message); }
  if (!results.length) {
    try { results = await wikipedia(q); } catch (e) { if (log) log.warn("recherche Wikipedia en echec : " + e.message); }
  }
  if (!results.length) throw new Error("aucun resultat (ou internet indisponible)");
  return format(results);
}

module.exports = { search, parseDdg, format, stripTags, decodeEntities, fetchText };
