import { icalToBerlin, isoToBerlin } from "../core/time.js";
import { DAVClient, type DAVCalendar } from "tsdav";
import { randomUUID } from "node:crypto";
import type { Config } from "../core/config.js";
import type { HomeAssistant } from "./homeassistant.js";

export interface CalendarEvent {
  calendar: string;
  title: string;
  start: string;
  end: string | null;
  allDay: boolean;
  location: string | null;
  notes?: string | null;
  uid?: string;
  /** Koordinaten des Ortes, falls der Kalender sie mitliefert (Apple: strukturierter Ort, sonst GEO). */
  geo?: { lat: number; lon: number } | null;
  /** Serientermin (einzelne Vorkommen lassen sich hier nicht bearbeiten). */
  recurring?: boolean;
  /** Nur Apple-Kalender: Adresse des Kalenderobjekts – zum Ändern/Löschen. */
  ref?: string;
  /** Persönlicher iCloud-Kalender: nur diese Person (Benutzer-ID) sieht den Termin. */
  private_to?: string;
}

/** Entfaltet gefaltete iCal-Zeilen und liest die wichtigsten Felder eines VEVENT. */
export function parseEvents(ical: string, calendar: string): CalendarEvent[] {
  const lines = ical.replace(/\r?\n[ \t]/g, "").split(/\r?\n/);
  const events: CalendarEvent[] = [];
  let cur: Record<string, { value: string; params: string }> | null = null;
  for (const line of lines) {
    if (line === "BEGIN:VEVENT") cur = {};
    else if (line === "END:VEVENT" && cur) {
      const start = cur.DTSTART;
      if (start) {
        events.push({
          calendar,
          title: unescape(cur.SUMMARY?.value ?? "(ohne Titel)"),
          start: icalToBerlin(start.value, start.params),
          end: cur.DTEND ? icalToBerlin(cur.DTEND.value, cur.DTEND.params) : null,
          allDay: start.params.includes("VALUE=DATE") && !start.params.includes("DATE-TIME"),
          location: cur.LOCATION ? unescape(cur.LOCATION.value) : null,
          notes: cur.DESCRIPTION ? unescape(cur.DESCRIPTION.value) : null,
          uid: cur.UID?.value,
          geo: parseGeo(cur["X-APPLE-STRUCTURED-LOCATION"]?.value, cur.GEO?.value),
          recurring: Boolean(cur.RRULE || cur["RECURRENCE-ID"]),
        });
      }
      cur = null;
    } else if (cur) {
      const idx = line.indexOf(":");
      if (idx < 0) continue;
      const [name, ...params] = line.slice(0, idx).split(";");
      cur[name] = { value: line.slice(idx + 1), params: params.join(";") };
    }
  }
  return events;
}

/** „geo:51.43,6.76“ (Apple) oder „51.43;6.76“ (GEO) → Koordinaten. */
export function parseGeo(apple?: string, geo?: string): { lat: number; lon: number } | null {
  const m = apple?.match(/geo:(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)/) ?? geo?.match(/^(-?\d+(?:\.\d+)?)[;,](-?\d+(?:\.\d+)?)/);
  if (!m) return null;
  const lat = Number(m[1]), lon = Number(m[2]);
  return Number.isFinite(lat) && Number.isFinite(lon) && !(lat === 0 && lon === 0) ? { lat, lon } : null;
}

function unescape(v: string): string {
  return v.replace(/\\n/gi, "\n").replace(/\\([,;\\])/g, "$1");
}

function escape(v: string): string {
  return v.replace(/\\/g, "\\\\").replace(/\n/g, "\\n").replace(/([,;])/g, "\\$1");
}

/** 20261124T183000Z / 20261124T183000 / 20261124 → ISO-ähnlicher String. */
export function icalDate(v: string): string {
  const m = v.match(/^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})(Z)?)?$/);
  if (!m) return v;
  const [, y, mo, d, h, mi, s, z] = m;
  return h ? `${y}-${mo}-${d}T${h}:${mi}:${s}${z ? "Z" : ""}` : `${y}-${mo}-${d}`;
}

function toIcal(iso: string): string {
  return new Date(iso).toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
}

/** Vorrat an Terminen pro Kalender: gestern bis +62 Tage, neu geladen nur bei Änderung (ctag) oder nach 30 Min. */
const CACHE_BACK = 2 * 86_400_000;
const CACHE_AHEAD = 62 * 86_400_000;
const CACHE_MAX_AGE = 30 * 60_000;

export class AppleCalendar {
  private client: DAVClient | null = null;
  private calendars: DAVCalendar[] = [];
  private calendarsAt = 0;
  private cache = new Map<string, { ctag: string | null; from: number; to: number; at: number; events: CalendarEvent[] }>();
  private loading = new Map<string, Promise<void>>();

  constructor(private readonly config: Config) {}

  get enabled(): boolean {
    return Boolean(this.config.icloud_user && this.config.icloud_app_password);
  }

  /** Nach geänderten Zugangsdaten neu verbinden. */
  reset(): void {
    this.client = null;
    this.calendars = [];
    this.calendarsAt = 0;
    this.cache.clear();
  }

  /** Nach eigenen Änderungen den Vorrat dieses Kalenders verwerfen. */
  private invalidate(url?: string): void {
    if (url) this.cache.delete(url); else this.cache.clear();
  }

  private async fetchRange(client: DAVClient, cal: DAVCalendar, fromIso: string, toIso: string): Promise<CalendarEvent[]> {
    const out: CalendarEvent[] = [];
    // expand: Der Server löst Serientermine (z. B. wöchentliches Training) in einzelne Termine auf.
    const objs = await client.fetchCalendarObjects({ calendar: cal, timeRange: { start: fromIso, end: toIso }, expand: true });
    for (const o of objs) if (o.data) {
      const evs = parseEvents(String(o.data), String(cal.displayName ?? ""));
      const series = evs.length > 1;
      out.push(...evs.map((e) => ({ ...e, ref: o.url, recurring: e.recurring || series })));
    }
    return out;
  }

  /** Vorrat für einen Kalender sicherstellen: nur neu laden, wenn sich der Kalender geändert hat (ctag). */
  private async ensure(client: DAVClient, cal: DAVCalendar): Promise<void> {
    const c = this.cache.get(cal.url);
    const now = Date.now();
    const ctag = (cal.ctag ?? cal.syncToken ?? null) as string | null;
    const fresh = c && (ctag ? c.ctag === ctag : true) && now - c.at < CACHE_MAX_AGE && c.from <= now - CACHE_BACK / 2 && c.to >= now + CACHE_AHEAD / 2;
    if (fresh) return;
    const running = this.loading.get(cal.url);
    if (running) return running;
    const p = (async () => {
      const from = now - CACHE_BACK, to = now + CACHE_AHEAD;
      const events = await this.fetchRange(client, cal, new Date(from).toISOString(), new Date(to).toISOString());
      this.cache.set(cal.url, { ctag, from, to, at: Date.now(), events });
    })().finally(() => this.loading.delete(cal.url));
    this.loading.set(cal.url, p);
    return p;
  }

  /** Nur Terminkalender (keine Erinnerungslisten), frisch von iCloud. */
  private async loadCalendars(client: DAVClient): Promise<void> {
    const all = await client.fetchCalendars();
    this.calendars = all.filter((c) => !c.components?.length || c.components.includes("VEVENT"));
    this.calendarsAt = Date.now();
  }

  /** maxAgeMs: wie alt die Kalenderliste höchstens sein darf (neue/gelöschte Kalender in iCloud). */
  private async connect(maxAgeMs = 10 * 60_000): Promise<DAVClient> {
    if (this.client) {
      if (Date.now() - this.calendarsAt > maxAgeMs) await this.loadCalendars(this.client).catch(() => undefined);
      return this.client;
    }
    const client = new DAVClient({
      serverUrl: "https://caldav.icloud.com",
      credentials: { username: this.config.icloud_user.trim(), password: this.config.icloud_app_password.replace(/\s+/g, "") },
      authMethod: "Basic",
      defaultAccountType: "caldav",
    });
    if (!this.config.icloud_user || !this.config.icloud_app_password) {
      throw new Error("Apple-Kalender ist nicht eingerichtet – in der Hausgeist-App unter Einstellungen → Verwaltung → Kalender Apple-ID und App-Passwort eintragen.");
    }
    try {
      await client.login();
      await this.loadCalendars(client);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (/401|unauthori/i.test(msg)) {
        throw new Error("iCloud lehnt die Anmeldung ab (401). Bitte in der Hausgeist-App unter Einstellungen → Verwaltung → Kalender die Apple-ID (Haupt-E-Mail der Apple-ID) und ein neues app-spezifisches Passwort eintragen und auf „Verbinden“ tippen.");
      }
      throw e;
    }
    this.client = client;
    return client;
  }

  /** Farben der Kalender wie in Apple Kalender (Name → #RRGGBB), soweit schon geladen. */
  colors(): Record<string, string> {
    const out: Record<string, string> = {};
    for (const c of this.calendars) {
      const hex = String((c as { calendarColor?: string }).calendarColor ?? "").match(/^#?([0-9a-f]{6})/i)?.[1];
      if (hex) out[String(c.displayName ?? c.url)] = `#${hex.toUpperCase()}`;
    }
    return out;
  }

  async listCalendars(): Promise<string[]> {
    await this.connect(30_000);
    return this.calendars.map((c) => String(c.displayName ?? c.url));
  }

  private find(name: string): DAVCalendar {
    const cal = this.calendars.find((c) => String(c.displayName ?? "").toLowerCase() === name.toLowerCase());
    if (!cal) throw new Error(`Kalender "${name}" nicht gefunden`);
    return cal;
  }

  async events(fromIso: string, toIso: string, names?: string[]): Promise<CalendarEvent[]> {
    // Kalenderliste (mit ctag = Änderungsmerkmal) höchstens einmal pro Minute frisch holen – billig
    const client = await this.connect(60_000);
    const selected = names?.length ? names.map((n) => this.find(n)) : this.calendars;
    const from = Date.parse(fromIso), to = Date.parse(toIso);
    const all: CalendarEvent[] = [];
    const inWindow = Number.isFinite(from) && Number.isFinite(to) && from >= Date.now() - CACHE_BACK && to <= Date.now() + CACHE_AHEAD;
    if (!inWindow) {
      // Weit in Vergangenheit oder Zukunft: direkt abfragen
      for (const cal of selected) all.push(...(await this.fetchRange(client, cal, fromIso, toIso)));
    } else {
      await Promise.all(selected.map((cal) => this.ensure(client, cal)));
      const t = (v: string) => Date.parse(v.length === 10 ? `${v}T00:00:00` : v);
      for (const cal of selected) {
        for (const e of this.cache.get(cal.url)?.events ?? []) {
          const s = t(e.start), en = e.end ? t(e.end) : s;
          if (en >= from && s < to) all.push(e);
        }
      }
    }
    const t = (v: string) => new Date(v.length === 10 ? `${v}T00:00:00` : v).getTime();
    return all.sort((a, b) => t(a.start) - t(b.start));
  }

  async createEvent(calendarName: string, ev: EventInput) {
    const client = await this.connect();
    const cal = this.find(calendarName);
    const uid = randomUUID();
    const res = await client.createCalendarObject({ calendar: cal, iCalString: buildIcal(uid, ev), filename: `${uid}.ics` });
    this.invalidate(cal.url);
    if (!res.ok) throw new Error(`Termin anlegen fehlgeschlagen: ${res.status}`);
    return uid;
  }

  /** Kalender, zu dem eine Objekt-Adresse gehört (nur aus den eigenen Apple-Kalendern). */
  private owning(ref: string): DAVCalendar {
    const cal = this.calendars.find((c) => ref.startsWith(c.url));
    if (!cal) throw new Error("Termin gehört zu keinem verbundenen Apple-Kalender");
    return cal;
  }

  private async object(ref: string) {
    const client = await this.connect();
    const cal = this.owning(ref);
    const [obj] = await client.fetchCalendarObjects({ calendar: cal, objectUrls: [ref] });
    if (!obj?.data) throw new Error("Termin nicht gefunden – wurde er schon gelöscht?");
    if (/RRULE|RECURRENCE-ID/.test(String(obj.data))) throw new Error("Serientermine bitte direkt im Apple-Kalender ändern");
    return { client, cal, obj };
  }

  /** Einzelnen Termin lesen (für Änderungen: aktuelle Werte und Kalendername). */
  async getEvent(ref: string): Promise<CalendarEvent> {
    const { cal, obj } = await this.object(ref);
    const [ev] = parseEvents(String(obj.data), String(cal.displayName ?? ""));
    if (!ev) throw new Error("Termin nicht lesbar");
    return { ...ev, ref };
  }

  async updateEvent(ref: string, ev: EventInput, moveTo?: string) {
    const { client, cal, obj } = await this.object(ref);
    this.invalidate(); // Quelle und ggf. Ziel ändern sich
    const uid = String(obj.data).match(/^UID:(.+)$/m)?.[1]?.trim() ?? randomUUID();
    const target = moveTo ? this.find(moveTo) : cal;
    if (target.url !== cal.url) {
      const c = await client.createCalendarObject({ calendar: target, iCalString: buildIcal(uid, ev), filename: `${uid}.ics` });
      if (!c.ok) throw new Error(`Termin verschieben fehlgeschlagen: ${c.status}`);
      await client.deleteCalendarObject({ calendarObject: { url: obj.url, etag: obj.etag } });
      return;
    }
    const res = await client.updateCalendarObject({ calendarObject: { url: obj.url, etag: obj.etag, data: buildIcal(uid, ev) } });
    if (!res.ok) throw new Error(`Termin ändern fehlgeschlagen: ${res.status}`);
  }

  async deleteEvent(ref: string) {
    const { client, cal, obj } = await this.object(ref);
    this.invalidate(cal.url);
    const res = await client.deleteCalendarObject({ calendarObject: { url: obj.url, etag: obj.etag } });
    if (!res.ok && res.status !== 404) throw new Error(`Termin löschen fehlgeschlagen: ${res.status}`);
  }
}


export interface EventInput { title: string; start: string; end: string; location?: string | null; notes?: string | null; allDay?: boolean }

function icalDay(d: string): string { return d.slice(0, 10).replace(/-/g, ""); }

/** iCal für einen einzelnen Termin – ganztägig als Datum (Ende exklusiv), sonst als UTC-Zeitpunkt. */
export function buildIcal(uid: string, ev: EventInput): string {
  let times: string[];
  if (ev.allDay) {
    const start = ev.start.slice(0, 10);
    let end = ev.end.slice(0, 10);
    if (end <= start) { const d = new Date(`${start}T12:00:00Z`); d.setUTCDate(d.getUTCDate() + 1); end = d.toISOString().slice(0, 10); }
    times = [`DTSTART;VALUE=DATE:${icalDay(start)}`, `DTEND;VALUE=DATE:${icalDay(end)}`];
  } else {
    times = [`DTSTART:${toIcal(ev.start)}`, `DTEND:${toIcal(ev.end)}`];
  }
  return [
    "BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//KoeVen//Hausgeist//DE", "BEGIN:VEVENT",
    `UID:${uid}`, `DTSTAMP:${toIcal(new Date().toISOString())}`, ...times, `SUMMARY:${escape(ev.title)}`,
    ...(ev.location ? [`LOCATION:${escape(ev.location)}`] : []),
    ...(ev.notes ? [`DESCRIPTION:${escape(ev.notes)}`] : []),
    "END:VEVENT", "END:VCALENDAR",
  ].join("\r\n");
}

/** Liegt ein Termin (ganztägig oder mit Uhrzeit) im Zeitraum? */
export function inRange(ev: CalendarEvent, fromIso: string, toIso: string): boolean {
  const start = Date.parse(ev.start.length === 10 ? `${ev.start}T00:00:00` : ev.start);
  const end = ev.end ? Date.parse(ev.end.length === 10 ? `${ev.end}T00:00:00` : ev.end) : start;
  return end >= Date.parse(fromIso) && start < Date.parse(toIso);
}

/**
 * Alle Kalenderquellen zusammen: Apple-Kalender (CalDAV), abonnierte
 * ICS-Kalender (z. B. Abfuhrkalender der Stadt) und Kalender aus Home
 * Assistant (z. B. Waste Collection Schedule). Schreiben nur in Apple-Kalender.
 */
/** Eigener iCloud-Zugang einer Person (nur für sie sichtbar). */
export interface PersonalIcloud { user_id: string; name: string; user: string; app_password: string; ignored?: string[] }

/** Darf diese Person den Termin sehen? (persönliche iCloud-Termine nur ihr Inhaber) */
export const visibleTo = (userId: string | null | undefined) => (e: CalendarEvent) => !e.private_to || e.private_to === userId;

/**
 * Haushalts-iCloud plus persönliche iCloud-Zugänge. Persönliche Kalender heißen „Name: Kalender“,
 * ihre Termine tragen private_to und ihre Adressen das Präfix „p:<id>|“.
 */
export class AppleAccounts {
  private personal = new Map<string, { sig: string; cal: AppleCalendar; p: PersonalIcloud }>();

  constructor(private readonly config: Config, readonly main: AppleCalendar) {}

  private list(): { cal: AppleCalendar; p: PersonalIcloud }[] {
    const want = (this.config.icloud_personal ?? []).filter((p) => p.user && p.app_password);
    for (const id of [...this.personal.keys()]) if (!want.some((p) => p.user_id === id)) this.personal.delete(id);
    for (const p of want) {
      const sig = `${p.user}|${p.app_password}`;
      const cur = this.personal.get(p.user_id);
      if (!cur || cur.sig !== sig) this.personal.set(p.user_id, { sig, p, cal: new AppleCalendar({ ...this.config, icloud_user: p.user, icloud_app_password: p.app_password }) });
      else cur.p = p;
    }
    return [...this.personal.values()];
  }

  get enabled(): boolean { return this.main.enabled || this.list().length > 0; }

  reset(): void { this.main.reset(); this.personal.clear(); this.hidden.clear(); }

  /** Pro Person: Kalender, die schon über den Haushalts-Zugang da sind (geteilte iCloud-Kalender) – ausblenden. */
  private hidden = new Map<string, { at: number; names: Set<string> }>();

  private async hiddenFor(x: { cal: AppleCalendar; p: PersonalIcloud }): Promise<Set<string>> {
    const c = this.hidden.get(x.p.user_id);
    if (c && Date.now() - c.at < 30 * 60_000) return c.names;
    const names = new Set<string>();
    if (this.main.enabled) {
      try {
        const from = new Date(Date.now() - 86_400_000).toISOString(), to = new Date(Date.now() + 60 * 86_400_000).toISOString();
        const mainEvents = await this.main.events(from, to);
        const mainNames = new Set((await this.main.listCalendars()).map((n) => n.toLowerCase()));
        const byCal = new Map<string, Set<string>>();
        for (const e of mainEvents) if (e.uid) (byCal.get(e.calendar) ?? byCal.set(e.calendar, new Set()).get(e.calendar)!).add(e.uid);
        for (const n of await x.cal.listCalendars()) {
          const uids = new Set((await x.cal.events(from, to, [n])).map((e) => e.uid).filter(Boolean) as string[]);
          if (!uids.size) {
            // Leer: gleicher Name wie ein Haushalts-Kalender → derselbe geteilte Kalender
            if (mainNames.has(n.toLowerCase())) names.add(n);
            continue;
          }
          for (const set of byCal.values()) {
            const shared = [...uids].filter((u) => set.has(u)).length;
            if (shared / uids.size >= 0.7) { names.add(n); break; }
          }
        }
      } catch { /* im Zweifel nichts ausblenden */ }
    }
    this.hidden.set(x.p.user_id, { at: Date.now(), names });
    return names;
  }

  private static prefix = (p: PersonalIcloud) => `${p.name}: `;

  /** Persönlicher Zugang, zu dem ein Kalendername gehört (oder null = Haushalt). */
  private byName(name: string): { cal: AppleCalendar; p: PersonalIcloud; inner: string } | null {
    for (const x of this.list()) {
      const pre = AppleAccounts.prefix(x.p);
      if (name.toLowerCase().startsWith(pre.toLowerCase())) return { ...x, inner: name.slice(pre.length) };
    }
    return null;
  }

  private byRef(ref: string): { cal: AppleCalendar; p: PersonalIcloud | null; inner: string } {
    const m = ref.match(/^p:([^|]+)\|(.+)$/);
    if (!m) return { cal: this.main, p: null, inner: ref };
    const x = this.list().find((y) => y.p.user_id === m[1]);
    if (!x) throw new Error("Der persönliche iCloud-Zugang zu diesem Termin ist nicht mehr hinterlegt");
    return { cal: x.cal, p: x.p, inner: m[2] };
  }

  colors(): Record<string, string> {
    const out = this.main.enabled ? this.main.colors() : {};
    for (const x of this.list()) for (const [n, c] of Object.entries(x.cal.colors())) out[AppleAccounts.prefix(x.p) + n] = c;
    return out;
  }

  /** Kalender mit Besitzer-ID (null = Haushalt). viewer: nur Haushalt + eigene. */
  async calendars(viewer?: string | null): Promise<{ name: string; private_to: string | null }[]> {
    const out: { name: string; private_to: string | null }[] = [];
    if (this.main.enabled) for (const n of await this.mainCalendars()) out.push({ name: n, private_to: null });
    for (const x of this.list()) {
      if (viewer !== undefined && viewer !== x.p.user_id) continue;
      try {
        const skip = await this.hiddenFor(x);
        const ignored = new Set((x.p.ignored ?? []).map((n: string) => n.toLowerCase()));
        for (const n of await x.cal.listCalendars()) if (!skip.has(n) && !ignored.has(n.toLowerCase())) out.push({ name: AppleAccounts.prefix(x.p) + n, private_to: x.p.user_id });
      } catch { /* einzelner Zugang gestört – die anderen weiter anzeigen */ }
    }
    return out;
  }

  async listCalendars(): Promise<string[]> { return (await this.calendars()).map((c) => c.name); }

  /** Haushalts-Kalender ohne die, die in den Einstellungen auf „nicht beachten“ stehen. */
  private async mainCalendars(): Promise<string[]> {
    const ignored = new Set(this.config.calendars.filter((c) => c.ignored).map((c) => c.name.toLowerCase()));
    return (await this.main.listCalendars()).filter((n) => !ignored.has(n.toLowerCase()));
  }

  /** Inhaber eines Kalendernamens (persönlich) oder null. */
  privateOwner(name: string): string | null { return this.byName(name)?.p.user_id ?? null; }

  async events(fromIso: string, toIso: string, names?: string[]): Promise<CalendarEvent[]> {
    const all: CalendarEvent[] = [];
    const errors: string[] = [];
    const mainNames = names?.filter((n) => !this.byName(n));
    if (this.main.enabled && (!names?.length || mainNames?.length)) {
      try {
        // Nicht beachtete Kalender gar nicht erst abfragen
        const allowed = await this.mainCalendars();
        const sel = (names?.length ? mainNames! : allowed).filter((n) => allowed.some((a) => a.toLowerCase() === n.toLowerCase()));
        if (sel.length) all.push(...(await this.main.events(fromIso, toIso, sel)));
      }
      catch (e) { errors.push(e instanceof Error ? e.message : String(e)); }
    }
    for (const x of this.list()) {
      const pre = AppleAccounts.prefix(x.p);
      const mine = names?.filter((n) => n.toLowerCase().startsWith(pre.toLowerCase())).map((n) => n.slice(pre.length));
      if (names?.length && !mine?.length) continue;
      try {
        // Geteilte Kalender, die schon über den Haushalts-Zugang kommen, nicht doppelt
        const skip = await this.hiddenFor(x);
        const ignored = new Set((x.p.ignored ?? []).map((n: string) => n.toLowerCase()));
        const wanted = (mine?.length ? mine : await x.cal.listCalendars()).filter((n) => !skip.has(n) && !ignored.has(n.toLowerCase()));
        if (!wanted.length) continue;
        const evs = await x.cal.events(fromIso, toIso, wanted);
        all.push(...evs.map((e) => ({ ...e, calendar: pre + e.calendar, private_to: x.p.user_id, ref: e.ref ? `p:${x.p.user_id}|${e.ref}` : undefined })));
      } catch (e) {
        errors.push(`${x.p.name}: ${e instanceof Error ? e.message : e}`);
      }
    }
    if (errors.length && !all.length) throw new Error(errors.join("; "));
    const t = (v: string) => new Date(v.length === 10 ? `${v}T00:00:00` : v).getTime();
    return all.sort((a, b) => t(a.start) - t(b.start));
  }

  async createEvent(calendarName: string, ev: EventInput) {
    const x = this.byName(calendarName);
    return x ? x.cal.createEvent(x.inner, ev) : this.main.createEvent(calendarName, ev);
  }

  async getEvent(ref: string): Promise<CalendarEvent> {
    const x = this.byRef(ref);
    const e = await x.cal.getEvent(x.inner);
    return x.p ? { ...e, calendar: AppleAccounts.prefix(x.p) + e.calendar, private_to: x.p.user_id, ref } : e;
  }

  async updateEvent(ref: string, ev: EventInput, moveTo?: string) {
    const x = this.byRef(ref);
    let target = moveTo;
    if (moveTo) {
      const t = this.byName(moveTo);
      if ((t?.p.user_id ?? null) !== (x.p?.user_id ?? null)) throw new Error("Termine lassen sich nur innerhalb desselben iCloud-Zugangs verschieben");
      if (t) target = t.inner;
    }
    return x.cal.updateEvent(x.inner, ev, target);
  }

  async deleteEvent(ref: string) {
    const x = this.byRef(ref);
    return x.cal.deleteEvent(x.inner);
  }
}

export class CalendarHub {
  private feedCache = new Map<string, { at: number; ics: string }>();
  private haCache = new Map<string, { at: number; items: Awaited<ReturnType<HomeAssistant["calendarEvents"]>> }>();

  constructor(private readonly config: Config, readonly apple: AppleAccounts, private readonly ha: HomeAssistant) {}

  /** Farbe eines Kalenders (aus iCloud), sonst undefined – die App wählt dann selbst eine feste Farbe. */
  colorOf(calendar: string): string | undefined {
    try { return this.apple.colors()[calendar]; } catch { return undefined; }
  }

  get enabled(): boolean {
    return this.apple.enabled || this.config.calendar_feeds.length > 0 || this.config.ha_calendars.length > 0;
  }

  /** Name → Besitzer ("shared" = ganzer Haushalt). */
  ownerOf(calendar: string): string | null {
    const personal = (this.config.icloud_personal ?? []).find((p) => calendar.toLowerCase().startsWith(`${p.name}: `.toLowerCase()));
    if (personal) return personal.name;
    const all = [
      ...this.config.calendars,
      ...this.config.calendar_feeds.map((f) => ({ name: f.name, owner: f.owner })),
      ...this.config.ha_calendars.map((c) => ({ name: c.name, owner: c.owner })),
    ];
    return all.find((c) => c.name.toLowerCase() === calendar.toLowerCase())?.owner ?? null;
  }

  /** viewer: Benutzer-ID – persönliche iCloud-Kalender anderer bleiben unsichtbar. Ohne viewer nur Haushaltskalender. */
  async listCalendars(viewer: string | null = null): Promise<{ name: string; source: string; owner: string | null; writable: boolean; personal?: boolean }[]> {
    const out: { name: string; source: string; owner: string | null; writable: boolean; personal?: boolean }[] = [];
    if (this.apple.enabled) for (const c of await this.apple.calendars(viewer)) {
      out.push(c.private_to
        ? { name: c.name, source: "iCloud (nur für dich)", owner: this.ownerOf(c.name), writable: true, personal: true }
        : { name: c.name, source: "Apple", owner: this.ownerOf(c.name), writable: true });
    }
    for (const f of this.config.calendar_feeds) out.push({ name: f.name, source: "Abo (ICS)", owner: f.owner, writable: false });
    for (const c of this.config.ha_calendars) out.push({ name: c.name, source: "Home Assistant", owner: c.owner, writable: false });
    return out;
  }

  private async feed(url: string): Promise<string> {
    const cached = this.feedCache.get(url);
    if (cached && Date.now() - cached.at < 6 * 3_600_000) return cached.ics;
    const res = await fetch(url.replace(/^webcal:/, "https:"));
    if (!res.ok) throw new Error(`Kalender-Abo ${url}: ${res.status}`);
    const ics = await res.text();
    this.feedCache.set(url, { at: Date.now(), ics });
    return ics;
  }

  async events(fromIso: string, toIso: string, names?: string[]): Promise<CalendarEvent[]> {
    const want = (n: string) => !names?.length || names.some((x) => x.toLowerCase() === n.toLowerCase());
    const all: CalendarEvent[] = [];
    const errors: string[] = [];

    if (this.apple.enabled) {
      try {
        const appleNames = await this.apple.listCalendars();
        const sel = appleNames.filter(want);
        if (sel.length || (names?.length && names.some((n) => this.apple.privateOwner(n)))) {
          all.push(...(await this.apple.events(fromIso, toIso, names?.length ? (sel.length ? sel : names) : undefined)));
        }
      } catch (e) {
        errors.push(`Apple: ${e instanceof Error ? e.message : e}`);
      }
    }
    for (const f of this.config.calendar_feeds.filter((f) => want(f.name))) {
      try {
        all.push(...parseEvents(await this.feed(f.url), f.name).filter((e) => inRange(e, fromIso, toIso)));
      } catch (e) {
        errors.push(`${f.name}: ${e instanceof Error ? e.message : e}`);
      }
    }
    for (const c of this.config.ha_calendars.filter((c) => want(c.name))) {
      try {
        // Kurz merken (5 Min.) – Übersicht, Losfahren und Hinweise fragen oft dasselbe
        const key = `${c.entity_id}|${fromIso.slice(0, 13)}|${toIso.slice(0, 13)}`;
        let hit = this.haCache.get(key);
        if (!hit || Date.now() - hit.at > 5 * 60_000) {
          hit = { at: Date.now(), items: await this.ha.calendarEvents(c.entity_id, fromIso, toIso) };
          this.haCache.set(key, hit);
          if (this.haCache.size > 200) this.haCache.clear();
        }
        const items = hit.items;
        for (const i of items) {
          all.push({
            calendar: c.name, title: i.summary, location: i.location ?? null,
            start: isoToBerlin(i.start.dateTime ?? i.start.date ?? ""), end: (i.end?.dateTime ?? i.end?.date) ? isoToBerlin(i.end?.dateTime ?? i.end?.date ?? "") : null,
            allDay: Boolean(i.start.date && !i.start.dateTime),
          });
        }
      } catch (e) {
        errors.push(`${c.name}: ${e instanceof Error ? e.message : e}`);
      }
    }
    if (errors.length && all.length === 0) throw new Error(errors.join("; "));
    const t = (v: string) => new Date(v.length === 10 ? `${v}T00:00:00` : v).getTime();
    return all.sort((a, b) => t(a.start) - t(b.start));
  }
}
