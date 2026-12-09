import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isoDay } from "./time.js";
import { logger } from "./log.js";

const log = logger("preise");

/**
 * Eigener Preisdienst: liest Preise direkt von Shop-Produktseiten – aus den strukturierten Produktdaten
 * (schema.org/JSON-LD, Meta-Tags), die Shops für Suchmaschinen einbauen. Kein Sprachmodell, keine Kosten.
 * Nur, was die robots.txt des Shops erlaubt; höchstens ein Abruf je Shop und Durchlauf, ehrlicher User-Agent.
 * Amazon, idealo, geizhals u. a. verbieten das – die bleiben außen vor.
 */
const UA = "Mozilla/5.0 (compatible; HausgeistPreis/1.0; privater Haushalt, ein Abruf pro Tag)";
const ROBOT_NAME = "hausgeistpreis";
const BLOCKED_HOSTS = /(^|\.)(amazon\.[a-z.]+|idealo\.de|geizhals\.(de|at|eu)|ebay\.[a-z.]+)$/i;

export interface Offer {
  url: string;
  shop: string;
  name?: string;
  price_cents: number | null;
  currency?: string;
  available: boolean | null;
  gtin?: string | null;
  shipping_cents?: number | null;
  error?: string;
  checked_at: string;
}

// ── robots.txt ────────────────────────────────────────────────────────────────
type Rules = { allow: string[]; disallow: string[] };
const robotsCache = new Map<string, { at: number; rules: Rules | null }>();

export function parseRobots(txt: string): Rules {
  const groups: { agents: string[]; allow: string[]; disallow: string[] }[] = [];
  let cur: (typeof groups)[number] | null = null;
  let lastWasAgent = false;
  for (const raw of txt.split(/\r?\n/)) {
    const line = raw.replace(/#.*/, "").trim();
    const m = line.match(/^([A-Za-z-]+)\s*:\s*(.*)$/);
    if (!m) continue;
    const [, k, v] = m;
    const key = k.toLowerCase();
    if (key === "user-agent") {
      if (!cur || !lastWasAgent) { cur = { agents: [], allow: [], disallow: [] }; groups.push(cur); }
      cur.agents.push(v.toLowerCase());
      lastWasAgent = true;
      continue;
    }
    lastWasAgent = false;
    if (!cur) continue;
    if (key === "allow" && v) cur.allow.push(v);
    if (key === "disallow" && v) cur.disallow.push(v);
  }
  const mine = groups.filter((g) => g.agents.some((a) => a !== "*" && ROBOT_NAME.includes(a)));
  const use = mine.length ? mine : groups.filter((g) => g.agents.includes("*"));
  return { allow: use.flatMap((g) => g.allow), disallow: use.flatMap((g) => g.disallow) };
}

function ruleMatch(path: string, rule: string): number {
  // * als Platzhalter, $ als Ende
  const end = rule.endsWith("$");
  const body = end ? rule.slice(0, -1) : rule;
  const escaped = body.replace(/[.+?^$(){}|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
  const re = new RegExp("^" + escaped + (end ? "$" : ""));
  return re.test(path) ? rule.length : -1;
}

export function robotsAllows(rules: Rules | null, path: string): boolean {
  if (!rules) return true;
  const a = Math.max(-1, ...rules.allow.map((r) => ruleMatch(path, r)));
  const d = Math.max(-1, ...rules.disallow.map((r) => ruleMatch(path, r)));
  return d < 0 || a >= d;
}

async function allowed(url: URL): Promise<boolean> {
  if (BLOCKED_HOSTS.test(url.hostname)) return false;
  const hit = robotsCache.get(url.host);
  let rules: Rules | null;
  if (hit && Date.now() - hit.at < 86_400_000) rules = hit.rules;
  else {
    try {
      const res = await fetch(`${url.protocol}//${url.host}/robots.txt`, { headers: { "User-Agent": UA }, signal: AbortSignal.timeout(10_000) });
      rules = res.ok ? parseRobots(await res.text()) : res.status >= 500 ? { allow: [], disallow: ["/"] } : null;
    } catch { rules = { allow: [], disallow: ["/"] }; } // nicht erreichbar → lieber nicht
    robotsCache.set(url.host, { at: Date.now(), rules });
  }
  return robotsAllows(rules, url.pathname + url.search);
}

// ── Produktdaten aus HTML ─────────────────────────────────────────────────────
const toCents = (v: unknown): number | null => {
  if (v == null) return null;
  const s = String(v).trim().replace(/[^\d.,]/g, "");
  if (!s) return null;
  // „1.299,00“ / „1,299.00“ / „1299.00“ / „1299,00“
  const norm = /,\d{1,2}$/.test(s) ? s.replace(/\./g, "").replace(",", ".") : s.replace(/,/g, "");
  const n = Number(norm);
  return Number.isFinite(n) && n > 0 ? Math.round(n * 100) : null;
};

function flatten(node: unknown, out: Record<string, unknown>[] = []): Record<string, unknown>[] {
  if (Array.isArray(node)) node.forEach((n) => flatten(n, out));
  else if (node && typeof node === "object") {
    const o = node as Record<string, unknown>;
    out.push(o);
    for (const v of Object.values(o)) if (v && typeof v === "object") flatten(v, out);
  }
  return out;
}

const typeIs = (o: Record<string, unknown>, t: string) => [o["@type"]].flat().some((x) => String(x).toLowerCase() === t.toLowerCase());

export function extractOffer(html: string, url: string): Omit<Offer, "checked_at" | "url" | "shop"> {
  const blocks = [...html.matchAll(/<script[^>]+application\/ld\+json[^>]*>([\s\S]*?)<\/script>/gi)].map((m) => m[1]);
  const nodes: Record<string, unknown>[] = [];
  for (const b of blocks) { try { flatten(JSON.parse(b.trim()), nodes); } catch { /* kaputtes JSON-LD überspringen */ } }
  const product = nodes.find((n) => typeIs(n, "Product") || typeIs(n, "ProductGroup"));
  const offers = nodes.filter((n) => typeIs(n, "Offer") || typeIs(n, "AggregateOffer"));
  const offer = offers.find((o) => o.price != null || o.lowPrice != null);
  let price = offer ? toCents(offer.price ?? offer.lowPrice) : null;
  let currency = offer ? String(offer.priceCurrency ?? "EUR") : undefined;
  let available: boolean | null = offer?.availability ? /instock|limitedavailability|preorder/i.test(String(offer.availability)) : null;
  // Versand, falls angegeben
  const ship = nodes.find((n) => typeIs(n, "OfferShippingDetails"));
  const shipRate = ship && typeof ship.shippingRate === "object" ? toCents((ship.shippingRate as Record<string, unknown>).value) : null;
  // Rückfall: Meta-Tags / itemprop
  if (price == null) {
    const meta = html.match(/<meta[^>]+(?:property|name)=["'](?:product:price:amount|og:price:amount)["'][^>]+content=["']([^"']+)["']/i)
      ?? html.match(/<meta[^>]+content=["']([^"']+)["'][^>]+(?:property|name)=["'](?:product:price:amount|og:price:amount)["']/i)
      ?? html.match(/itemprop=["']price["'][^>]*content=["']([^"']+)["']/i);
    price = meta ? toCents(meta[1]) : null;
    if (price != null) currency = "EUR";
  }
  if (available == null) {
    const av = html.match(/(?:product:availability|itemprop=["']availability["'])[^>]*(?:content|href)=["']([^"']+)["']/i);
    if (av) available = /instock|in stock|available|lieferbar/i.test(av[1]);
  }
  const name = (product?.name as string | undefined) ?? html.match(/<title>([^<]{3,200})<\/title>/i)?.[1]?.trim();
  const gtin = (product?.gtin13 ?? product?.gtin ?? product?.gtin14 ?? product?.ean ?? offer?.gtin13 ?? null) as string | null;
  void url;
  return { name: name?.slice(0, 160), price_cents: price, currency, available, gtin: gtin ? String(gtin) : null, shipping_cents: shipRate };
}

const shopName = (u: URL) => u.hostname.replace(/^www\./, "").replace(/\.(de|com|at|eu|net)$/, "");

/** Preis einer Produktseite lesen (robots.txt-konform). */
export async function readOffer(url: string): Promise<Offer> {
  const checked_at = new Date().toISOString();
  let u: URL;
  try { u = new URL(url); } catch { return { url, shop: "?", price_cents: null, available: null, error: "keine gültige Adresse", checked_at }; }
  const base = { url, shop: shopName(u), checked_at };
  if (!(await allowed(u))) return { ...base, price_cents: null, available: null, error: "Shop erlaubt das automatische Lesen nicht" };
  try {
    const res = await fetch(u, { headers: { "User-Agent": UA, "Accept-Language": "de-DE,de;q=0.9", Accept: "text/html" }, redirect: "follow", signal: AbortSignal.timeout(20_000) });
    if (!res.ok) return { ...base, price_cents: null, available: null, error: `Seite antwortet mit ${res.status}` };
    const html = (await res.text()).slice(0, 3_000_000);
    if (/captcha|robot check|access denied|zugriff verweigert/i.test(html.slice(0, 20_000)) && !/application\/ld\+json/i.test(html)) {
      return { ...base, price_cents: null, available: null, error: "Shop blockt automatische Abrufe" };
    }
    const o = extractOffer(html, url);
    return { ...base, ...o, ...(o.price_cents == null ? { error: "kein Preis in den Produktdaten" } : {}) };
  } catch (e) {
    return { ...base, price_cents: null, available: null, error: e instanceof Error ? e.message.slice(0, 120) : String(e) };
  }
}

// ── Beobachtete Produkte mit Preisverlauf ─────────────────────────────────────
export interface Watch {
  id: string;
  user_id: string;
  name: string;
  ean?: string | null;
  target_cents?: number | null;
  urls: string[];
  history: { date: string; shop: string; cents: number; available: boolean | null }[];
  last_alert?: { date: string; cents: number } | null;
  created: string;
}

export class PriceWatch {
  private file: string;
  private list: Watch[];

  constructor(dataDir: string) {
    this.file = join(dataDir, "price-watch.json");
    try { this.list = JSON.parse(readFileSync(this.file, "utf8")); } catch { this.list = []; }
  }

  private save() {
    for (const w of this.list) w.history = w.history.slice(-1500);
    try { writeFileSync(this.file, JSON.stringify(this.list)); } catch { /* egal */ }
  }

  all(userId?: string): Watch[] { return userId ? this.list.filter((w) => w.user_id === userId) : this.list; }

  find(userId: string, q: string): Watch | undefined {
    const n = q.toLowerCase();
    return this.list.find((w) => w.user_id === userId && (w.id === q || w.name.toLowerCase().includes(n) || w.ean === q));
  }

  add(userId: string, a: { name: string; ean?: string | null; urls: string[]; target_cents?: number | null }): Watch {
    const ex = this.find(userId, a.ean || a.name);
    if (ex) {
      ex.urls = [...new Set([...ex.urls, ...a.urls])].slice(0, 15);
      if (a.target_cents !== undefined) ex.target_cents = a.target_cents;
      if (a.ean) ex.ean = a.ean;
      this.save();
      return ex;
    }
    const w: Watch = { id: Math.random().toString(36).slice(2, 10), user_id: userId, name: a.name, ean: a.ean ?? null, target_cents: a.target_cents ?? null, urls: a.urls.slice(0, 15), history: [], created: isoDay(new Date()) };
    this.list.push(w);
    this.save();
    return w;
  }

  remove(userId: string, q: string): boolean {
    const w = this.find(userId, q);
    if (!w) return false;
    this.list = this.list.filter((x) => x !== w);
    this.save();
    return true;
  }

  record(w: Watch, offers: Offer[]): void {
    const day = isoDay(new Date());
    w.history = w.history.filter((h) => h.date !== day);
    for (const o of offers) if (o.price_cents != null) w.history.push({ date: day, shop: o.shop, cents: o.price_cents + (o.shipping_cents ?? 0), available: o.available });
    this.save();
  }

  setAlert(w: Watch, cents: number): void { w.last_alert = { date: isoDay(new Date()), cents }; this.save(); }

  /** Tiefstpreis der letzten `days` Tage (ohne heute) – für „echter Tiefpreis?“. */
  lowBefore(w: Watch, days = 90): number | null {
    const today = isoDay(new Date());
    const from = new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 10);
    const xs = w.history.filter((h) => h.date >= from && h.date < today && h.available !== false).map((h) => h.cents);
    return xs.length ? Math.min(...xs) : null;
  }
}

/** Alle Produktseiten nacheinander lesen – je Shop mit kleiner Pause, damit kein Shop belastet wird. */
export async function readOffers(urls: string[]): Promise<Offer[]> {
  const out: Offer[] = [];
  const lastHit = new Map<string, number>();
  for (const url of urls) {
    let host = "";
    try { host = new URL(url).host; } catch { /* readOffer meldet das */ }
    const wait = (lastHit.get(host) ?? 0) + 3000 - Date.now();
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    out.push(await readOffer(url));
    lastHit.set(host, Date.now());
  }
  return out;
}

/** mydealz-Deals zu einem Suchbegriff (offizieller RSS-Feed). Best effort. */
export async function dealsFor(query: string): Promise<{ title: string; link: string; date: string }[]> {
  try {
    const res = await fetch(`https://www.mydealz.de/rss/search?q=${encodeURIComponent(query)}`, { headers: { "User-Agent": UA }, signal: AbortSignal.timeout(15_000) });
    if (!res.ok) return [];
    const xml = await res.text();
    return [...xml.matchAll(/<item>([\s\S]*?)<\/item>/g)].slice(0, 10).map((m) => ({
      title: (m[1].match(/<title>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/title>/)?.[1] ?? "").trim(),
      link: (m[1].match(/<link>([\s\S]*?)<\/link>/)?.[1] ?? "").trim(),
      date: (m[1].match(/<pubDate>([\s\S]*?)<\/pubDate>/)?.[1] ?? "").trim(),
    })).filter((d) => d.title && d.link);
  } catch (e) {
    log.debug(`mydealz: ${e instanceof Error ? e.message : e}`);
    return [];
  }
}
