import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { HomeAssistant } from "../adapters/homeassistant.js";
import type { AppUser } from "./checks.js";

type HaState = { entity_id: string; state: string; attributes: Record<string, unknown>; last_changed?: string };
export interface Position { lat: number; lon: number; zone: string; accuracy?: number; updated?: string }

/** Zonennamen vergleichbar machen („Zuhause“ = home). */
export function normZone(z: string): string {
  const s = z.trim().toLowerCase();
  return ["home", "zuhause", "daheim", "zu hause"].includes(s) ? "home" : s === "not_home" ? "unterwegs" : s;
}

/** Hat jemand eine Zone gerade betreten bzw. verlassen? */
export function zoneEdge(prev: string | null, now: string, zone: string, event: "enter" | "leave"): boolean {
  if (prev === null) return false; // erster Blick: nur merken
  const z = normZone(zone);
  const p = normZone(prev);
  const n = normZone(now);
  return event === "enter" ? p !== z && n === z : p === z && n !== z;
}

/** Person-Entität in Home Assistant zur Hausgeist-Person (über die HA-Benutzer-ID). */
export function personFor(user: AppUser, states: HaState[]): HaState | undefined {
  if (!user.ha_user_id) return undefined;
  return states.find((s) => s.entity_id.startsWith("person.") && s.attributes.user_id === user.ha_user_id);
}

export function positionOf(person: HaState | undefined, states: HaState[]): Position | null {
  if (!person) return null;
  const lat = Number(person.attributes.latitude);
  const lon = Number(person.attributes.longitude);
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;
  // Zonenname: „home“ oder der Anzeigename der Zone
  return { lat, lon, zone: person.state, accuracy: Number(person.attributes.gps_accuracy) || undefined };
}

export function zones(states: HaState[]): { name: string; entity_id: string }[] {
  return states.filter((s) => s.entity_id.startsWith("zone.")).map((s) => ({
    name: s.entity_id === "zone.home" ? "home" : String(s.attributes.friendly_name ?? s.entity_id.slice(5)),
    entity_id: s.entity_id,
  }));
}

/**
 * Ortsauflösung (Nominatim) und Fahrzeiten (OSRM) über OpenStreetMap – ohne API-Schlüssel.
 * Adressen werden zwischengespeichert, damit die Dienste nur selten gefragt werden.
 */
export class Travel {
  private cache: Record<string, { lat: number; lon: number } | null | { miss: number }>;
  private readonly cachePath: string;

  constructor(dataDir: string) {
    this.cachePath = join(dataDir, "geocode.json");
    try { this.cache = existsSync(this.cachePath) ? JSON.parse(readFileSync(this.cachePath, "utf8")) : {}; } catch { this.cache = {}; }
  }

  /**
   * Adresse → Koordinaten. Probiert die ganze Angabe und – bei Apple-Orten wie „Praxis Dr. X\nHauptstr. 1, Duisburg“ –
   * nur die Adresszeilen. Fehlschläge (Dienst nicht erreichbar) werden nicht gemerkt, „nicht gefunden“ nur einen Tag.
   */
  async geocode(address: string): Promise<{ lat: number; lon: number } | null> {
    const key = address.trim().toLowerCase();
    const hit = this.cache[key];
    if (hit && "lat" in hit) return hit;
    if (hit && "miss" in hit && Date.now() - hit.miss < 86_400_000) return null;
    const lines = address.split(/\n/).map((l) => l.trim()).filter(Boolean);
    const tries = [...new Set([lines.join(", "), lines.slice(1).join(", "), lines[lines.length - 1]].filter((t) => t && t.length > 3))];
    for (const q of tries) {
      const url = `https://nominatim.openstreetmap.org/search?format=json&limit=1&countrycodes=de,at,ch,nl,be,it,fr&q=${encodeURIComponent(q)}`;
      const res = await fetch(url, { headers: { "User-Agent": "Hausgeist/1.0 (Home-Assistant-Add-on, privat)", "Accept-Language": "de" }, signal: AbortSignal.timeout(10000) });
      if (!res.ok) throw new Error(`Ortssuche nicht erreichbar (${res.status})`);
      const list = (await res.json()) as { lat: string; lon: string }[];
      if (list[0]) {
        const pos = { lat: Number(list[0].lat), lon: Number(list[0].lon) };
        this.cache[key] = pos;
        this.save();
        return pos;
      }
      await new Promise((r) => setTimeout(r, 1100)); // Nominatim: höchstens eine Anfrage pro Sekunde
    }
    this.cache[key] = { miss: Date.now() };
    this.save();
    return null;
  }

  private save(): void {
    try { writeFileSync(this.cachePath, JSON.stringify(this.cache)); } catch { /* Cache ist optional */ }
  }

  /** Fahrzeit in Minuten (ohne Verkehr) und Strecke in km. */
  async route(from: { lat: number; lon: number }, to: { lat: number; lon: number }, mode: "car" | "bike" | "foot"): Promise<{ minutes: number; km: number } | null> {
    const profile = { car: "routed-car/route/v1/driving", bike: "routed-bike/route/v1/bike", foot: "routed-foot/route/v1/foot" }[mode];
    const url = `https://routing.openstreetmap.de/${profile}/${from.lon},${from.lat};${to.lon},${to.lat}?overview=false`;
    const res = await fetch(url, { headers: { "User-Agent": "Hausgeist/1.0" }, signal: AbortSignal.timeout(15000) });
    if (!res.ok) throw new Error(`Routenplaner nicht erreichbar (${res.status})`);
    const body = (await res.json()) as { routes?: { duration: number; distance: number }[] };
    const r = body.routes?.[0];
    return r ? { minutes: Math.round(r.duration / 60), km: Math.round(r.distance / 100) / 10 } : null;
  }

  async minutes(from: { lat: number; lon: number }, to: { lat: number; lon: number }, mode: "car" | "bike" | "foot"): Promise<number | null> {
    return (await this.route(from, to, mode))?.minutes ?? null;
  }
}

/** Online-Termine haben keinen Weg. */
export function isOnlineLocation(location: string): boolean {
  return /https?:\/\/|teams|zoom|webex|google meet|meet\.google|online|telefon|anruf|videocall|skype/i.test(location);
}

/** Wann muss man los? Fahrzeit plus Puffer, bei Auto ohne Verkehrsdaten 15 % Zuschlag. */
export function leaveAt(start: Date, travelMin: number, bufferMin: number, mode: "car" | "bike" | "foot", withTraffic = false): Date {
  const travel = mode === "car" && !withTraffic ? Math.ceil(travelMin * 1.15) : travelMin;
  return new Date(start.getTime() - (travel + bufferMin) * 60_000);
}

export interface Place { name: string; lat: number; lon: number; radius: number }

/** Zonen mit Koordinaten (für die App: Geofences). */
export function places(states: HaState[]): Place[] {
  return states.filter((s) => s.entity_id.startsWith("zone.") && Number.isFinite(Number(s.attributes.latitude)))
    .map((s) => ({
      name: s.entity_id === "zone.home" ? "home" : String(s.attributes.friendly_name ?? s.entity_id.slice(5)),
      lat: Number(s.attributes.latitude), lon: Number(s.attributes.longitude), radius: Number(s.attributes.radius) || 100,
    }));
}

export function distanceM(a: { lat: number; lon: number }, b: { lat: number; lon: number }): number {
  const R = 6371000, rad = Math.PI / 180;
  const dLat = (b.lat - a.lat) * rad, dLon = (b.lon - a.lon) * rad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

/** In welcher Zone liegt ein Punkt? Sonst „not_home“ (unterwegs). */
export function zoneAt(pos: { lat: number; lon: number }, list: Place[]): string {
  const inside = list.map((p) => ({ p, d: distanceM(pos, p) })).filter((x) => x.d <= x.p.radius).sort((a, b) => a.d - b.d);
  return inside[0]?.p.name ?? "not_home";
}

/**
 * Standort aus der Hausgeist-App (funktioniert auch ohne VPN). Liegt nur auf dem Pi,
 * nicht in Supabase, und gilt nur für die eigene Person.
 */
export class Positions {
  private readonly path: string;
  private data: Record<string, { lat?: number; lon?: number; accuracy?: number; zone: string; at: number; posAt?: number }>;

  constructor(dataDir: string) {
    this.path = join(dataDir, "positions.json");
    try { this.data = JSON.parse(readFileSync(this.path, "utf8")); } catch { this.data = {}; }
  }

  private save(): void {
    writeFileSync(this.path, JSON.stringify(this.data), { mode: 0o600 });
  }

  update(userId: string, pos: { lat: number; lon: number; accuracy?: number }, zone: string): void {
    this.data[userId] = { ...pos, zone, at: Date.now(), posAt: Date.now() };
    this.save();
  }

  /** Geofence-Ereignis der App: Zone betreten/verlassen. */
  zoneEvent(userId: string, zone: string, event: "enter" | "leave"): void {
    const cur = this.data[userId];
    if (event === "enter") this.data[userId] = { ...cur, zone, at: Date.now() };
    else if (!cur || normZone(cur.zone) === normZone(zone)) this.data[userId] = { ...cur, zone: "not_home", at: Date.now() };
    this.save();
  }

  /** Wie alt ist die letzte genaue Position (Koordinaten)? Unendlich, wenn keine. */
  posAge(userId: string): number {
    const p = this.data[userId];
    const t = p?.posAt ?? (p?.lat !== undefined ? p.at : undefined);
    return t === undefined ? Infinity : Date.now() - t;
  }

  get(userId: string, maxAgeMs = 12 * 3600_000) {
    const p = this.data[userId];
    return p && Date.now() - p.at <= maxAgeMs ? p : undefined;
  }

  clear(userId: string): void {
    delete this.data[userId];
    delete this.etas[userId];
    delete this.wants[userId];
    this.save();
  }

  // ── Fahrzeiten vom iPhone (Apple Karten, mit aktuellem Verkehr) ──────────
  // Nur im Speicher: Ziele, für die der Hausgeist gern eine Fahrzeit hätte, und die Antworten der App.
  private wants: Record<string, Record<string, { address: string; lat?: number; lon?: number; until: number }>> = {};
  private etas: Record<string, Record<string, AppleEta>> = {};
  /** Stille Mitteilung an die App: „schick Standort und Fahrzeiten“ (wird in index.ts gesetzt). */
  wake?: (userId: string) => Promise<boolean>;

  /** Ziel vormerken – die App rechnet es beim nächsten Standort-Update mit Apple Karten. */
  want(userId: string, address: string, geo?: { lat: number; lon: number } | null, ttlMs = 15 * 60_000): void {
    const m = (this.wants[userId] ??= {});
    m[etaKey(address)] = { address, lat: geo?.lat, lon: geo?.lon, until: Date.now() + ttlMs };
  }

  wanted(userId: string): { key: string; address: string; lat?: number; lon?: number }[] {
    const m = this.wants[userId] ?? {};
    for (const [k, v] of Object.entries(m)) if (v.until < Date.now()) delete m[k];
    return Object.entries(m).slice(0, 8).map(([key, v]) => ({ key, address: v.address, lat: v.lat, lon: v.lon }));
  }

  setEtas(userId: string, list: { key: string; minutes: number; km?: number; name?: string; lat?: number; lon?: number }[]): void {
    const m = (this.etas[userId] ??= {});
    for (const e of list) {
      if (typeof e.key !== "string" || !Number.isFinite(e.minutes) || e.minutes < 0 || e.minutes > 24 * 60) continue;
      m[e.key] = { minutes: Math.round(e.minutes), km: e.km, name: e.name, lat: e.lat, lon: e.lon, at: Date.now() };
    }
  }

  eta(userId: string, address: string, maxAgeMs = 15 * 60_000): AppleEta | undefined {
    const e = this.etas[userId]?.[etaKey(address)];
    return e && Date.now() - e.at <= maxAgeMs ? e : undefined;
  }

  /** Fahrzeit vom iPhone holen: vormerken, App wecken und kurz warten. */
  async askPhone(userId: string, address: string, geo?: { lat: number; lon: number } | null, waitMs = 25_000): Promise<AppleEta | undefined> {
    const fresh = this.eta(userId, address, 10 * 60_000);
    if (fresh) return fresh;
    this.want(userId, address, geo, 5 * 60_000);
    if (!this.wake || !(await this.wake(userId).catch(() => false))) return undefined;
    const until = Date.now() + waitMs;
    while (Date.now() < until) {
      await new Promise((r) => setTimeout(r, 1000));
      const e = this.eta(userId, address, 60_000);
      if (e) return e;
    }
    return undefined;
  }
}

export interface AppleEta { minutes: number; km?: number; name?: string; lat?: number; lon?: number; at: number }

export function etaKey(address: string): string {
  return address.trim().toLowerCase().replace(/\s+/g, " ");
}

/**
 * Aktuelle Zone/Position: zuerst aus der Hausgeist-App, sonst aus Home Assistant.
 * Koordinaten zählen nur, wenn sie frisch sind (posMaxAgeMs). Sonst gilt – solange man in einer
 * bekannten Zone ist (Geofence meldet das Verlassen zuverlässig) – deren Mittelpunkt.
 */
export function whereIs(user: AppUser, positions: Positions, states: HaState[], posMaxAgeMs = 2 * 3_600_000): { zone: string; pos: { lat: number; lon: number } | null; source: "app" | "ha"; exact: boolean; ageMin: number | null } | null {
  const app = positions.get(user.id);
  const person = personFor(user, states);
  const zonePos = (zone: string) => {
    if (normZone(zone) === "unterwegs") return null;
    const p = places(states).find((x) => normZone(x.name) === normZone(zone));
    return p ? { lat: p.lat, lon: p.lon } : null;
  };
  if (app) {
    const age = positions.posAge(user.id);
    const fresh = app.lat !== undefined && app.lon !== undefined && age <= posMaxAgeMs;
    const pos = fresh ? { lat: app.lat!, lon: app.lon! } : zonePos(app.zone);
    return { zone: app.zone, pos, source: "app", exact: fresh, ageMin: Number.isFinite(age) ? Math.round(age / 60_000) : null };
  }
  if (!person) return null;
  const exact = positionOf(person, states);
  return { zone: person.state, pos: exact ?? zonePos(person.state), source: "ha", exact: Boolean(exact), ageMin: null };
}
