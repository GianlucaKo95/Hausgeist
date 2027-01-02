import type { CalendarHub } from "../adapters/calendar.js";
import { listFolders, type FolderInfo } from "../adapters/mail.js";
import { mailFoldersFor, skipFolder } from "./mail-folders.js";
import { sender } from "./agent-names.js";
import { isoDay } from "./time.js";
import type { BankSync } from "./banking-sync.js";
import { randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { IncomingMessage, ServerResponse } from "node:http";
import { ImapFlow } from "imapflow";
import nodemailer from "nodemailer";
import { z } from "zod";
import { allPcs, Proactive, Autopilot, BANK_KEY, type BankKey, type Config, type MailboxConfig } from "./config.js";
import { bankByBlz, bankInfo, keyForBlz, loginForIban, searchBanks } from "./banks.js";
import type { FritzBox } from "../adapters/fritzbox.js";
import type { BringClient } from "../adapters/bring.js";
import { detectFromHa } from "./energy-detect.js";
import { discoverComputers, type WindowsPc } from "../adapters/pc.js";
import { blzFromIban, type FinTSProvider } from "../adapters/payment.js";
import type { SettingsStore } from "./settings.js";
import { isValidIban, normalizeIban, noticeDeadline, type AppUser } from "./checks.js";
import { logger } from "./log.js";
const log = logger("admin");
import { db, audit, listUsers, invalidateUsers } from "./db.js";
import { AppleCalendar } from "../adapters/calendar.js";
import type { HomeAssistant } from "../adapters/homeassistant.js";
import { activity, startedAt } from "./log.js";
import { contractExtra, matchRecurring, monthlyOf, removeContractExtra, setContractExtra } from "./contract-extras.js";
import { spentToday } from "./cost-budget.js";
import { autoSyncEnabled, isHiddenAccount, isRemovedAccount, isRemovedIban, markRemoved, setAutoSync, setHiddenAccount, unmarkRemoved } from "./hidden-accounts.js";

type Json = (res: ServerResponse, status: number, body: unknown) => void;
type ReadBody = (req: IncomingMessage) => Promise<Record<string, unknown>>;

export interface AdminDeps {
  config: Config;
  settings: SettingsStore;
  ha: HomeAssistant;
  fints: FinTSProvider;
  fritz: FritzBox;
  pc: WindowsPc;
  bring: BringClient;
  banking?: BankSync;
  selfTest?: import("./self-test.js").SelfTest;
  spending?: import("./spending.js").Spending;
  calendar?: CalendarHub;
  json: Json;
  readBody: ReadBody;
}

interface BankJob { user_id: string; status: "running" | "done" | "error"; approval: boolean; at: number; result?: unknown; error?: string }
const bankJobs = new Map<string, BankJob>();

/** Bereiche für die Statusseite (Logger-Namen → Anzeige). */
const AREA_LABEL: Record<string, string> = {
  communication: "Mail-Postfächer", "mail-sofort": "Mail-Bearbeitung", intake: "Belege und Rechnungen", finance: "Rechnungen",
  executor: "Überweisungen", payment: "Bankverbindung", umsaetze: "Umsatzabruf", pakete: "Paketverfolgung (DHL)",
  fonds: "Depot (Alpaca)", kalender: "Kalender", ha: "Home Assistant", "db-wache": "Datenbank", push: "Push-Benachrichtigungen",
  mitteilungen: "Mitteilungen", master: "Agenten", routinen: "Routinen", einkauf: "Einkaufslisten", tv: "Fernseher",
  document: "Dokumentenablage", lebenswissen: "Lebenswissen", themen: "Chat-Themen", kosten: "Kostenzählung",
};

class HttpError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

const requireAdmin = (u: AppUser) => { if (u.role !== "admin") throw new HttpError(403, "Nur für den Admin."); };
const requireAdult = (u: AppUser) => { if (u.role === "child") throw new HttpError(403, "Keine Berechtigung."); };

/** Persönliche Bankzugänge verwaltet nur ihr Inhaber, gemeinsame der Admin. */
const canManageBank = (u: AppUser, login: { owner_id?: string } | undefined) =>
  u.role !== "child" && (login?.owner_id ? login.owner_id === u.id : u.role === "admin");
/** Konten: persönliche (holder_id) nur ihr Inhaber, gemeinsame der Admin. */
const canManageAccount = (u: AppUser, holderId: string | null | undefined) =>
  u.role !== "child" && (holderId ? holderId === u.id : u.role === "admin");
/** Darf ein Konto mit diesem Inhaber über diesen Bankzugang laufen? Persönliche Zugänge nur für Konten ihres Inhabers. */
function loginUsable(config: Config, key: string, holderId: string | null, users: AppUser[]): boolean {
  const login = config.bank_logins[key];
  if (!login) return true; // noch nicht hinterlegt – zählt erst beim Überweisen
  if (login.owner_id) return login.owner_id === holderId;
  // Gemeinsamer Zugang (vom Admin): für gemeinsame Konten und persönliche Konten des Admins
  return !holderId || users.find((x) => x.id === holderId)?.role === "admin";
}
/** Bankzugang zu einer IBAN, bevorzugt der eigene der Inhaberin bzw. des Inhabers. */
function loginFor(config: Config, iban: string, holderId: string | null, users: AppUser[]): string | null {
  const blz = iban.slice(4, 12);
  const keys = Object.keys(config.bank_logins).filter((k) => loginUsable(config, k, holderId, users));
  const own = keys.find((k) => config.bank_logins[k]?.owner_id && bankInfo(config, k).blz === blz);
  if (own) return own;
  const shared = keys.find((k) => bankInfo(config, k).blz === blz);
  if (shared) return shared;
  const any = loginForIban(config, iban);
  return any && loginUsable(config, any, holderId, users) ? any : null;
}
/** Bei der Bank gefundene Konten übernehmen, die noch fehlen (Inhaber = Inhaber des Zugangs). */
async function importAccounts(config: Config, key: string, found: { iban: string; name?: string }[]): Promise<number> {
  const login = config.bank_logins[key];
  if (!login) return 0;
  const { data } = await db().from("accounts").select("iban");
  const have = new Set((data ?? []).map((a) => normalizeIban(a.iban)));
  const rows = found
    .map((a) => ({ ...a, iban: normalizeIban(a.iban ?? "") }))
    .filter((a) => a.iban && isValidIban(a.iban) && !have.has(a.iban) && !isRemovedIban(a.iban))
    .map((a) => ({
      label: (a.name?.trim() || `${bankInfo(config, key).name} ${a.iban.slice(-4)}`).slice(0, 60),
      bank: key, iban: a.iban, holder_id: login.owner_id ?? null, match_names: [], is_default: false,
    }));
  if (!rows.length) return 0;
  const { error } = await db().from("accounts").insert(rows);
  if (error) throw new HttpError(400, `Konten nicht übernommen: ${error.message}`);
  return rows.length;
}

/** Bankzugänge, die diese Person sieht: Admin gemeinsame + eigene, sonst nur eigene. */
function banksFor(config: Config, u: AppUser) {
  return Object.keys(config.bank_logins).filter((b) => canManageBank(u, config.bank_logins[b])).map((b) => {
    const info = bankInfo(config, b);
    const dir = info.blz ? bankByBlz(info.blz) : null;
    return {
      bank: b, name: info.name, default_url: dir?.url ?? info.url, blz: info.blz,
      login: config.bank_logins[b]?.login ?? "", url: config.bank_logins[b]?.url ?? "",
      pin_set: Boolean(config.bank_logins[b]?.pin), personal: Boolean(config.bank_logins[b]?.owner_id),
      tan_medium: config.bank_logins[b]?.tan_medium ?? "",
    };
  });
}

const time = z.string().regex(/^(([01]\d|2[0-3]):[0-5]\d)?$/, "Uhrzeit im Format HH:MM");

const SettingsBody = z.object({
  mail_check_times: z.array(z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "Uhrzeit im Format HH:MM")).max(12).optional(),
  departure_alerts: z.boolean().optional(),
  departure_buffer_min: z.number().int().min(0).max(60).optional(),
  travel_mode: z.enum(["car", "bike", "foot"]).optional(),
  fritzbox: z.object({
    host: z.string().trim().min(1).max(100).default("fritz.box"),
    user: z.string().trim().max(60).default(""),
    password: z.string().max(100).optional(),
  }).optional(),
  pcs: z.array(z.object({
    name: z.string().trim().min(1).max(40),
    host: z.string().trim().min(1).max(100),
    port: z.number().int().min(1).max(65535).default(22),
    user: z.string().trim().min(1).max(60),
    mac: z.string().trim().regex(/^$|^([0-9A-Fa-f]{2}[:-]){5}[0-9A-Fa-f]{2}$/, "MAC-Adresse im Format AA:BB:CC:DD:EE:FF").default(""),
  })).max(10).optional(),
  pc: z.object({
    name: z.string().trim().min(1).max(40).default("PC"),
    host: z.string().trim().max(100).default(""),
    port: z.number().int().min(1).max(65535).default(22),
    user: z.string().trim().max(60).default(""),
    mac: z.string().trim().regex(/^$|^([0-9A-Fa-f]{2}[:-]){5}[0-9A-Fa-f]{2}$/, "MAC-Adresse im Format AA:BB:CC:DD:EE:FF").default(""),
  }).optional(),
  icloud_user: z.string().optional(),
  icloud_app_password: z.string().optional(),
  calendars: z.array(z.object({ name: z.string().min(1), owner: z.string().min(1), ignored: z.boolean().default(false) })).optional(),
  calendar_feeds: z.array(z.object({ name: z.string().min(1), url: z.string().regex(/^(https?|webcal):\/\//, "Link muss mit https:// oder webcal:// beginnen"), owner: z.string().default("shared") })).optional(),
  ha_calendars: z.array(z.object({ name: z.string().min(1), entity_id: z.string().regex(/^calendar\.[a-z0-9_]+$/), owner: z.string().default("shared") })).optional(),
  ha_entities: z.array(z.string().min(1)).optional(),
  bring: z.object({ email: z.string().trim().max(120), password: z.string().max(120).optional() }).optional(),
  alpaca: z.object({ key_id: z.string().trim().max(60).refine((k) => k === "" || k.startsWith("PK"), "Nur Paper-Schlüssel (beginnen mit PK)"), secret: z.string().trim().max(120).optional() }).optional(),
  bring_lists: z.array(z.object({
    name: z.string().min(1).max(40),
    list_uuid: z.string().max(80).optional(),
    entity_id: z.string().regex(/^todo\.[a-z0-9_]+$/, "Bitte eine To-do-Liste (todo.…) wählen").optional(),
    stores: z.array(z.string().min(1)).default([]),
    default: z.boolean().default(false),
  })).optional(),
  energy: z.object({
    pv_power: z.string().optional(), battery_soc: z.string().optional(), battery_power: z.string().optional(),
    grid_power: z.string().optional(), house_power: z.string().optional(),
  }).optional(),
  daily_brief: time.optional(),
  evening_check: time.optional(),
  mail_triage: z.boolean().optional(),
  weekly_offers: z.boolean().optional(),
  calendar_insights: z.boolean().optional(),
  proactive: Proactive.optional(),
  bank_sync: z.boolean().optional(),
  autopilot: Autopilot.optional(),
  paperless_url: z.string().optional(),
  paperless_token: z.string().optional(),
  payment_mode: z.enum(["dryrun", "fints"]).optional(),
  fints_product_id: z.string().transform((v) => v.replace(/\s+/g, ""))
    .refine((v) => v === "" || v.length === 25, "Die FinTS-Registrierungsnummer hat genau 25 Zeichen").optional(),
});

const BankLoginBody = z.object({
  login: z.string().min(1).max(60),
  pin: z.string().max(60).optional(),
  url: z.string().url().or(z.literal("")).optional(),
  name: z.string().max(80).optional(),
  blz: z.string().regex(/^\d{8}$/).optional(),
  tan_medium: z.string().max(60).optional(),
});

const MailboxBody = z.object({
  original_name: z.string().optional(),
  name: z.string().trim().regex(/^[\w\- .@&+()äöüÄÖÜß]{1,40}$/, "Name: höchstens 40 Zeichen, keine Sonderzeichen wie / oder ?"),
  host: z.string().min(3),
  port: z.number().int().min(1).max(65535),
  tls: z.boolean(),
  user: z.string().min(1),
  password: z.string().optional(),
  folder: z.string().optional(),
  smtp_host: z.string().optional(),
  smtp_port: z.number().int().min(1).max(65535).optional(),
  from_name: z.string().optional(),
  watch_folders: z.array(z.string().max(200)).max(50).optional(),
  owner_id: z.string().uuid().nullable().optional(),
  visibility: z.enum(["private", "shared"]),
  scope: z.enum(["private", "business"]),
});

const UserBody = z.object({
  name: z.string().min(1).max(40),
  role: z.enum(["admin", "adult", "child"]),
  email: z.string().email().nullable().optional(),
  approval_limit_euro: z.number().min(0).max(100_000).optional(),
});

const AccountBody = z.object({
  label: z.string().min(1),
  bank: z.string().regex(BANK_KEY).or(z.literal("")).optional(),
  iban: z.string(),
  holder_id: z.string().uuid().nullable().optional(),
  match_names: z.array(z.string()).default([]),
  is_default: z.boolean().default(false),
  /** Vom Hausgeist nicht beachten (keine Zahlungen, Umsätze, Kontostände). */
  hidden: z.boolean().optional(),
  /** Im Hintergrund automatisch aktualisieren (aus = nur per „Jetzt aktualisieren“). */
  auto_sync: z.boolean().optional(),
});

const ContractBody = z.object({
  kind: z.enum(["vertrag", "kredit"]).default("vertrag"),
  title: z.string().min(1).max(120),
  provider: z.string().min(1).max(120),
  monthly_cents: z.number().int().nonnegative().nullable().optional(),
  start_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
  end_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
  notice_period_days: z.number().int().min(0).max(3650).nullable().optional(),
  auto_renew_months: z.number().int().min(0).max(120).nullable().optional(),
  interest_rate: z.number().min(0).max(50).nullable().optional(),
  loan_cents: z.number().int().nonnegative().nullable().optional(),
  remaining_cents: z.number().int().nonnegative().nullable().optional(),
  /** Schlüssel der regelmäßigen Zahlung; null = keine; weglassen = Louis ordnet zu */
  recurring_key: z.string().nullable().optional(),
});

const PayeeBody = z.object({ name: z.string().min(1), iban: z.string(), default_account_id: z.string().uuid().nullable().optional() });

/** Neue Zugangsdaten: Freischaltungs-Prüfung für diese Bank wieder aufnehmen. */
function resetFintsStatus(dataDir: string, bank: BankKey): void {
  const file = join(dataDir, "fints-status.json");
  try {
    const status = JSON.parse(readFileSync(file, "utf8"));
    delete status[bank];
    writeFileSync(file, JSON.stringify(status, null, 2), { mode: 0o600 });
  } catch { /* noch keine Prüfung */ }
}

/** iCloud-Mail nutzt dasselbe App-Passwort wie die iCloud-Kalender – dann muss man es nicht zweimal eingeben. */
function icloudFallback(config: Config, host?: string, user?: string): string | undefined {
  if (!host || !/(^|\.)mail\.me\.com$/i.test(host) || !config.icloud_app_password) return undefined;
  const apple = (config.icloud_user ?? "").toLowerCase();
  const u = (user ?? "").toLowerCase();
  // iCloud-Mail-Login: Apple-ID oder der Teil vor @icloud.com/@me.com
  if (!apple || u === apple || apple.startsWith(u + "@") || u.split("@")[0] === apple.split("@")[0]) return config.icloud_app_password;
  return undefined;
}

/** IMAP-Fehler verständlich machen („Command failed“ sagt nichts). */
export function explainImap(e: unknown, host: string): string {
  const err = e as { message?: string; responseText?: string; authenticationFailed?: boolean; code?: string };
  const detail = err.responseText || err.message || String(e);
  const h = host.toLowerCase();
  if (err.authenticationFailed || /AUTHENTICATIONFAILED|Invalid credentials|authentication failed|LOGIN failed|AUTHENTICATE failed/i.test(detail)) {
    if (h.includes("gmail")) return "Gmail lehnt die Anmeldung ab. Gmail braucht ein App-Passwort: myaccount.google.com/apppasswords (dafür muss die Bestätigung in zwei Schritten aktiv sein). Als Benutzer die volle Gmail-Adresse.";
    if (h.includes("yahoo")) return "Yahoo lehnt die Anmeldung ab. Yahoo braucht ein App-Passwort: login.yahoo.com → Kontosicherheit → App-Passwort erstellen. Als Benutzer die volle Yahoo-Adresse.";
    if (h.includes("me.com")) return "iCloud lehnt die Anmeldung ab. Bitte ein app-spezifisches Passwort (account.apple.com) verwenden.";
    if (h.includes("gmx") || h.includes("web.de")) return "Anmeldung abgelehnt. Bitte in den Postfach-Einstellungen „POP3/IMAP-Abruf“ einschalten und die volle E-Mail-Adresse als Benutzer verwenden.";
    if (h.includes("office365") || h.includes("outlook")) return "Microsoft lehnt die Anmeldung mit Passwort ab (bei Outlook/Hotmail oft gar nicht mehr möglich).";
    return `Anmeldung abgelehnt – Benutzer oder Passwort falsch (${detail}).`;
  }
  if (err.code === "ENOTFOUND") return `Server ${host} nicht gefunden – Adresse prüfen.`;
  if (err.code === "ECONNREFUSED" || err.code === "ETIMEDOUT") return `Server ${host} nicht erreichbar – Port und SSL prüfen.`;
  return `IMAP-Anmeldung fehlgeschlagen: ${detail}`;
}

async function imapTest(mb: { host: string; port: number; tls: boolean; user: string; password: string }): Promise<string[]> {
  const c = new ImapFlow({ host: mb.host, port: mb.port, secure: mb.tls, auth: { user: mb.user, pass: mb.password }, logger: false });
  c.on("error", () => undefined);
  await c.connect();
  try {
    const list = await c.list();
    return list.map((f) => f.path).slice(0, 50);
  } finally {
    await c.logout().catch(() => undefined);
  }
}

/**
 * Verwaltung aus der App: Personen, Postfächer, Kalender, Konten, Empfänger,
 * Smart Home und Routinen. Gibt true zurück, wenn die Anfrage behandelt wurde.
 */
export async function handleAdmin(req: IncomingMessage, res: ServerResponse, path: string, user: AppUser, d: AdminDeps): Promise<boolean> {
  const m = path.match(/\/api\/admin\/(.+)$/);
  if (!m) return false;
  const route = m[1];
  const method = req.method ?? "GET";
  const { config, json } = d;

  try {
    // ── Einstellungen ────────────────────────────────────────────────────
    if (route === "settings" && method === "GET") {
      requireAdmin(user);
      json(res, 200, {
        icloud_user: config.icloud_user, icloud_password_set: Boolean(config.icloud_app_password),
        calendars: config.calendars, calendar_feeds: config.calendar_feeds, ha_calendars: config.ha_calendars,
        ha_entities: config.ha_entities, energy: config.energy, bring_lists: config.bring_lists,
        bring: { email: config.bring.email, password_set: Boolean(config.bring.password) },
        alpaca: { key_id: config.alpaca.key_id, secret_set: Boolean(config.alpaca.secret) },
        daily_brief: config.daily_brief, evening_check: config.evening_check, mail_triage: config.mail_triage,
        weekly_offers: config.weekly_offers, calendar_insights: config.calendar_insights, mail_check_times: config.mail_check_times,
        proactive: config.proactive, bank_sync: config.bank_sync, autopilot: config.autopilot,
        departure_alerts: config.departure_alerts, departure_buffer_min: config.departure_buffer_min, travel_mode: config.travel_mode,
        paperless_url: config.paperless_url, paperless_token_set: Boolean(config.paperless_token),
        push_enabled: Boolean(config.apns_key_id && config.apns_key),
        payment_mode: config.payment_mode, fints_product_id: config.fints_product_id,
        fritzbox: { host: config.fritzbox.host, user: config.fritzbox.user, password_set: Boolean(config.fritzbox.password) },
        pc: config.pc, pcs: allPcs(config), pc_public_key: d.pc.keyPair().publicKey,
        // Nur tatsächlich hinterlegte Zugänge – persönliche anderer bleiben verborgen
        banks: banksFor(config, user),
      });
      return true;
    }
    if (route === "settings" && method === "PUT") {
      requireAdmin(user);
      const body = SettingsBody.parse(await d.readBody(req));
      // Leere Passwortfelder bedeuten „unverändert lassen“.
      if (body.icloud_app_password === "") delete body.icloud_app_password;
      if (body.paperless_token === "") delete body.paperless_token;
      const bring = body.bring ? { email: body.bring.email, password: body.bring.password || config.bring.password } : undefined;
      const fritzbox = body.fritzbox ? { ...body.fritzbox, password: body.fritzbox.password || config.fritzbox.password } : undefined;
      if (body.pc?.mac) body.pc.mac = body.pc.mac.replace(/-/g, ":").toUpperCase();
      if (body.pcs) body.pcs = body.pcs.map((p) => ({ ...p, mac: p.mac.replace(/-/g, ":").toUpperCase() }));
      if (body.payment_mode === "fints") {
        const productId = body.fints_product_id ?? config.fints_product_id;
        if (!productId.trim()) throw new HttpError(400, "Für echte Überweisungen zuerst die FinTS-Produkt-ID eintragen.");
        if (!Object.keys(config.bank_logins).length) throw new HttpError(400, "Für echte Überweisungen zuerst einen Bankzugang hinterlegen.");
      }
      const alpaca = body.alpaca ? { key_id: body.alpaca.key_id, secret: body.alpaca.secret || config.alpaca.secret } : undefined;
      const { fritzbox: _f, bring: _b, alpaca: _a, ...rest } = body;
      await d.settings.update({ ...rest, ...(fritzbox ? { fritzbox } : {}), ...(bring ? { bring } : {}), ...(alpaca ? { alpaca } : {}) });
      await audit({ agent: "admin", action: "settings", level: 1, result: Object.keys(body).join(","), user_id: user.id });
      json(res, 200, { ok: true });
      return true;
    }
    if (route === "icloud/test" && method === "POST") {
      requireAdmin(user);
      const body = z.object({ icloud_user: z.string().optional(), icloud_app_password: z.string().optional() }).parse(await d.readBody(req));
      const temp = new AppleCalendar({
        ...config,
        icloud_user: body.icloud_user || config.icloud_user,
        icloud_app_password: body.icloud_app_password || config.icloud_app_password,
      });
      if (!temp.enabled) throw new HttpError(400, "Apple-ID und App-Passwort fehlen");
      try {
        json(res, 200, { ok: true, calendars: await temp.listCalendars() });
      } catch (e) {
        throw new HttpError(400, `Anmeldung bei iCloud fehlgeschlagen: ${e instanceof Error ? e.message : e}. App-spezifisches Passwort verwenden.`);
      }
      return true;
    }

    // ── Postfächer ───────────────────────────────────────────────────────
    if (route === "mailboxes" && method === "GET") {
      requireAdult(user);
      const { data: meta } = await db().from("mailboxes").select("name, owner_id, visibility, scope");
      const byName = new Map((meta ?? []).map((x) => [x.name as string, x]));
      const list = config.mailboxes
        .map((mb) => ({ ...mb, password: undefined, password_set: Boolean(mb.password), ...(byName.get(mb.name) ?? { owner_id: null, visibility: "shared", scope: "private" }) }))
        .filter((mb) => user.role === "admin" || mb.owner_id === user.id);
      json(res, 200, list);
      return true;
    }
    if (route === "mailboxes" && method === "PUT") {
      requireAdult(user);
      const b = MailboxBody.parse(await d.readBody(req));
      if (user.role !== "admin") b.owner_id = user.id; // Erwachsene verwalten nur eigene Postfächer
      const original = b.original_name ?? b.name;
      const existing = config.mailboxes.find((x) => x.name === original);
      if (existing && user.role !== "admin") {
        const { data: own } = await db().from("mailboxes").select("owner_id").eq("name", original).maybeSingle();
        if (own?.owner_id !== user.id) throw new HttpError(403, "Nur eigene Postfächer.");
      }
      if (b.name !== original && config.mailboxes.some((x) => x.name === b.name)) throw new HttpError(409, "Name ist schon vergeben");
      const password = b.password || existing?.password || icloudFallback(config, b.host, b.user);
      if (!password) throw new HttpError(400, "Passwort fehlt");
      const mb: MailboxConfig = {
        name: b.name, host: b.host, port: b.port, tls: b.tls, user: b.user, password,
        folder: b.folder || undefined, smtp_host: b.smtp_host || undefined, smtp_port: b.smtp_port, from_name: b.from_name || undefined,
        // Ohne Angabe die bisherige Auswahl behalten
        watch_folders: b.watch_folders ?? existing?.watch_folders,
      };
      const next = [...config.mailboxes.filter((x) => x.name !== original), mb];
      if (original !== b.name) await db().from("mailboxes").update({ name: b.name }).eq("name", original);
      const { error } = await db().from("mailboxes").upsert(
        { name: b.name, owner_id: b.owner_id ?? null, visibility: b.visibility, scope: b.scope }, { onConflict: "name" });
      if (error) throw error;
      await d.settings.update({ mailboxes: next });
      await audit({ agent: "admin", action: "mailbox_saved", level: 1, result: b.name, user_id: user.id });
      json(res, 200, { ok: true });
      return true;
    }
    // Ordner eines Postfachs mit Auswahl (welche der Hausgeist liest)
    const mbFolders = route.match(/^mailboxes\/(.+)\/folders$/);
    if (mbFolders && method === "GET") {
      requireAdult(user);
      const name = decodeURIComponent(mbFolders[1]);
      const mb = config.mailboxes.find((x) => x.name === name);
      if (!mb) throw new HttpError(404, "Postfach nicht gefunden");
      if (user.role !== "admin") {
        const { data: own } = await db().from("mailboxes").select("owner_id").eq("name", name).maybeSingle();
        if (own?.owner_id !== user.id) throw new HttpError(403, "Nur eigene Postfächer.");
      }
      let folders: FolderInfo[];
      try { folders = await listFolders(mb); } catch (e) { throw new HttpError(400, `Ordner nicht lesbar: ${e instanceof Error ? e.message : e}`); }
      const selected = mailFoldersFor(mb, folders);
      json(res, 200, { folders: folders.map((f) => ({ path: f.path, name: f.name, system: skipFolder(f), selected: selected.includes(f.path) })), custom: mb.watch_folders !== undefined });
      return true;
    }
    const mbDel = route.match(/^mailboxes\/(.+)$/);
    if (mbDel && method === "DELETE") {
      requireAdult(user);
      const name = decodeURIComponent(mbDel[1]);
      if (user.role !== "admin") {
        const { data: own } = await db().from("mailboxes").select("owner_id").eq("name", name).maybeSingle();
        if (own?.owner_id !== user.id) throw new HttpError(403, "Nur eigene Postfächer.");
      }
      await d.settings.update({ mailboxes: config.mailboxes.filter((x) => x.name !== name) });
      await db().from("mailboxes").delete().eq("name", name);
      json(res, 200, { ok: true });
      return true;
    }
    if (route === "mailboxes/test" && method === "POST") {
      requireAdult(user);
      const b = MailboxBody.partial().parse(await d.readBody(req));
      const saved = config.mailboxes.find((x) => x.name === (b.original_name ?? b.name));
      const password = b.password || saved?.password || icloudFallback(config, b.host, b.user);
      if (!b.host || !b.port || b.tls === undefined || !b.user || !password) throw new HttpError(400, "Server, Port, Benutzer und Passwort angeben");
      let folders: string[];
      try {
        folders = await imapTest({ host: b.host, port: b.port, tls: b.tls, user: b.user, password });
      } catch (e) {
        throw new HttpError(400, explainImap(e, b.host));
      }
      let smtp = "nicht eingerichtet";
      if (b.smtp_host) {
        try {
          const port = b.smtp_port ?? 587;
          await nodemailer.createTransport({ host: b.smtp_host, port, secure: port === 465, auth: { user: b.user, pass: password } }).verify();
          smtp = "ok";
        } catch (e) {
          smtp = `Fehler: ${e instanceof Error ? e.message : e}`;
        }
      }
      json(res, 200, { ok: true, folders, smtp });
      return true;
    }

    // ── Personen ─────────────────────────────────────────────────────────
    if (route === "users" && method === "GET") {
      requireAdult(user);
      const { data, error } = await db().from("users").select("id, name, role, email, approval_limit_cents, auth_user_id").order("created_at");
      if (error) throw error;
      json(res, 200, (data ?? []).map((u) => ({ ...u, auth_user_id: undefined, has_login: Boolean(u.auth_user_id) })));
      return true;
    }
    const userRoute = route.match(/^users(?:\/([0-9a-f-]{36}))?$/);
    if (userRoute && (method === "POST" || method === "PUT")) {
      requireAdmin(user);
      const b = UserBody.parse(await d.readBody(req));
      const row = {
        name: b.name, role: b.role, email: b.email ? b.email.toLowerCase() : null,
        approval_limit_cents: Math.round((b.approval_limit_euro ?? (b.role === "adult" ? 500 : 0)) * 100),
      };
      if (userRoute[1] === user.id && b.role !== "admin") throw new HttpError(400, "Du kannst dir die Admin-Rolle nicht selbst nehmen.");
      const q = userRoute[1] ? db().from("users").update(row).eq("id", userRoute[1]) : db().from("users").insert(row);
      const { error } = await q;
      if (error) throw new HttpError(400, error.message.includes("users_email_unique") ? "E-Mail ist schon vergeben" : error.message);
      invalidateUsers();
      await audit({ agent: "admin", action: "user_saved", level: 1, result: b.name, user_id: user.id });
      json(res, 200, { ok: true });
      return true;
    }
    if (userRoute?.[1] && method === "DELETE") {
      requireAdmin(user);
      if (userRoute[1] === user.id) throw new HttpError(400, "Du kannst dich nicht selbst löschen.");
      const { error } = await db().from("users").delete().eq("id", userRoute[1]);
      if (error) throw new HttpError(409, "Person hat noch Einträge (Aufgaben, Freigaben …) und kann nicht gelöscht werden.");
      invalidateUsers();
      json(res, 200, { ok: true });
      return true;
    }

    // ── Eigener iCloud-Kalender (nur für die Person selbst sichtbar) ──────
    if (route === "me/icloud" && method === "GET") {
      requireAdult(user);
      const mine = config.icloud_personal.find((p) => p.user_id === user.id);
      let calendars: string[] = [];
      let shared: string[] = [];
      if (mine) {
        try {
          const all = await new AppleCalendar({ ...config, icloud_user: mine.user, icloud_app_password: mine.app_password }).listCalendars();
          const pre = `${mine.name}: `;
          const visible = d.calendar
            ? (await d.calendar.apple.calendars(user.id)).filter((c) => c.private_to === user.id).map((c) => c.name.slice(pre.length))
            : all;
          const ign = mine.ignored ?? [];
          calendars = all.filter((n) => visible.includes(n) || ign.includes(n));
          shared = all.filter((n) => !visible.includes(n) && !ign.includes(n));
        } catch { /* Anzeige ohne Liste */ }
      }
      json(res, 200, { user: mine?.user ?? "", password_set: Boolean(mine?.app_password), prefix: mine ? `${mine.name}: ` : null, calendars, shared, ignored: mine?.ignored ?? [] });
      return true;
    }
    // Eigene iCloud-Kalender, die der Hausgeist nicht beachten soll
    if (route === "me/icloud/ignored" && method === "PUT") {
      requireAdult(user);
      const body = z.object({ ignored: z.array(z.string().max(120)).max(50) }).parse(await d.readBody(req));
      const mine = config.icloud_personal.find((p) => p.user_id === user.id);
      if (!mine) throw new HttpError(404, "Kein eigener iCloud-Zugang hinterlegt");
      await d.settings.update({ icloud_personal: [...config.icloud_personal.filter((p) => p.user_id !== user.id), { ...mine, ignored: body.ignored }] });
      d.calendar?.apple.reset();
      json(res, 200, { ok: true });
      return true;
    }
    if (route === "me/icloud" && method === "PUT") {
      requireAdult(user);
      const body = z.object({ user: z.string().min(3).max(120), app_password: z.string().max(60).optional() }).parse(await d.readBody(req));
      const prev = config.icloud_personal.find((p) => p.user_id === user.id);
      const app_password = body.app_password?.replace(/\s+/g, "") || prev?.app_password;
      if (!app_password) throw new HttpError(400, "Bitte das app-spezifische Passwort eingeben.");
      let calendars: string[];
      try {
        calendars = await new AppleCalendar({ ...config, icloud_user: body.user.trim(), icloud_app_password: app_password }).listCalendars();
      } catch (e) {
        throw new HttpError(400, `Anmeldung bei iCloud fehlgeschlagen: ${e instanceof Error ? e.message : e}. Ein app-spezifisches Passwort von account.apple.com verwenden.`);
      }
      const me = (await listUsers()).find((u) => u.id === user.id);
      const entry = { user_id: user.id, name: (me?.name ?? user.name).slice(0, 40), user: body.user.trim(), app_password, ignored: prev?.ignored ?? [] };
      await d.settings.update({ icloud_personal: [...config.icloud_personal.filter((p) => p.user_id !== user.id), entry] });
      await audit({ agent: "admin", action: "icloud_personal", level: 1, result: "gespeichert", user_id: user.id });
      json(res, 200, { ok: true, prefix: `${entry.name}: `, calendars });
      return true;
    }
    if (route === "me/icloud" && method === "DELETE") {
      requireAdult(user);
      await d.settings.update({ icloud_personal: config.icloud_personal.filter((p) => p.user_id !== user.id) });
      await audit({ agent: "admin", action: "icloud_personal", level: 1, result: "entfernt", user_id: user.id });
      json(res, 200, { ok: true });
      return true;
    }

    // ── Konten ───────────────────────────────────────────────────────────
    // Gemeinsame Konten sehen alle Erwachsenen (der Admin verwaltet sie), persönliche nur ihr Inhaber.
    if (route === "accounts" && method === "GET") {
      requireAdult(user);
      const { data, error } = await db().from("accounts").select("*").order("label");
      if (error) throw error;
      const rows = (data ?? []).filter((a) => (!a.holder_id || a.holder_id === user.id) && !isRemovedAccount(a.id)).map((a) => ({ ...a, hidden: isHiddenAccount(a.id), auto_sync: autoSyncEnabled(a.id) }));
      json(res, 200, user.role === "admin" ? rows : rows.filter((a) => a.holder_id === user.id));
      return true;
    }
    const accRoute = route.match(/^accounts(?:\/([0-9a-f-]{36}))?$/);
    if (accRoute && (method === "POST" || method === "PUT")) {
      requireAdult(user);
      const b = AccountBody.parse(await d.readBody(req));
      if (!isValidIban(b.iban)) throw new HttpError(400, "IBAN ist ungültig");
      // Nur „gemeinsam“ (Admin) oder „nur ich“ – fremde persönliche Konten legt niemand an
      const holder = user.role === "admin" ? (b.holder_id && b.holder_id !== user.id ? null : b.holder_id ?? null) : user.id;
      if (b.holder_id && b.holder_id !== user.id) throw new HttpError(403, "Persönliche Konten kann nur die Inhaberin bzw. der Inhaber selbst anlegen.");
      if (!canManageAccount(user, holder)) throw new HttpError(403, "Gemeinsame Konten verwaltet der Admin.");
      if (accRoute[1]) {
        const { data: cur } = await db().from("accounts").select("holder_id").eq("id", accRoute[1]).maybeSingle();
        if (!cur || !canManageAccount(user, cur.holder_id)) throw new HttpError(404, "Konto nicht gefunden");
      }
      const users = await listUsers();
      const iban = normalizeIban(b.iban);
      if (b.bank && !loginUsable(config, b.bank, holder, users)) throw new HttpError(403, "Dieser Bankzugang gehört jemand anderem.");
      // Standardkonto: eins unter den gemeinsamen Konten und je Person eins unter ihren persönlichen
      const { hidden, auto_sync, ...body } = b;
      // Ein ausgeblendetes Konto kann kein Standardkonto sein
      const isDefault = b.is_default === true && hidden !== true;
      if (isDefault) {
        const clear = db().from("accounts").update({ is_default: false }).eq("is_default", true);
        await (holder ? clear.eq("holder_id", holder) : clear.is("holder_id", null));
      }
      // Bankzugang aus der IBAN bestimmen, wenn keiner gewählt ist (bevorzugt der eigene)
      const personalKey = holder ? `${keyForBlz(iban.slice(4, 12))}_${holder.replace(/-/g, "").slice(0, 8)}` : null;
      const row = { ...body, is_default: isDefault, bank: b.bank || loginFor(config, iban, holder, users) || personalKey || keyForBlz(iban.slice(4, 12)), iban, holder_id: holder };
      const q = accRoute[1] ? db().from("accounts").update(row).eq("id", accRoute[1]).select("id") : db().from("accounts").insert(row).select("id");
      const { data: saved, error } = await q;
      if (error) throw new HttpError(400, error.message);
      const savedId = accRoute[1] ?? (saved as { id: string }[] | null)?.[0]?.id;
      if (!accRoute[1]) unmarkRemoved(iban);
      if (savedId && hidden !== undefined) setHiddenAccount(savedId, hidden);
      if (savedId && auto_sync !== undefined) setAutoSync(savedId, auto_sync);
      await audit({ agent: "admin", action: "account_saved", level: 1, result: b.label, user_id: user.id });
      json(res, 200, { ok: true });
      return true;
    }
    if (accRoute?.[1] && method === "DELETE") {
      requireAdult(user);
      const { data: cur } = await db().from("accounts").select("holder_id, iban, label").eq("id", accRoute[1]).maybeSingle();
      if (!cur || !canManageAccount(user, cur.holder_id)) throw new HttpError(404, "Konto nicht gefunden");
      // Zahlungsempfänger, die dieses Konto als Standard hatten, lösen
      await db().from("payees").update({ default_account_id: null }).eq("default_account_id", accRoute[1]);
      const { error } = await db().from("accounts").delete().eq("id", accRoute[1]);
      // Hängen noch alte Zahlungen daran, bleibt die Zeile – aber unsichtbar und vom Hausgeist ignoriert
      markRemoved(accRoute[1], normalizeIban(cur.iban ?? ""), Boolean(error));
      await audit({ agent: "admin", action: "account_removed", level: 1, result: cur.label, user_id: user.id });
      json(res, 200, { ok: true });
      return true;
    }

    // ── Kontostände und Umsätze (nur lesend) ─────────────────────────────
    // ── Verträge und Kredite (Admin) ─────────────────────────────────────────
    const conRoute = route.match(/^contracts(?:\/([0-9a-f-]{36}))?$/);
    if (conRoute) {
      requireAdmin(user);
      if (method === "GET" && !conRoute[1]) {
        const { data, error } = await db().from("contracts").select("*").order("provider");
        if (error) throw new HttpError(500, error.message);
        const recurring = d.banking ? d.banking.recurringFor(user) : [];
        const taken = new Set<string>();
        const rows = (data ?? []).map((c) => {
          let x = contractExtra(c.id);
          // Louis ordnet zu, was noch nicht zugeordnet ist
          if (!x.recurring_key) {
            const m = matchRecurring(c, recurring, taken);
            if (m) x = setContractExtra(c.id, { recurring_key: m.key, auto_matched: true });
          }
          if (x.recurring_key) taken.add(x.recurring_key);
          const r = recurring.find((y) => y.key === x.recurring_key);
          return { ...c, ...x, payment: r ? { key: r.key, name: r.name, amount_cents: r.amount_cents, interval: r.interval, last_date: r.last_date, next_date: r.next_date, account: r.account } : null,
            notice_deadline: noticeDeadline(c.end_date, c.notice_period_days) };
        });
        const suggestions = recurring.filter((r) => !taken.has(r.key)).map((r) => ({ key: r.key, name: r.name, amount_cents: r.amount_cents, interval: r.interval, monthly_cents: Math.round(monthlyOf(r)), last_date: r.last_date, next_date: r.next_date, account: r.account }))
          .sort((a, b) => b.monthly_cents - a.monthly_cents);
        json(res, 200, { contracts: rows, suggestions });
        return true;
      }
      if (method === "POST" || method === "PUT") {
        const b = ContractBody.parse(await d.readBody(req));
        const row = { title: b.title, provider: b.provider, monthly_cents: b.monthly_cents ?? null, start_date: b.start_date ?? null, end_date: b.end_date ?? null,
          notice_period_days: b.notice_period_days ?? null, auto_renew_months: b.auto_renew_months ?? null, ...(method === "POST" ? { owner_id: user.id } : {}) };
        const q = conRoute[1] ? db().from("contracts").update(row).eq("id", conRoute[1]).select("id").single() : db().from("contracts").insert(row).select("id").single();
        const { data: saved, error } = await q;
        if (error || !saved) throw new HttpError(400, error?.message ?? "Nicht gespeichert");
        setContractExtra(saved.id, {
          kind: b.kind, interest_rate: b.interest_rate ?? null, loan_cents: b.loan_cents ?? null, remaining_cents: b.remaining_cents ?? null,
          remaining_at: b.remaining_cents != null ? new Date().toISOString().slice(0, 10) : null,
          // Explizit gewählte Zahlung gilt; „automatisch“ (undefined) lässt Louis zuordnen
          ...(b.recurring_key !== undefined ? { recurring_key: b.recurring_key, auto_matched: false } : {}),
        });
        await audit({ agent: "admin", action: "contract_saved", level: 1, result: `${b.provider}: ${b.title}`, user_id: user.id });
        json(res, 200, { ok: true, id: saved.id });
        return true;
      }
      if (method === "DELETE" && conRoute[1]) {
        const { error } = await db().from("contracts").delete().eq("id", conRoute[1]);
        if (error) throw new HttpError(409, "Vertrag kann nicht gelöscht werden.");
        removeContractExtra(conRoute[1]);
        json(res, 200, { ok: true });
        return true;
      }
    }

    // Kurzer Stand je Bereich für die Einstellungen („2 verbunden“, „3 Konten · 9 Verträge“ …) – nur Zahlen
    if (route === "settings-summary" && method === "GET") {
      requireAdult(user);
      const admin = user.role === "admin";
      const safe = async <T>(p: Promise<T>, fallback: T): Promise<T> => p.catch(() => fallback);
      const { data: meta } = await db().from("mailboxes").select("name, owner_id");
      const owners = new Map((meta ?? []).map((x) => [x.name as string, x.owner_id as string | null]));
      const mailboxes = config.mailboxes.filter((mb) => admin || owners.get(mb.name) === user.id).length;
      const accounts = d.banking ? (await safe(d.banking.accounts(), [])).filter((a) => !a.holder_id || a.holder_id === user.id).length : 0;
      const contracts = admin ? (await db().from("contracts").select("id", { count: "exact", head: true })).count ?? 0 : null;
      const calendars = d.calendar ? (await safe(d.calendar.apple.calendars(admin ? undefined : user.id), [])).length : 0;
      const people = admin ? (await safe(listUsers(), [])).length : null;
      const problems = (d.selfTest?.results() ?? []).filter((c) => !c.ok).length;
      json(res, 200, { mailboxes, accounts, contracts, calendars, people, problems });
      return true;
    }
    if (route === "status" && method === "GET") {
      requireAdult(user);
      const day = 48 * 3_600_000;
      const areas = [...activity.entries()].map(([key, a]) => {
        const recent = a.errors.filter((e) => Date.now() - e.at < day);
        const last = recent[recent.length - 1];
        return { key, label: AREA_LABEL[key] ?? key, last_active: new Date(a.last).toISOString(), errors_48h: recent.length,
          last_error: last?.msg ?? null, last_error_at: last ? new Date(last.at).toISOString() : null };
      }).filter((a) => AREA_LABEL[a.key]).sort((x, y) => y.errors_48h - x.errors_48h || x.label.localeCompare(y.label));
      const banks = d.banking ? (await d.banking.accounts()).filter((a) => !a.holder_id || a.holder_id === user.id).map((a) => {
        const s = d.banking!.data.get(a.id);
        return { label: a.label, status: s?.status ?? "neu", fetched_at: s?.fetched_at ?? null, error: s?.error ?? null };
      }) : [];
      json(res, 200, {
        version: process.env.HAUSGEIST_VERSION ?? "dev", started_at: new Date(startedAt).toISOString(),
        cost_today_usd: Number((await spentToday().catch(() => 0)).toFixed(3)), budget_usd: d.config.daily_budget_usd,
        banks, areas,
        checks: d.selfTest?.results() ?? [],
      });
      return true;
    }
    if (route === "status/selftest" && method === "POST") {
      requireAdult(user);
      json(res, 200, { checks: d.selfTest ? await d.selfTest.run() : [] });
      return true;
    }
    if (route === "bank/overview" && method === "GET") {
      requireAdult(user);
      if (!d.banking) throw new HttpError(404, "Nicht verfügbar");
      const rows = (await d.banking.accounts()).filter((a) => !a.holder_id || a.holder_id === user.id);
      const rec = d.banking.recurringFor(user);
      const soon = isoDay(new Date(Date.now() + 14 * 86_400_000));
      json(res, 200, {
        enabled: d.banking.enabled,
        accounts: rows.map((a) => {
          const s = d.banking!.data.get(a.id);
          return {
            account_id: a.id, label: a.label, iban: a.iban, personal: Boolean(a.holder_id),
            balance_cents: s?.balance?.booked_cents ?? null, available_cents: s?.balance?.available_cents ?? null,
            fetched_at: s?.fetched_at ?? null, status: s?.status ?? "neu", error: s?.error ?? null,
          };
        }),
        upcoming: rec.filter((r) => r.next_date <= soon).sort((a, b) => a.next_date.localeCompare(b.next_date))
          .map((r) => ({ name: r.name, amount_cents: r.amount_cents, date: r.next_date, account: r.account, interval: r.interval })),
        recurring: rec.map((r) => ({ name: r.name, amount_cents: r.amount_cents, previous_cents: r.previous_cents, interval: r.interval, last_date: r.last_date, next_date: r.next_date, account: r.account })),
      });
      return true;
    }
    if (route === "bank/transactions" && method === "GET") {
      requireAdult(user);
      if (!d.banking) throw new HttpError(404, "Nicht verfügbar");
      const q = new URL(req.url ?? "", "http://x").searchParams;
      const id = q.get("account") ?? "";
      const days = Math.min(Math.max(Number(q.get("days") ?? 60) || 60, 1), 400);
      const acc = (await d.banking.accounts()).find((a) => a.id === id);
      if (!acc || (acc.holder_id && acc.holder_id !== user.id)) throw new HttpError(404, "Konto nicht gefunden");
      // Noch nie abgerufen → einfach keine Umsätze (kein Fehler)
      const s = d.banking.data.get(id);
      const from = isoDay(new Date(Date.now() - days * 86_400_000));
      json(res, 200, { transactions: (s?.transactions ?? []).filter((t) => t.date >= from).reverse().slice(0, 500) });
      return true;
    }
    // Ausgaben eines Monats mit Kategorie je Buchung – zum selbst Einordnen
    if (route === "bank/spending" && method === "GET") {
      requireAdult(user);
      if (!d.banking || !d.spending) throw new HttpError(404, "Nicht verfügbar");
      const q = new URL(req.url ?? "", "http://x").searchParams;
      const month = /^\d{4}-\d{2}$/.test(q.get("month") ?? "") ? q.get("month")! : isoDay(new Date()).slice(0, 7);
      const accs = (await d.banking.accounts()).filter((a) => !a.holder_id || a.holder_id === user.id);
      const snaps = d.banking.data.all().filter((s) => accs.some((a) => a.id === s.account_id));
      const own = new Set(snaps.map((s) => s.iban.replace(/\s+/g, "").toUpperCase()));
      const out = snaps.flatMap((s) => s.transactions
        .filter((t) => t.amount_cents < 0 && t.date.startsWith(month) && !(t.iban && own.has(t.iban.replace(/\s+/g, "").toUpperCase())))
        .map((t) => ({ t, account: accs.find((a) => a.id === s.account_id)?.label ?? "" })));
      await d.spending.learn(out.map((x) => x.t)).catch(() => 0);
      const months = [...new Set(snaps.flatMap((s) => s.transactions.map((t) => t.date.slice(0, 7))))].sort().reverse().slice(0, 14);
      json(res, 200, {
        month, months, categories: d.spending.categories(),
        transactions: out.sort((a, b) => b.t.date.localeCompare(a.t.date)).map(({ t, account }) => {
          const e = d.spending!.explain(t);
          return { ...t, account, category: e.category ?? "Sonstiges", source: e.source };
        }),
        summary: d.spending.month(snaps, month).map((r) => ({ category: r.category, cents: r.cents, count: r.count })),
      });
      return true;
    }
    if (route === "bank/spending/category" && method === "PUT") {
      requireAdult(user);
      if (!d.banking || !d.spending) throw new HttpError(404, "Nicht verfügbar");
      const body = z.object({ tx_id: z.string().min(4), category: z.string().min(1).max(40).nullable(), scope: z.enum(["one", "similar"]).default("one") }).parse(await d.readBody(req));
      const accs = (await d.banking.accounts()).filter((a) => !a.holder_id || a.holder_id === user.id);
      const tx = d.banking.data.all().filter((s) => accs.some((a) => a.id === s.account_id)).flatMap((s) => s.transactions).find((t) => t.id === body.tx_id);
      if (!tx) throw new HttpError(404, "Buchung nicht gefunden");
      if (body.category === null) d.spending.clearTx(tx.id); else d.spending.setTx(tx, body.category, body.scope);
      await audit({ agent: "admin", action: "spending_category", level: 1, user_id: user.id, result: body.category ?? "zurückgesetzt", detail: { scope: body.scope } });
      json(res, 200, { ok: true, categories: d.spending.categories() });
      return true;
    }
    if (route === "bank/refresh" && method === "POST") {
      requireAdult(user);
      if (!d.banking?.enabled) throw new HttpError(400, "Für den Umsatzabruf zuerst die FinTS-Produkt-ID unter Konten eintragen.");
      const body = z.object({ account_id: z.string().uuid() }).parse(await d.readBody(req));
      const acc = (await d.banking.accounts()).find((a) => a.id === body.account_id);
      if (!acc || (acc.holder_id && acc.holder_id !== user.id)) throw new HttpError(404, "Konto nicht gefunden");
      const id = randomUUID();
      const job: BankJob = { user_id: user.id, status: "running", approval: false, at: Date.now() };
      bankJobs.set(id, job);
      const me = (await listUsers()).find((u) => u.id === user.id);
      d.banking.syncOne(acc, {
        wait: true,
        hooks: { onBankApproval: async (text) => { job.approval = true; if (me?.notify_service) await d.ha.notify(me.notify_service, sender("finance", "Banking-App öffnen"), `${acc.label}: ${text}`).catch(() => undefined); /* Hinweis ist nur Komfort – Abruf läuft weiter, Freigabe geht auch ohne Push */ } },
      })
        .then((r) => { job.status = "done"; job.result = { fresh: r.fresh.length, balance_cents: r.snapshot.balance?.booked_cents ?? null }; })
        .catch((e) => { job.status = "error"; job.error = e instanceof Error ? e.message : String(e); });
      json(res, 200, { job: id });
      return true;
    }

    // ── Zahlungsempfänger ────────────────────────────────────────────────
    if (route === "payees" && method === "GET") {
      requireAdmin(user);
      const { data, error } = await db().from("payees").select("id, name, ibans, default_account_id").order("name");
      if (error) throw error;
      json(res, 200, data ?? []);
      return true;
    }
    if (route === "payees" && method === "POST") {
      requireAdmin(user);
      const b = PayeeBody.parse(await d.readBody(req));
      if (!isValidIban(b.iban)) throw new HttpError(400, "IBAN ist ungültig");
      const iban = normalizeIban(b.iban);
      const { data: existing } = await db().from("payees").select("id, ibans").ilike("name", b.name).maybeSingle();
      const q = existing
        ? db().from("payees").update({ ibans: Array.from(new Set([...(existing.ibans ?? []), iban])), default_account_id: b.default_account_id ?? null }).eq("id", existing.id)
        : db().from("payees").insert({ name: b.name, ibans: [iban], default_account_id: b.default_account_id ?? null });
      const { error } = await q;
      if (error) throw new HttpError(400, error.message);
      json(res, 200, { ok: true });
      return true;
    }
    const payeeDel = route.match(/^payees\/([0-9a-f-]{36})$/);
    if (payeeDel && method === "DELETE") {
      requireAdmin(user);
      const { error } = await db().from("payees").delete().eq("id", payeeDel[1]);
      if (error) throw new HttpError(409, "Empfänger wird noch verwendet.");
      json(res, 200, { ok: true });
      return true;
    }

    // ── Home Assistant ───────────────────────────────────────────────────
    // ── Bankzugänge (FinTS) ──────────────────────────────────────────────
    // Bank im Verzeichnis suchen (Name, Ort, BIC, Bankleitzahl) oder per IBAN bestimmen
    if (route === "banks" && method === "GET") {
      requireAdult(user);
      json(res, 200, { banks: banksFor(config, user), product_id_set: Boolean(config.fints_product_id), payment_mode: config.payment_mode });
      return true;
    }
    if (route === "banks/search" && method === "GET") {
      requireAdult(user);
      const q = new URL(req.url ?? "", "http://x").searchParams.get("q") ?? "";
      const iban = q.replace(/\s+/g, "").toUpperCase();
      if (/^DE\d{20}$/.test(iban)) {
        const b = bankByBlz(iban.slice(4, 12));
        json(res, 200, { banks: b ? [b] : [], configured: loginForIban(config, iban) });
      } else json(res, 200, { banks: searchBanks(q) });
      return true;
    }
    // Neuen Bankzugang anlegen (Schlüssel aus der Bankleitzahl)
    if (route === "banks" && method === "POST") {
      requireAdult(user);
      const body = BankLoginBody.extend({ blz: z.string().regex(/^\d{8}$/), personal: z.boolean().optional() }).parse(await d.readBody(req));
      // Nicht-Admins legen immer persönliche Zugänge an; der Admin wählt
      const personal = user.role !== "admin" || Boolean(body.personal);
      const dir = bankByBlz(body.blz);
      if (!dir && !body.url) throw new HttpError(400, "Für diese Bankleitzahl ist keine FinTS-Adresse bekannt – bitte die Adresse der Bank angeben.");
      if (!body.pin) throw new HttpError(400, "Bitte die PIN eingeben.");
      const key = personal ? `${keyForBlz(body.blz)}_${user.id.replace(/-/g, "").slice(0, 8)}` : keyForBlz(body.blz);
      if (config.bank_logins[key] && !canManageBank(user, config.bank_logins[key])) throw new HttpError(409, "Für diese Bank gibt es schon einen gemeinsamen Zugang.");
      const next = { ...config.bank_logins, [key]: { login: body.login, pin: body.pin, blz: body.blz, name: body.name || dir?.name, ...(body.url ? { url: body.url } : {}), ...(personal ? { owner_id: user.id } : {}) } };
      await d.settings.update({ bank_logins: next });
      resetFintsStatus(config.dataDir, key);
      await audit({ agent: "admin", action: "bank_login", level: 1, result: key, user_id: user.id });
      json(res, 200, { ok: true, bank: key });
      return true;
    }
    const bankRoute = route.match(/^banks\/([a-z0-9_]{2,40})$/);
    if (bankRoute && method === "PUT") {
      const bank = bankRoute[1] as BankKey;
      if (!canManageBank(user, config.bank_logins[bank])) throw new HttpError(404, "Bankzugang nicht gefunden");
      const body = BankLoginBody.parse(await d.readBody(req));
      const pin = body.pin || config.bank_logins[bank]?.pin;
      if (!pin) throw new HttpError(400, "Bitte die PIN eingeben.");
      const prev = config.bank_logins[bank];
      const next = { ...config.bank_logins, [bank]: { ...prev, login: body.login, pin, ...(body.name ? { name: body.name } : {}), ...(body.blz ? { blz: body.blz } : {}), url: body.url || undefined,
        ...(body.tan_medium !== undefined ? { tan_medium: body.tan_medium.trim() || undefined } : {}) } };
      await d.settings.update({ bank_logins: next });
      resetFintsStatus(config.dataDir, bank);
      await audit({ agent: "admin", action: "bank_login", level: 1, result: bank, user_id: user.id });
      json(res, 200, { ok: true });
      return true;
    }
    if (bankRoute && method === "DELETE") {
      const bank = bankRoute[1] as BankKey;
      if (!canManageBank(user, config.bank_logins[bank])) throw new HttpError(404, "Bankzugang nicht gefunden");
      const next = { ...config.bank_logins };
      delete next[bank];
      await d.settings.update({ bank_logins: next });
      await audit({ agent: "admin", action: "bank_login_delete", level: 1, result: bank, user_id: user.id });
      json(res, 200, { ok: true });
      return true;
    }
    const bankTest = route.match(/^banks\/([a-z0-9_]{2,40})\/test$/);
    if (bankTest && method === "POST") {
      requireAdult(user);
      const bank = bankTest[1] as BankKey;
      // Gespeicherte Angaben nur für ihre Verwalter; sonst zählen nur die mitgeschickten (z. B. eigener Zugang bei derselben Bank)
      const body = BankLoginBody.extend({ blz: z.string().regex(/^\d{8}$/).optional(), fints_product_id: z.string().optional() })
        .extend({ async: z.boolean().optional() })
        .partial().parse(await d.readBody(req));
      const saved = canManageBank(user, config.bank_logins[bank]) ? config.bank_logins[bank] : undefined;
      const login = body.login || saved?.login;
      const pin = body.pin || saved?.pin;
      if (!login || !pin) throw new HttpError(400, "Bitte Anmeldename und PIN eingeben.");
      let blz = body.blz;
      if (!blz) {
        const { data: acc } = await db().from("accounts").select("iban").eq("bank", bank).limit(1);
        if (acc?.[0]) blz = blzFromIban(acc[0].iban);
      }
      blz ??= bankInfo(config, bank).blz ?? undefined;
      if (!blz) throw new HttpError(400, "Bankleitzahl unbekannt – bitte ein Konto dieser Bank anlegen.");
      const runTest = async (onApproval?: () => void) => {
        const productBefore = config.fints_product_id;
        if (body.fints_product_id) config.fints_product_id = body.fints_product_id;
        try {
          const me = (await listUsers()).find((u) => u.id === user.id);
          const r = await d.fints.test(bank, blz!, { login, pin, url: body.url || saved?.url }, {
            onBankApproval: async (text) => {
              onApproval?.();
              if (me?.notify_service) await d.ha.notify(me.notify_service, sender("finance", "Banking-App öffnen"), `${bankInfo(config, bank).name}: ${text}`).catch(() => undefined); /* Hinweis ist nur Komfort – Abruf läuft weiter, Freigabe geht auch ohne Push */
            },
          });
          // Gespeicherter Zugang mit denselben Angaben: gefundene Konten gleich übernehmen
          let imported = 0;
          if (saved && saved.login === login) {
            try { imported = await importAccounts(config, bank, r.accounts ?? []); } catch (e) { log.warn("Konten nicht übernommen", e); }
          }
          return { ...r, imported };
        } catch (e) {
          const msg = e instanceof Error ? e.message : String(e);
          // „fetch failed“ = Server gar nicht erreichbar (falsche oder veraltete Adresse)
          if (/fetch failed|ENOTFOUND|ECONNREFUSED|ETIMEDOUT|certificate/i.test(msg)) {
            const url = body.url || saved?.url || bankInfo(config, bank).url;
            throw new HttpError(400, `Der FinTS-Server der Bank ist nicht erreichbar (${url}). Die Adresse ist vermutlich veraltet – die richtige steht meist auf der Webseite der Bank unter „FinTS/HBCI“; unter „Erweitert“ eintragen.`);
          }
          throw new HttpError(400, msg);
        } finally {
          config.fints_product_id = productBefore;
        }
      };
      if (body.async) {
        // Läuft im Hintergrund – die App fragt alle paar Sekunden nach. So reißt keine Verbindung ab,
        // während man in der Banking-App freigibt (Proxies/Mobilfunk trennen lange stille Anfragen).
        const id = randomUUID();
        const job: BankJob = { user_id: user.id, status: "running", approval: false, at: Date.now() };
        bankJobs.set(id, job);
        for (const [k, j] of bankJobs) if (Date.now() - j.at > 30 * 60_000) bankJobs.delete(k);
        runTest(() => { job.approval = true; })
          .then((r) => { job.status = "done"; job.result = r; })
          .catch((e) => { job.status = "error"; job.error = e instanceof Error ? e.message : String(e); });
        json(res, 200, { job: id });
        return true;
      }
      json(res, 200, await runTest());
      return true;
    }
    // Konten aus einem Verbindungstest übernehmen (z. B. direkt nach dem Anlegen eines Zugangs)
    const bankImport = route.match(/^banks\/([a-z0-9_]{2,40})\/import$/);
    if (bankImport && method === "POST") {
      const bank = bankImport[1] as BankKey;
      if (!config.bank_logins[bank] || !canManageBank(user, config.bank_logins[bank])) throw new HttpError(404, "Bankzugang nicht gefunden");
      const body = z.object({ accounts: z.array(z.object({ iban: z.string(), name: z.string().optional().nullable() })).max(50) }).parse(await d.readBody(req));
      const imported = await importAccounts(config, bank, body.accounts.map((a) => ({ iban: a.iban, name: a.name ?? undefined })));
      json(res, 200, { ok: true, imported });
      return true;
    }
    const bankJob = route.match(/^banks\/test-jobs\/([0-9a-f-]{36})$/);
    if (bankJob && method === "GET") {
      requireAdult(user);
      const job = bankJobs.get(bankJob[1]);
      if (!job || job.user_id !== user.id) throw new HttpError(404, "Test nicht gefunden – bitte neu starten");
      json(res, 200, { status: job.status, approval: job.approval, result: job.result ?? null, error: job.error ?? null });
      return true;
    }

    // ── Energie-Sensoren automatisch erkennen ─────────────────────────
    if (route === "energy/detect" && method === "POST") {
      requireAdmin(user);
      const r = await detectFromHa(d.ha);
      json(res, 200, r);
      return true;
    }

    // ── Bring! direkt ────────────────────────────────────────────────
    if (route === "bring/test" && method === "POST") {
      requireAdmin(user);
      const b = z.object({ email: z.string().optional(), password: z.string().optional() }).parse(await d.readBody(req));
      try {
        const session = await d.bring.login(b.email || config.bring.email, b.password || config.bring.password);
        json(res, 200, { ok: true, lists: await d.bring.lists(session) });
      } catch (e) {
        throw new HttpError(400, e instanceof Error ? e.message : String(e));
      }
      return true;
    }

    // ── Netzwerk & PC ──────────────────────────────────────────────────
    if (route === "fritzbox/test" && method === "POST") {
      requireAdmin(user);
      d.fritz.reset();
      try {
        json(res, 200, { ok: true, ...(await d.fritz.info()), devices: (await d.fritz.hosts(true)).length });
      } catch (e) {
        throw new HttpError(400, e instanceof Error ? e.message : String(e));
      }
      return true;
    }
    if (route === "pc/test" && method === "POST") {
      requireAdmin(user);
      const b = z.object({ name: z.string().optional() }).parse(await d.readBody(req));
      let pc;
      try { pc = d.pc.find(b.name); } catch (e) { throw new HttpError(400, e instanceof Error ? e.message : String(e)); }
      if (!(await d.pc.online(pc))) {
        json(res, 200, { ok: false, online: false, message: `${pc.name} ist aus oder SSH ist nicht erreichbar (Port ${pc.port}).` });
        return true;
      }
      try {
        // Fester, harmloser Befehl für den Verbindungstest
        const r = await d.pc.run("whoami; hostname; (Get-CimInstance Win32_OperatingSystem).Caption", 30_000, pc);
        json(res, 200, { ok: true, online: true, message: r.stdout || r.stderr });
      } catch (e) {
        json(res, 200, { ok: false, online: true, message: e instanceof Error ? e.message : String(e) });
      }
      return true;
    }
    if (route === "pc/discover" && method === "POST") {
      requireAdmin(user);
      try {
        json(res, 200, { computers: await discoverComputers(await d.fritz.hosts(false), d.pc.list()) });
      } catch (e) {
        throw new HttpError(400, e instanceof Error ? e.message : String(e));
      }
      return true;
    }
    if (route === "pc/forget-host" && method === "POST") {
      requireAdmin(user);
      const fb = z.object({ host: z.string().optional() }).parse(await d.readBody(req));
      d.pc.forgetHost(fb.host);
      await audit({ agent: "admin", action: "pc_forget_host", level: 1, result: "ok", user_id: user.id });
      json(res, 200, { ok: true });
      return true;
    }

    if (route === "ha/entities" && method === "GET") {
      requireAdmin(user);
      const states = await d.ha.states();
      json(res, 200, states
        .map((s) => ({
          entity_id: s.entity_id, domain: s.entity_id.split(".")[0], state: s.state,
          name: String(s.attributes.friendly_name ?? s.entity_id), unit: (s.attributes.unit_of_measurement as string | undefined) ?? null,
        }))
        .sort((a, b) => a.entity_id.localeCompare(b.entity_id)));
      return true;
    }

    throw new HttpError(404, "Nicht gefunden");
  } catch (e) {
    if (e instanceof HttpError) json(res, e.status, { error: e.message });
    else if (e instanceof z.ZodError) json(res, 400, { error: e.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ") });
    else throw e;
    return true;
  }
}
