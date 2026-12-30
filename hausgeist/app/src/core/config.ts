import { readFileSync, existsSync } from "node:fs";
import { z } from "zod";

const Mailbox = z.object({
  name: z.string(),
  host: z.string(),
  port: z.number().int(),
  tls: z.boolean(),
  user: z.string(),
  password: z.string(),
  folder: z.string().optional(),
  smtp_host: z.string().optional(),
  smtp_port: z.number().int().optional(),
  from_name: z.string().optional(),
  /** Ordner, die der Hausgeist liest (Pfade). Fehlt = alle außer Gesendet, Entwürfe, Papierkorb; leer = keiner. */
  watch_folders: z.array(z.string()).optional(),
});

/** ignored: Kalender wird vom Hausgeist nicht beachtet (keine Termine, Hinweise, Losfahr-Erinnerungen). */
const Calendar = z.object({ name: z.string(), owner: z.string(), ignored: z.boolean().default(false) });
const CalendarFeed = z.object({ name: z.string(), url: z.string(), owner: z.string().default("shared") });
/** Von sich aus melden: Mitdenk-Runden, kombinierte Hinweise, Nachhaken – mit Tagesbudget und Nachtruhe. */
export const Autopilot = z.object({
  enabled: z.boolean().default(true),
  purchase_limit_eur: z.number().min(0).max(10_000).default(100),
});
export const Proactive = z.object({
  enabled: z.boolean().default(true),
  max_per_day: z.number().int().min(0).max(20).default(3),
  quiet_start: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/).default("21:30"),
  quiet_end: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/).default("07:00"),
  times: z.array(z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/)).max(6).default(["11:30", "18:00"])
    // alter Standard mit drei Runden → zwei (Kosten, 08.12.2026)
    .transform((t) => (t.join(",") === "11:30,16:30,19:15" ? ["11:30", "18:00"] : t)),
});
const PersonalIcloud = z.object({ user_id: z.string().uuid(), name: z.string().min(1).max(40), user: z.string(), app_password: z.string(), ignored: z.array(z.string()).default([]) });
const HaCalendar = z.object({ name: z.string(), entity_id: z.string().regex(/^calendar\.[a-z0-9_]+$/), owner: z.string().default("shared") });

/** Schlüssel eines Bankzugangs: „blz_12345678“ (neu) oder die alten festen Namen. */
export type BankKey = string;
export const BANK_KEY = /^[a-z0-9_]{2,40}$/;
const BankLogin = z.object({
  login: z.string().min(1),
  pin: z.string().min(1),
  url: z.string().url().optional(),
  name: z.string().max(80).optional(),
  blz: z.string().regex(/^\d{8}$/).optional(),
  /** Persönlicher Zugang: nur diese Person (Benutzer-ID) sieht und nutzt ihn. Ohne = Haushalt (Admin). */
  owner_id: z.string().uuid().optional(),
  /** Bezeichnung des TAN-Mediums (z. B. Gerätename in der S-pushTAN-App), falls die Bank es verlangt und nicht meldet */
  tan_medium: z.string().max(60).optional(),
});
export type BankLoginConfig = z.infer<typeof BankLogin>;
const BankLogins = z.record(z.string().regex(BANK_KEY), BankLogin);

const FritzBoxCfg = z.object({
  host: z.string().default("fritz.box"),
  user: z.string().default(""),
  password: z.string().default(""),
});
const PcCfg = z.object({
  name: z.string().default("PC"),
  host: z.string().default(""),
  port: z.number().int().min(1).max(65535).default(22),
  user: z.string().default(""),
  mac: z.string().default(""),
});

export type PcConfig = z.infer<typeof PcCfg>;

/** Alle eingerichteten Computer (ältere Einzel-Einstellung „pc“ eingeschlossen). */
export function allPcs(c: { pc: PcConfig; pcs: PcConfig[] }): PcConfig[] {
  if (c.pcs.length) return c.pcs.filter((p) => p.host && p.user);
  return c.pc.host && c.pc.user ? [c.pc] : [];
}

/** Alpaca – nur Paper-Schlüssel (PK…). */
const AlpacaKeys = z.object({ key_id: z.string().default(""), secret: z.string().default("") });
const BringAccount = z.object({ email: z.string().default(""), password: z.string().default("") });
const BringList = z.object({
  name: z.string().min(1),
  /** Direkt bei Bring! (bevorzugt) … */
  list_uuid: z.string().optional(),
  /** … oder über die Home-Assistant-Integration */
  entity_id: z.string().regex(/^todo\.[a-z0-9_]+$/, "entity_id muss mit todo. beginnen").optional(),
  stores: z.array(z.string()).default([]),
  default: z.boolean().default(false),
});

const Energy = z.object({
  pv_power: z.string().optional(),
  battery_soc: z.string().optional(),
  battery_power: z.string().optional(),
  grid_power: z.string().optional(),
  house_power: z.string().optional(),
});

export const Options = z.object({
  anthropic_api_key: z.string().min(1, "anthropic_api_key fehlt"),
  model: z.string().default("claude-sonnet-5-5"),
  /** Kleines Modell fürs Langzeitgedächtnis (läuft nach jeder Antwort im Hintergrund) */
  memory_model: z.string().default("claude-haiku-5-5"),
  /** Günstiges Modell für den Verteiler (Master), einfache Agenten und Routinen. */
  light_model: z.string().default("claude-haiku-5-5"),
  /** Hauptmodell im Chat: light = immer Haiku, auto = Haiku, nur für Dateien/IT/„gründlich“ das große Modell, big = immer groß */
  /** Shop-Browser (echter Browser mit Sentinel) für Bestellungen außer Amazon */
  shop_browser: z.boolean().default(true),
  /** Höchstbetrag je Browser-Kauf in Euro */
  shop_browser_max_eur: z.number().min(10).max(5000).default(300),
  chat_model: z.enum(["light", "auto", "big"]).default("auto"),
  /** Tagesbudget in US-$: darüber läuft alles auf dem kleinen Modell */
  daily_budget_usd: z.number().min(0).default(1.6),
  /** Harvey sieht nur seine Weitergabe-, Notiz- und Kalenderwerkzeuge (spart die Hälfte der Grundlast je Chat) */
  lean_master: z.boolean().default(true),
  /** Uhrzeit für das abendliche Wrap-up (was die Agenten erledigt haben) */
  wrap_up_time: z.string().regex(/^\d{2}:\d{2}$/).default("19:30"),
  supabase_url: z.string().url(),
  supabase_service_key: z.string().min(1, "supabase_service_key fehlt"),
  /** Optional: persönlicher Supabase-Zugangsschlüssel (sbp_…) – erlaubt den automatischen Neustart, wenn die Datenbank-Schnittstelle hängt. */
  supabase_access_token: z.string().default(""),
  paperless_url: z.string().default(""),
  paperless_token: z.string().default(""),
  payment_mode: z.enum(["dryrun", "fints"]).default("dryrun"),
  fints_product_id: z.string().default(""),
  bank_logins: BankLogins.default({}),
  mailboxes: z.array(Mailbox).default([]),
  icloud_user: z.string().default(""),
  icloud_app_password: z.string().default(""),
  icloud_personal: z.array(PersonalIcloud).default([]),
  calendars: z.array(Calendar).default([]),
  calendar_feeds: z.array(CalendarFeed).default([]),
  ha_calendars: z.array(HaCalendar).default([]),
  calendar_insights: z.boolean().default(true),
  departure_alerts: z.boolean().default(true),
  departure_buffer_min: z.number().int().min(0).max(60).default(10),
  travel_mode: z.enum(["car", "bike", "foot"]).default("car"),
  proactive: Proactive.default(() => Proactive.parse({})),
  /** Kontostände und Umsätze zweimal täglich lesend abrufen (für Abgleich, Abos, Kontostand-Warnung). */
  bank_sync: z.boolean().default(true),
  /** Ohne Freigabe ausführen, was im Chat oder per Wecker beauftragt wurde (außer Überweisungen, PC-Befehlen, Schlössern/Autotüren). */
  autopilot: Autopilot.default(() => Autopilot.parse({})),
  evening_check: z.string().regex(/^(([01]\d|2[0-3]):[0-5]\d)?$/, "evening_check im Format HH:MM").default("18:00"),
  ha_entities: z.array(z.string()).default([]),
  bring_lists: z.array(BringList).default([]),
  bring: BringAccount.prefault({}),
  alpaca: AlpacaKeys.prefault({}),
  fritzbox: FritzBoxCfg.prefault({}),
  pc: PcCfg.prefault({}),
  /** Mehrere Computer (z. B. „PC“ und „Laptop“); pc bleibt für ältere Einstellungen erhalten */
  pcs: z.array(PcCfg).default([]),
  energy: Energy.default({}),
  github_token: z.string().default(""),
  /** DHL-Sendungsverfolgung (kostenloser Schlüssel von developer.dhl.com, API „Shipment Tracking – Unified“) */
  dhl_api_key: z.string().default(""),
  /** Trading: "fund" = Louis als Fondsmanager (Analyse, These, Journal, Strategie lernt), "intraday" = alte Regel-Engine */
  trading_mode: z.enum(["fund", "intraday"]).default("fund"),
  /** Jede neue Mail sofort prüfen (statt Mail-Überblick zu festen Zeiten) */
  mail_instant: z.boolean().default(true),
  serpapi_key: z.string().default(""),
  apns_key_id: z.string().default(""),
  apns_team_id: z.string().default(""),
  apns_key: z.string().default(""),
  apns_bundle_id: z.string().default("de.hausgeist.koeven"),
  daily_brief: z
    .string()
    .regex(/^(([01]\d|2[0-3]):[0-5]\d)?$/, "daily_brief im Format HH:MM")
    .default("07:30"),
  mail_triage: z.boolean().default(true),
  /** Uhrzeiten für den Mail-Überblick (Berliner Zeit) */
  mail_check_times: z.array(z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/)).default(["07:00", "12:00", "15:00", "19:00"]),
  weekly_offers: z.boolean().default(true),
  log_level: z.enum(["debug", "info", "warn", "error"]).default("info"),
});

export type MailboxConfig = z.infer<typeof Mailbox>;
export type CalendarConfig = z.infer<typeof Calendar>;
export type Config = z.infer<typeof Options> & {
  dataDir: string;
  supervisorToken: string | undefined;
  haBaseUrl: string;
  haWsUrl: string;
};

/** Felder, die in der App gepflegt werden können – ohne Standardwerte, damit nur Gesendetes gilt. */
const time = z.string().regex(/^(([01]\d|2[0-3]):[0-5]\d)?$/, "Uhrzeit im Format HH:MM");
export const AppSettings = z.object({
  payment_mode: z.enum(["dryrun", "fints"]),
  fints_product_id: z.string(),
  bank_logins: BankLogins,
  mailboxes: z.array(Mailbox),
  icloud_user: z.string(),
  icloud_app_password: z.string(),
  icloud_personal: z.array(PersonalIcloud),
  calendars: z.array(Calendar),
  calendar_feeds: z.array(CalendarFeed),
  ha_calendars: z.array(HaCalendar),
  ha_entities: z.array(z.string()),
  bring_lists: z.array(BringList),
  bring: BringAccount,
  alpaca: AlpacaKeys,
  fritzbox: FritzBoxCfg,
  pc: PcCfg,
  pcs: z.array(PcCfg),
  energy: Energy,
  daily_brief: time,
  evening_check: time,
  mail_triage: z.boolean(),
  mail_check_times: z.array(z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/)),
  weekly_offers: z.boolean(),
  calendar_insights: z.boolean(),
  departure_alerts: z.boolean(),
  departure_buffer_min: z.number().int().min(0).max(60),
  travel_mode: z.enum(["car", "bike", "foot"]),
  proactive: Proactive,
  bank_sync: z.boolean(),
  autopilot: Autopilot,
  paperless_url: z.string(),
  paperless_token: z.string(),
}).partial();
export type AppSettings = z.infer<typeof AppSettings>;

export function settingsPath(dataDir: string): string {
  return `${dataDir.replace(/\/$/, "")}/settings.json`;
}

/** Rohinhalt von settings.json (ohne Prüfung) – Grundlage fürs Speichern, damit nie etwas verloren geht. */
export function readRawSettings(dataDir: string): Record<string, unknown> {
  const p = settingsPath(dataDir);
  for (const f of [p, `${p}.bak`]) {
    if (!existsSync(f)) continue;
    try {
      const raw = JSON.parse(readFileSync(f, "utf8"));
      if (raw && typeof raw === "object") return raw as Record<string, unknown>;
    } catch (e) {
      console.error(`[einstellungen] ${f} nicht lesbar: ${e instanceof Error ? e.message : e}`);
    }
  }
  return {};
}

/**
 * In der App gepflegte Einstellungen lesen. Ist ein einzelner Eintrag ungültig (z. B. nach einer Schema-Änderung),
 * wird nur dieser übersprungen und gemeldet – nie mehr alles verworfen.
 */
export function readAppSettings(dataDir: string): AppSettings {
  const raw = readRawSettings(dataDir);
  const whole = AppSettings.safeParse(raw);
  if (whole.success) return whole.data;
  const out: Record<string, unknown> = {};
  const shape = AppSettings.shape as Record<string, z.ZodTypeAny>;
  for (const [k, v] of Object.entries(raw)) {
    const field = shape[k];
    if (!field) continue;
    const r = field.safeParse(v);
    if (r.success) out[k] = r.data;
    else console.error(`[einstellungen] Eintrag „${k}“ ungültig, wird übersprungen (bleibt in der Datei erhalten): ${r.error.issues[0]?.message ?? ""}`);
  }
  return out as AppSettings;
}

/**
 * Supervisor-Token: steht in der Umgebung – bei s6-overlay-Images aber teils nur
 * in /run/s6/container_environment, wenn der Prozess nicht mit with-contenv startet.
 */
export function readSupervisorToken(): string | undefined {
  const fromEnv = process.env.SUPERVISOR_TOKEN || process.env.HASSIO_TOKEN;
  if (fromEnv) return fromEnv.trim();
  for (const f of ["/run/s6/container_environment/SUPERVISOR_TOKEN", "/var/run/s6/container_environment/SUPERVISOR_TOKEN"]) {
    try {
      const t = readFileSync(f, "utf8").trim();
      if (t) return t;
    } catch { /* nicht vorhanden */ }
  }
  return undefined;
}

/** Liest /data/options.json (Home-Assistant-Add-on) oder für lokale Tests HAUSGEIST_OPTIONS. */
export function loadConfig(): Config {
  const path = process.env.HAUSGEIST_OPTIONS ?? "/data/options.json";
  if (!existsSync(path)) throw new Error(`Konfiguration nicht gefunden: ${path}`);
  const options = Options.parse(JSON.parse(readFileSync(path, "utf8")));
  const supervisorToken = readSupervisorToken();
  const dataDir = process.env.HAUSGEIST_DATA ?? "/data";
  // In der App gepflegte Einstellungen (inkl. Passwörter) liegen nur auf dem Pi
  // in /data/settings.json und haben Vorrang vor der Add-on-Konfiguration.
  const overlay = readAppSettings(dataDir);
  return {
    ...options,
    ...overlay,
    dataDir,
    supervisorToken,
    // Im Add-on erreicht man Home Assistant über den Supervisor-Proxy.
    haBaseUrl: process.env.HA_URL ?? "http://supervisor/core/api",
    haWsUrl: process.env.HA_WS_URL ?? "ws://supervisor/core/websocket",
  };
}
