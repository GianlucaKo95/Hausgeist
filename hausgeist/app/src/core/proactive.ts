import { randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isoDay, clockTime } from "./time.js";

/**
 * Proaktive Hinweise: Budget pro Person und Tag, Nachtruhe, keine Wiederholungen,
 * Rückmeldungen („hilfreich“ / „nicht nötig“) und Nachhaken-Punkte aus Gesprächen.
 * Liegt als JSON auf dem Pi (keine Datenbank-Änderung nötig).
 */

export interface ProactiveSettings { enabled: boolean; max_per_day: number; quiet_start: string; quiet_end: string; times: string[] }

export interface SentHint {
  id: string;
  user_id: string;
  at: string;
  kind: string;
  key: string;
  text: string;
  conv_id?: string;
  /** false = normale Mitteilung (Erinnerung, Überblick …), zählt nicht zum Tageslimit der proaktiven Hinweise */
  budget?: boolean;
  feedback?: "yes" | "no";
  note?: string;
}

export interface FollowUp {
  id: string;
  user_id: string;
  about: string;
  due: string;
  created: string;
  conv_id?: string;
  done?: boolean;
}

interface Store {
  sent: SentHint[];
  followups: FollowUp[];
  /** Person → Art (oder "*") → bis wann stumm (ISO) */
  muted: Record<string, Record<string, string>>;
  /** Person → Arten, die sie ausdrücklich nicht mehr möchte */
  blocked: Record<string, string[]>;
}

const DAY = 86_400_000;

/** Kalendertag in Berlin (YYYY-MM-DD). */
export const berlinDay = (d: Date) => isoDay(d);
const berlinTime = (d: Date) => clockTime(d);

/** Nachtruhe über Mitternacht hinweg, z. B. 21:30–07:00. */
export function inQuietHours(time: string, start: string, end: string): boolean {
  if (!start || !end || start === end) return false;
  return start < end ? time >= start && time < end : time >= start || time < end;
}

export class ProactiveHub {
  private readonly file: string;
  private store: Store;

  constructor(dataDir: string, private readonly settings: () => ProactiveSettings) {
    this.file = join(dataDir, "proactive.json");
    this.store = this.load();
  }

  private load(): Store {
    try {
      const s = JSON.parse(readFileSync(this.file, "utf8")) as Partial<Store>;
      return { sent: s.sent ?? [], followups: s.followups ?? [], muted: s.muted ?? {}, blocked: s.blocked ?? {} };
    } catch {
      return { sent: [], followups: [], muted: {}, blocked: {} };
    }
  }

  private save(): void {
    const cutoff = Date.now() - 60 * DAY;
    this.store.sent = this.store.sent.filter((s) => Date.parse(s.at) > cutoff).slice(-500);
    this.store.followups = this.store.followups.filter((f) => !f.done || Date.parse(f.due) > Date.now() - 14 * DAY);
    try { writeFileSync(this.file, JSON.stringify(this.store, null, 1)); } catch { /* nächster Versuch */ }
  }

  get enabled(): boolean { return this.settings().enabled; }

  /** Wie viele Hinweise heute noch gehen (Nachtruhe → 0). */
  budgetLeft(userId: string, now = new Date()): number {
    const s = this.settings();
    if (!s.enabled) return 0;
    if (inQuietHours(berlinTime(now), s.quiet_start, s.quiet_end)) return 0;
    if (this.isMuted(userId, "*", now)) return 0;
    const today = berlinDay(now);
    const used = this.store.sent.filter((x) => x.user_id === userId && x.budget !== false && berlinDay(new Date(x.at)) === today).length;
    return Math.max(0, s.max_per_day - used);
  }

  private isMuted(userId: string, kind: string, now = new Date()): boolean {
    const m = this.store.muted[userId] ?? {};
    const until = m[kind] ?? m["*"];
    return Boolean(until && Date.parse(until) > now.getTime());
  }

  /**
   * Gelernt aus Rückmeldungen: Eine Art bleibt stumm, wenn die Person sie ausdrücklich nicht möchte
   * oder in 30 Tagen mindestens zweimal „nicht nötig“ und nie „hilfreich“ gesagt hat.
   */
  suppressed(userId: string, kind: string, now = new Date()): boolean {
    if ((this.store.blocked[userId] ?? []).includes(kind)) return true;
    if (this.isMuted(userId, kind, now)) return true;
    const recent = this.store.sent.filter((s) => s.user_id === userId && s.kind === kind && Date.parse(s.at) > now.getTime() - 30 * DAY);
    const no = recent.filter((s) => s.feedback === "no").length;
    const yes = recent.filter((s) => s.feedback === "yes").length;
    return no >= 2 && yes === 0;
  }

  /** Wurde dasselbe (gleicher Schlüssel) schon gemeldet? */
  seen(userId: string, key: string, withinMs = 7 * DAY): boolean {
    return this.store.sent.some((s) => s.user_id === userId && s.key === key && Date.parse(s.at) > Date.now() - withinMs);
  }

  /** Darf jetzt ein Hinweis dieser Art raus? */
  allowed(userId: string, kind: string, key: string, now = new Date()): boolean {
    return this.budgetLeft(userId, now) > 0 && !this.suppressed(userId, kind, now) && !this.seen(userId, key);
  }

  record(h: Omit<SentHint, "id" | "at">): SentHint {
    const entry: SentHint = { ...h, id: randomUUID(), at: new Date().toISOString() };
    this.store.sent.push(entry);
    this.save();
    return entry;
  }

  /** Rückmeldung zu einem Hinweis (per Knopf in der Mitteilung oder im Chat). */
  feedback(userId: string, ref: string | "last", helpful: boolean, note?: string): SentHint | null {
    const mine = this.store.sent.filter((s) => s.user_id === userId);
    const hit = ref === "last" ? mine[mine.length - 1] : mine.find((s) => s.id === ref || s.conv_id === ref);
    if (!hit) return null;
    hit.feedback = helpful ? "yes" : "no";
    if (note) hit.note = note.slice(0, 300);
    this.save();
    return hit;
  }

  /** Eine Art dauerhaft abbestellen (oder wieder erlauben). */
  block(userId: string, kind: string, on: boolean): void {
    const list = new Set(this.store.blocked[userId] ?? []);
    if (on) list.add(kind); else list.delete(kind);
    this.store.blocked[userId] = [...list];
    this.save();
  }

  /** Stumm schalten bis zu einem Zeitpunkt ("*" = alle proaktiven Hinweise). */
  mute(userId: string, kind: string, until: Date): void {
    this.store.muted[userId] = { ...(this.store.muted[userId] ?? {}), [kind]: until.toISOString() };
    this.save();
  }

  /** Heute schon Gemeldetes (für die Mitdenk-Runde, damit nichts doppelt kommt). */
  today(userId: string, now = new Date()): SentHint[] {
    const d = berlinDay(now);
    return this.store.sent.filter((s) => s.user_id === userId && s.budget !== false && berlinDay(new Date(s.at)) === d);
  }

  /** Kurzfassung der Rückmeldungen – geht in die Mitdenk-Runde, damit der Hausgeist daraus lernt. */
  learning(userId: string): string {
    const recent = this.store.sent.filter((s) => s.user_id === userId && s.feedback && Date.parse(s.at) > Date.now() - 45 * DAY).slice(-20);
    const lines: string[] = [];
    const yes = recent.filter((s) => s.feedback === "yes");
    const no = recent.filter((s) => s.feedback === "no");
    if (yes.length) lines.push(`Hilfreich fand die Person: ${yes.map((s) => `[${s.kind}] ${s.text.slice(0, 90)}${s.note ? ` (${s.note})` : ""}`).join(" | ")}`);
    if (no.length) lines.push(`Nicht nötig fand die Person: ${no.map((s) => `[${s.kind}] ${s.text.slice(0, 90)}${s.note ? ` (${s.note})` : ""}`).join(" | ")}`);
    const blocked = this.store.blocked[userId] ?? [];
    if (blocked.length) lines.push(`Ausdrücklich abbestellt: ${blocked.join(", ")}`);
    return lines.join("\n");
  }

  // ── Nachhaken ──────────────────────────────────────────────────────────
  addFollowUp(f: Omit<FollowUp, "id" | "created">): FollowUp | null {
    const same = this.store.followups.find((x) => x.user_id === f.user_id && !x.done && x.about.toLowerCase() === f.about.toLowerCase());
    if (same) return null;
    const entry: FollowUp = { ...f, id: randomUUID(), created: new Date().toISOString() };
    this.store.followups.push(entry);
    this.save();
    return entry;
  }

  dueFollowUps(userId: string, now = new Date()): FollowUp[] {
    return this.store.followups.filter((f) => f.user_id === userId && !f.done && Date.parse(f.due) <= now.getTime());
  }

  openFollowUps(userId: string): FollowUp[] {
    return this.store.followups.filter((f) => f.user_id === userId && !f.done);
  }

  completeFollowUps(ids: string[]): void {
    for (const f of this.store.followups) if (ids.includes(f.id)) f.done = true;
    this.save();
  }
}

/** Art-Kennung aus der letzten Zeile „[art: …]“ lesen und aus dem Text entfernen. */
export function splitKind(reply: string, fallback = "mitdenken"): { text: string; kind: string } {
  const m = reply.match(/\n?\s*\[art:\s*([a-zäöüß0-9 _-]{2,30})\]\s*$/i);
  if (!m) return { text: reply.trim(), kind: fallback };
  return { text: reply.slice(0, m.index).trim(), kind: m[1].trim().toLowerCase().replace(/\s+/g, "-") };
}
