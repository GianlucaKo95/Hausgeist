import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Selbst-Wecker und Anpassungen der Agenten. Beides liegt als kleine JSON-Datei auf dem Pi –
 * keine neuen Tabellen in Supabase nötig.
 */

export type Repeat = "none" | "daily" | "weekdays" | "weekly";

export interface Wakeup {
  id: string;
  user_id: string;
  at: string;
  instruction: string;
  /** Welcher Bereich sich geweckt hat (nur zur Einordnung) */
  agent: string;
  repeat: Repeat;
  created: string;
}

export interface Adjustment {
  id: string;
  /** Agent-Schlüssel (family, finance, …), "koordinator" oder "alle" */
  agent: string;
  /** null = gilt für den ganzen Haushalt */
  user_id: string | null;
  text: string;
  by: string;
  created: string;
}

class JsonStore<T extends { id: string }> {
  constructor(private readonly path: string) {}
  all(): T[] {
    try { return existsSync(this.path) ? JSON.parse(readFileSync(this.path, "utf8")) : []; } catch { return []; }
  }
  save(items: T[]): void {
    writeFileSync(this.path, JSON.stringify(items, null, 1), { mode: 0o600 });
  }
}

export function nextAt(from: Date, repeat: Repeat): Date | null {
  const d = new Date(from);
  switch (repeat) {
    case "daily": d.setDate(d.getDate() + 1); return d;
    case "weekly": d.setDate(d.getDate() + 7); return d;
    case "weekdays":
      do d.setDate(d.getDate() + 1); while (d.getDay() === 0 || d.getDay() === 6);
      return d;
    default: return null;
  }
}

export class Wakeups {
  private readonly store: JsonStore<Wakeup>;
  constructor(dataDir: string) {
    this.store = new JsonStore(join(dataDir, "wakeups.json"));
  }

  list(userId?: string): Wakeup[] {
    return this.store.all().filter((w) => !userId || w.user_id === userId).sort((a, b) => a.at.localeCompare(b.at));
  }

  add(w: Omit<Wakeup, "id" | "created">): Wakeup {
    const all = this.store.all();
    if (all.filter((x) => x.user_id === w.user_id).length >= 50) throw new Error("Zu viele geplante Weckzeiten (max. 50) – erst alte löschen");
    const item: Wakeup = { ...w, id: randomUUID(), created: new Date().toISOString() };
    all.push(item);
    this.store.save(all);
    return item;
  }

  remove(id: string, userId: string): boolean {
    const all = this.store.all();
    const rest = all.filter((w) => !(w.id === id && w.user_id === userId));
    this.store.save(rest);
    return rest.length !== all.length;
  }

  /** Fällige Weckzeiten holen und sofort weiterschieben bzw. entfernen (läuft so nie doppelt). */
  takeDue(now = new Date()): Wakeup[] {
    const all = this.store.all();
    const due: Wakeup[] = [];
    const keep: Wakeup[] = [];
    for (const w of all) {
      if (Date.parse(w.at) > now.getTime()) { keep.push(w); continue; }
      // Nach einem längeren Ausfall nichts Uraltes nachholen
      if (now.getTime() - Date.parse(w.at) < 6 * 3_600_000) due.push(w);
      let next = nextAt(new Date(w.at), w.repeat);
      while (next && next.getTime() <= now.getTime()) next = nextAt(next, w.repeat);
      if (next) keep.push({ ...w, at: next.toISOString() });
    }
    if (due.length || keep.length !== all.length) this.store.save(keep);
    return due;
  }
}

/** Auslöser für ereignisgesteuertes Wecken. */
export type Trigger =
  | { type: "ha_state"; entity_id: string; condition: "below" | "above" | "equals" | "not_equals" | "changes"; value?: string; for_minutes?: number }
  | { type: "zone"; zone: string; event: "enter" | "leave" }
  | { type: "mail"; from?: string; subject?: string; mailbox?: string };

export interface EventWakeup {
  id: string;
  user_id: string;
  trigger: Trigger;
  instruction: string;
  agent: string;
  /** true = bei jedem Eintreten (mit Pause), false = einmal und dann weg */
  every_time: boolean;
  expires: string;
  created: string;
  /** Letzter beobachteter Zustand (für „ändert sich“ und Orts-Wechsel) */
  last?: string | null;
  /** Bedingung erfüllt seit (ms) – für „seit X Minuten“ */
  since?: number | null;
  /** Bedingung war zwischendurch nicht erfüllt → darf wieder auslösen */
  armed?: boolean;
  fired_at?: string | null;
  fired_count: number;
}

export class EventWakeups {
  private readonly store: JsonStore<EventWakeup>;
  constructor(dataDir: string) {
    this.store = new JsonStore(join(dataDir, "event-wakeups.json"));
  }

  /** Alle gültigen (abgelaufene werden dabei entfernt). */
  list(userId?: string): EventWakeup[] {
    const all = this.store.all();
    const valid = all.filter((w) => Date.parse(w.expires) > Date.now());
    if (valid.length !== all.length) this.store.save(valid);
    return valid.filter((w) => !userId || w.user_id === userId);
  }

  add(w: Omit<EventWakeup, "id" | "created" | "fired_count" | "armed">): EventWakeup {
    const all = this.list();
    if (all.filter((x) => x.user_id === w.user_id).length >= 50) throw new Error("Zu viele Auslöser (max. 50) – erst alte löschen");
    const item: EventWakeup = { ...w, id: randomUUID(), created: new Date().toISOString(), fired_count: 0, armed: true };
    this.store.save([...this.store.all(), item]);
    return item;
  }

  update(id: string, patch: Partial<EventWakeup>): void {
    this.store.save(this.store.all().map((w) => (w.id === id ? { ...w, ...patch } : w)));
  }

  remove(id: string, userId?: string): boolean {
    const all = this.store.all();
    const rest = all.filter((w) => !(w.id === id && (!userId || w.user_id === userId)));
    this.store.save(rest);
    return rest.length !== all.length;
  }
}

/** Beschreibung eines Auslösers in Worten. */
export function describeTrigger(t: Trigger): string {
  switch (t.type) {
    case "ha_state": {
      const cond = { below: `unter ${t.value}`, above: `über ${t.value}`, equals: `= ${t.value}`, not_equals: `≠ ${t.value}`, changes: "ändert sich" }[t.condition];
      return `${t.entity_id} ${cond}${t.for_minutes ? ` (seit ${t.for_minutes} Min.)` : ""}`;
    }
    case "zone": return `${t.event === "enter" ? "ankommen in" : "verlassen von"} ${t.zone}`;
    case "mail": return `neue Mail${t.from ? ` von „${t.from}“` : ""}${t.subject ? ` mit „${t.subject}“ im Betreff` : ""}${t.mailbox ? ` in ${t.mailbox}` : ""}`;
  }
}

export class AgentTuning {
  private readonly store: JsonStore<Adjustment>;
  constructor(dataDir: string) {
    this.store = new JsonStore(join(dataDir, "agent-adjustments.json"));
  }

  list(userId?: string): Adjustment[] {
    return this.store.all().filter((a) => !userId || a.user_id === null || a.user_id === userId);
  }

  add(a: Omit<Adjustment, "id" | "created">): Adjustment {
    const all = this.store.all();
    if (all.length >= 200) throw new Error("Zu viele Anpassungen – erst alte entfernen");
    const item: Adjustment = { ...a, text: a.text.trim().slice(0, 600), id: randomUUID(), created: new Date().toISOString() };
    all.push(item);
    this.store.save(all);
    return item;
  }

  remove(id: string, userId: string, isAdmin: boolean): boolean {
    const all = this.store.all();
    const rest = all.filter((a) => !(a.id === id && (a.user_id === userId || (a.user_id === null && isAdmin))));
    this.store.save(rest);
    return rest.length !== all.length;
  }

  /** Text für den Prompt eines Agenten – Haushalts- und persönliche Anpassungen, persönliche zuletzt (haben Vorrang). */
  promptFor(agent: string, userId: string): string {
    const items = this.list(userId).filter((a) => a.agent === agent || a.agent === "alle");
    if (!items.length) return "";
    const lines = items
      .sort((a, b) => (a.user_id === null ? 0 : 1) - (b.user_id === null ? 0 : 1) || a.created.localeCompare(b.created))
      .map((a) => `- ${a.text}${a.user_id === null ? " (Haushalt)" : ""}`);
    return `\n\nAnpassungen, die der Haushalt dir im Chat gegeben hat (gelten vor deinen Standardgewohnheiten, aber nie vor den Sicherheitsregeln und Freigaben):\n${lines.join("\n")}`;
  }
}

type Stores = { wakeups: Wakeups; events: EventWakeups; tuning: AgentTuning };
const cache = new Map<string, Stores>();

/** Eine Instanz je Datenverzeichnis (Werkzeuge, Master und Routinen teilen sie). */
export function tuningStores(dataDir: string): Stores {
  let s = cache.get(dataDir);
  if (!s) { s = { wakeups: new Wakeups(dataDir), events: new EventWakeups(dataDir), tuning: new AgentTuning(dataDir) }; cache.set(dataDir, s); }
  return s;
}
