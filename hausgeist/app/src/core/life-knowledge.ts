import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isoDay } from "./time.js";

const berlinDay = () => isoDay(new Date());

/**
 * Lebenswissen des Haushalts: Menschen (Geburtstage, Interessen, Geschenke) und Dinge
 * (Geräte, Fahrzeuge, Garantien, Fristen wie TÜV). Liegt als JSON unter /data – keine Datenbank.
 * Die Agenten füllen es selbst (Chat, Mails, Belege) und handeln daraus vorausschauend.
 */
export interface Person {
  id: string;
  name: string;
  relation: string;           // „Schwester“, „Kollege“, „Sohn“ …
  birthday?: string | null;   // MM-DD oder JJJJ-MM-TT
  interests: string[];
  notes: string[];            // Größen, Vorlieben, Abneigungen …
  user_id?: string | null;    // ist die Person selbst Hausgeist-Nutzer? Dann sieht sie ihre Geschenke nicht.
  updated: number;
}

export interface GiftEntry { id: string; person_id: string; text: string; occasion?: string; year?: number; at: number; by?: string; given?: boolean }

export interface Asset {
  id: string;
  name: string;
  kind: string;                // gerät | fahrzeug | möbel | werkzeug | sonstiges
  owner_id?: string | null;
  bought?: string | null;      // JJJJ-MM-TT
  price_cents?: number | null;
  shop?: string | null;
  serial?: string | null;
  warranty_until?: string | null;
  dues: { label: string; date: string }[]; // TÜV, Inspektion, Filterwechsel …
  notes: string[];
  source?: string;             // „Beleg MediaMarkt 2026-11-03“
  updated: number;
}

interface Store { people: Person[]; gifts: GiftEntry[]; assets: Asset[]; notified: Record<string, number> }

const id = () => Math.random().toString(36).slice(2, 10);
const norm = (s: string) => s.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]/g, "");
const uniq = (a: string[]) => {
  const m = new Map<string, string>();
  for (const x of a) if (x.trim() && !m.has(norm(x))) m.set(norm(x), x.trim());
  return [...m.values()];
};

export class LifeKnowledge {
  private file: string;
  private s: Store;

  constructor(dataDir: string) {
    this.file = join(dataDir, "life.json");
    try { this.s = JSON.parse(readFileSync(this.file, "utf8")); } catch { this.s = { people: [], gifts: [], assets: [], notified: {} }; }
    this.s.people ??= []; this.s.gifts ??= []; this.s.assets ??= []; this.s.notified ??= {};
  }

  private save() { try { writeFileSync(this.file, JSON.stringify(this.s, null, 1)); } catch { /* egal */ } }

  // ── Menschen ─────────────────────────────────────────────────────────────
  findPerson(q: string): Person | undefined {
    const n = norm(q);
    return this.s.people.find((p) => p.id === q) ?? this.s.people.find((p) => norm(p.name) === n)
      ?? this.s.people.find((p) => norm(p.name).startsWith(n) || norm(p.relation) === n);
  }

  upsertPerson(a: { name: string; relation?: string; birthday?: string | null; interests?: string[]; notes?: string[]; user_id?: string | null }): Person {
    let p = this.findPerson(a.name);
    if (!p) {
      p = { id: id(), name: a.name.trim(), relation: a.relation ?? "", interests: [], notes: [], updated: Date.now() };
      this.s.people.push(p);
    }
    if (a.relation) p.relation = a.relation;
    if (a.birthday !== undefined) p.birthday = normBirthday(a.birthday);
    if (a.interests) p.interests = uniq([...p.interests, ...a.interests]).slice(-30);
    if (a.notes) p.notes = uniq([...p.notes, ...a.notes]).slice(-30);
    if (a.user_id !== undefined) p.user_id = a.user_id;
    p.updated = Date.now();
    this.save();
    return p;
  }

  removePersonFact(personQ: string, text: string): boolean {
    const p = this.findPerson(personQ);
    if (!p) return false;
    const n = norm(text);
    const before = p.interests.length + p.notes.length;
    p.interests = p.interests.filter((x) => !norm(x).includes(n));
    p.notes = p.notes.filter((x) => !norm(x).includes(n));
    this.save();
    return p.interests.length + p.notes.length < before;
  }

  people(): Person[] { return this.s.people; }

  /** Person ganz entfernen (doppelt/falsch angelegt). Geschenke gehen an `giftsTo`, sonst mit weg. */
  removePerson(q: string, giftsTo?: string): { removed: string; gifts_moved: number } | null {
    const p = this.findPerson(q);
    if (!p) return null;
    const target = giftsTo ? this.findPerson(giftsTo) : undefined;
    if (giftsTo && (!target || target === p)) throw new Error(`Ziel „${giftsTo}“ nicht gefunden`);
    let moved = 0;
    if (target) for (const g of this.s.gifts) if (g.person_id === p.id) { g.person_id = target.id; moved++; }
    this.s.gifts = this.s.gifts.filter((g) => g.person_id !== p.id);
    this.s.people = this.s.people.filter((x) => x !== p);
    this.save();
    return { removed: p.name, gifts_moved: moved };
  }

  /** Geschenke einer Person – für sie selbst unsichtbar (Überraschung). */
  giftsFor(personId: string, viewerId: string): GiftEntry[] {
    const p = this.s.people.find((x) => x.id === personId);
    if (p?.user_id && p.user_id === viewerId) return [];
    return this.s.gifts.filter((g) => g.person_id === personId);
  }

  addGift(personId: string, text: string, opts: { given?: boolean; occasion?: string; year?: number; by?: string }): GiftEntry {
    const dup = this.s.gifts.find((g) => g.person_id === personId && norm(g.text) === norm(text));
    if (dup) { Object.assign(dup, { given: opts.given ?? dup.given, occasion: opts.occasion ?? dup.occasion, year: opts.year ?? dup.year }); this.save(); return dup; }
    const g: GiftEntry = { id: id(), person_id: personId, text: text.trim(), at: Date.now(), ...opts };
    this.s.gifts.push(g);
    this.save();
    return g;
  }

  removeGift(giftId: string): boolean {
    const n = this.s.gifts.length;
    this.s.gifts = this.s.gifts.filter((g) => g.id !== giftId);
    this.save();
    return this.s.gifts.length < n;
  }

  // ── Dinge ────────────────────────────────────────────────────────────────
  findAsset(q: string): Asset | undefined {
    const n = norm(q);
    return this.s.assets.find((a) => a.id === q) ?? this.s.assets.find((a) => norm(a.name) === n)
      ?? this.s.assets.find((a) => norm(a.name).includes(n) || (a.serial && norm(a.serial) === n));
  }

  upsertAsset(a: Partial<Omit<Asset, "id" | "updated" | "dues" | "notes">> & { name: string; dues?: { label: string; date: string }[]; notes?: string[] }): { asset: Asset; isNew: boolean } {
    let x = this.findAsset(a.name);
    const isNew = !x;
    if (!x) {
      x = { id: id(), name: a.name.trim(), kind: a.kind ?? "gerät", dues: [], notes: [], updated: Date.now() };
      this.s.assets.push(x);
    }
    for (const k of ["kind", "owner_id", "bought", "price_cents", "shop", "serial", "warranty_until", "source"] as const) {
      if (a[k] !== undefined && a[k] !== null && a[k] !== "") (x as unknown as Record<string, unknown>)[k] = a[k];
    }
    if (a.dues) {
      for (const d of a.dues) {
        const e = x.dues.find((y) => norm(y.label) === norm(d.label));
        if (e) e.date = d.date; else x.dues.push({ ...d });
      }
    }
    if (a.notes) x.notes = uniq([...x.notes, ...a.notes]).slice(-20);
    x.updated = Date.now();
    this.save();
    return { asset: x, isNew };
  }

  removeAsset(q: string): boolean {
    const a = this.findAsset(q);
    if (!a) return false;
    this.s.assets = this.s.assets.filter((x) => x !== a);
    this.save();
    return true;
  }

  assets(): Asset[] { return this.s.assets; }

  // ── Fälliges ─────────────────────────────────────────────────────────────
  /** Einmal pro Schlüssel melden (Geburtstag pro Jahr, Garantie pro Datum …). */
  once(key: string): boolean {
    if (this.s.notified[key]) return false;
    this.s.notified[key] = Date.now();
    // Alte Schlüssel nach 400 Tagen vergessen
    for (const [k, t] of Object.entries(this.s.notified)) if (Date.now() - t > 400 * 86_400_000) delete this.s.notified[k];
    this.save();
    return true;
  }

  /** Geburtstage in genau `days` Tagen (heute = 0). */
  birthdaysIn(days: number, today = berlinDay()): Person[] {
    const target = addDays(today, days).slice(5);
    return this.s.people.filter((p) => p.birthday && p.birthday.slice(-5) === target);
  }

  /** Fälligkeiten (Garantieende, TÜV …) in genau `days` Tagen. */
  duesIn(days: number, today = berlinDay()): { asset: Asset; label: string; date: string }[] {
    const target = addDays(today, days);
    const out: { asset: Asset; label: string; date: string }[] = [];
    for (const a of this.s.assets) {
      if (a.warranty_until === target) out.push({ asset: a, label: "Garantie/Gewährleistung endet", date: target });
      for (const d of a.dues) if (d.date === target) out.push({ asset: a, label: d.label, date: target });
    }
    return out;
  }
}

export function addDays(day: string, n: number): string {
  const d = new Date(`${day}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/** „3.5.“, „03.05.1990“, „1990-05-03“, „05-03“ → „05-03“ bzw. „1990-05-03“ */
export function normBirthday(v: string | null): string | null {
  if (!v) return null;
  const t = v.trim();
  let m = t.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
  if (m) return `${m[1]}-${m[2].padStart(2, "0")}-${m[3].padStart(2, "0")}`;
  m = t.match(/^(\d{1,2})-(\d{1,2})$/);
  if (m) return `${m[1].padStart(2, "0")}-${m[2].padStart(2, "0")}`;
  m = t.match(/^(\d{1,2})\.(\d{1,2})\.?(\d{2,4})?$/);
  if (m) {
    const md = `${m[2].padStart(2, "0")}-${m[1].padStart(2, "0")}`;
    if (!m[3]) return md;
    return `${m[3].length === 2 ? (Number(m[3]) > 30 ? "19" : "20") + m[3] : m[3]}-${md}`;
  }
  return null;
}

/** Gewährleistungs-/Garantieende aus Kaufdatum und Monaten. */
export function warrantyEnd(bought: string | null | undefined, months: number | null | undefined): string | null {
  if (!bought || !months) return null;
  const d = new Date(`${bought}T12:00:00Z`);
  if (Number.isNaN(d.getTime())) return null;
  d.setUTCMonth(d.getUTCMonth() + months);
  return d.toISOString().slice(0, 10);
}
