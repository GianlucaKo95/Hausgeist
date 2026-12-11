import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isoDay } from "./time.js";

/**
 * Reisen: Buchungen (Flug, Hotel, Bahn, Mietwagen …) aus Mails, zu Reisen gebündelt.
 * Daraus: Check-in-Erinnerung, Vorbereitung eine Woche vorher (Ausweise, Packliste).
 */
export type BookingKind = "flug" | "hotel" | "bahn" | "mietwagen" | "faehre" | "veranstaltung" | "sonstiges";

export interface Booking {
  id: string;
  kind: BookingKind;
  title: string;          // „LH 123 DUS → PMI“, „Hotel Son Vida“
  start: string;          // JJJJ-MM-TT oder JJJJ-MM-TTTHH:MM
  end?: string | null;
  place?: string | null;
  reference?: string | null; // Buchungsnummer
  provider?: string | null;
}

export interface Trip {
  id: string;
  user_id: string;
  title: string;          // „Mallorca Juni 2027“
  start: string;          // JJJJ-MM-TT
  end: string;
  travellers: string[];
  bookings: Booking[];
  notes: string[];
  updated: number;
}

const id = () => Math.random().toString(36).slice(2, 10);
const day = (s: string) => s.slice(0, 10);
const addDays = (d: string, n: number) => { const x = new Date(`${d}T12:00:00Z`); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); };

export class Trips {
  private file: string;
  private list: Trip[];

  constructor(dataDir: string) {
    this.file = join(dataDir, "trips.json");
    try { this.list = JSON.parse(readFileSync(this.file, "utf8")); } catch { this.list = []; }
  }

  private save() {
    // Vergangene Reisen nach einem Jahr vergessen
    const cut = addDays(isoDay(new Date()), -365);
    this.list = this.list.filter((t) => t.end >= cut);
    try { writeFileSync(this.file, JSON.stringify(this.list, null, 1)); } catch { /* egal */ }
  }

  all(userId?: string): Trip[] { return (userId ? this.list.filter((t) => t.user_id === userId) : this.list).sort((a, b) => a.start.localeCompare(b.start)); }

  get(userId: string, q: string): Trip | undefined {
    const n = q.toLowerCase();
    return this.list.find((t) => t.user_id === userId && (t.id === q || t.title.toLowerCase().includes(n)));
  }

  /** Buchung einsortieren: in eine Reise, die zeitlich passt (±2 Tage), sonst neue Reise. */
  addBooking(userId: string, b: Omit<Booking, "id">, tripTitle?: string): { trip: Trip; booking: Booking; isNew: boolean } {
    const s = day(b.start);
    const e = day(b.end || b.start);
    let trip = this.list.find((t) => t.user_id === userId && addDays(t.start, -2) <= e && s <= addDays(t.end, 2));
    const dup = trip?.bookings.find((x) => (b.reference && x.reference === b.reference && x.kind === b.kind && day(x.start) === s) || (x.title === b.title && x.start === b.start));
    if (trip && dup) return { trip, booking: dup, isNew: false };
    const booking: Booking = { ...b, id: id() };
    if (!trip) {
      trip = { id: id(), user_id: userId, title: tripTitle || b.place || b.title, start: s, end: e, travellers: [], bookings: [], notes: [], updated: Date.now() };
      this.list.push(trip);
    }
    trip.bookings.push(booking);
    trip.bookings.sort((a, c) => a.start.localeCompare(c.start));
    if (s < trip.start) trip.start = s;
    if (e > trip.end) trip.end = e;
    if (tripTitle) trip.title = tripTitle;
    trip.updated = Date.now();
    this.save();
    return { trip, booking, isNew: true };
  }

  update(t: Trip, patch: Partial<Pick<Trip, "title" | "travellers" | "notes">>): Trip {
    if (patch.title) t.title = patch.title;
    if (patch.travellers) t.travellers = [...new Set([...t.travellers, ...patch.travellers])];
    if (patch.notes) t.notes = [...t.notes, ...patch.notes].slice(-30);
    t.updated = Date.now();
    this.save();
    return t;
  }

  /** Ganze Reise entfernen (abgesagt, falsch erkannt, doppelt). */
  remove(userId: string, q: string): Trip | undefined {
    const t = this.get(userId, q);
    if (!t) return undefined;
    this.list = this.list.filter((x) => x !== t);
    this.save();
    return t;
  }

  removeBooking(userId: string, bookingId: string): boolean {
    for (const t of this.list.filter((x) => x.user_id === userId)) {
      const n = t.bookings.length;
      t.bookings = t.bookings.filter((b) => b.id !== bookingId);
      if (t.bookings.length < n) {
        if (!t.bookings.length) this.list = this.list.filter((x) => x !== t);
        this.save();
        return true;
      }
    }
    return false;
  }

  /** Reisen, die in genau `days` Tagen beginnen. */
  startingIn(days: number, today = isoDay(new Date())): Trip[] {
    const d = addDays(today, days);
    return this.list.filter((t) => t.start === d);
  }

  /** Flüge mit Abflug in den nächsten `hours` Stunden (nur mit Uhrzeit). */
  flightsWithin(hours: number, now = new Date()): { trip: Trip; booking: Booking }[] {
    const out: { trip: Trip; booking: Booking }[] = [];
    for (const t of this.list) for (const b of t.bookings) {
      if (b.kind !== "flug" || b.start.length < 16) continue;
      const at = Date.parse(`${b.start}:00`);
      if (!Number.isNaN(at) && at > now.getTime() && at - now.getTime() <= hours * 3_600_000) out.push({ trip: t, booking: b });
    }
    return out;
  }
}
