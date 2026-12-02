import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Config } from "./config.js";
import { logger } from "./log.js";

const log = logger("pakete");

/** Sendungsverfolgung: DHL (inkl. Deutsche Post) über die offizielle DHL-Schnittstelle. */
export interface Parcel {
  id: string;
  user_id: string;
  carrier: "dhl";
  number: string;
  label: string;
  added: number;
  status?: string;
  status_code?: string; // pre-transit | transit | delivered | failure | unknown
  last_event?: string;
  estimated?: string | null;
  checked?: number;
  delivered_at?: number | null;
}

export type ParcelChange = { parcel: Parcel; kind: "delivered" | "pickup" | "problem" | "update"; text: string };

const PICKUP = /filiale|packstation|abholbereit|abholung|zur abholung|paketshop|postfiliale|benachrichtigungskarte|parcel ?locker|pick ?up/i;
const PROBLEM = /nicht zugestellt|zustellung nicht möglich|zurück an|rücksendung|adressfehler|beschädigt|zoll|failed|return/i;

/** Sendungsnummern von DHL/Deutsche Post erkennen (JJD…, 12/14/20-stellig, 00340…) */
export function dhlNumbers(text: string): string[] {
  const out = new Set<string>();
  for (const m of text.matchAll(/\b(JJD\d{16,20}|JVGL\d{14,20}|00340\d{15}|\d{12}|\d{14}|\d{20}|[A-Z]{2}\d{9}DE)\b/g)) out.add(m[1]);
  return [...out];
}

export class Parcels {
  private file: string;
  private list: Parcel[];

  constructor(private readonly config: Config) {
    this.file = join(config.dataDir, "parcels.json");
    try { this.list = JSON.parse(readFileSync(this.file, "utf8")); } catch { this.list = []; }
  }

  private save() { try { writeFileSync(this.file, JSON.stringify(this.list)); } catch { /* egal */ } }

  get enabled(): boolean { return Boolean(this.config.dhl_api_key); }

  of(userId: string): Parcel[] {
    // Zugestellte nach 3 Tagen ausblenden
    return this.list.filter((p) => p.user_id === userId && (!p.delivered_at || Date.now() - p.delivered_at < 3 * 86_400_000));
  }

  /** Sendung hinzufügen (doppelte Nummern pro Person werden zusammengeführt). */
  add(userId: string, number: string, label: string): { parcel: Parcel; isNew: boolean } {
    const n = number.replace(/\s+/g, "").toUpperCase();
    const existing = this.list.find((p) => p.user_id === userId && p.number === n);
    if (existing) {
      if (label && (!existing.label || existing.label === existing.number)) existing.label = label;
      this.save();
      return { parcel: existing, isNew: false };
    }
    const parcel: Parcel = { id: Math.random().toString(36).slice(2, 10), user_id: userId, carrier: "dhl", number: n, label: label || n, added: Date.now() };
    this.list.push(parcel);
    this.list = this.list.filter((p) => Date.now() - p.added < 60 * 86_400_000);
    this.save();
    return { parcel, isNew: true };
  }

  remove(userId: string, idOrNumber: string): boolean {
    const before = this.list.length;
    this.list = this.list.filter((p) => !(p.user_id === userId && (p.id === idOrNumber || p.number === idOrNumber.toUpperCase())));
    this.save();
    return this.list.length < before;
  }

  /** Stand bei DHL abfragen und Änderung zurückgeben. */
  async refresh(p: Parcel): Promise<ParcelChange | null> {
    const key = this.config.dhl_api_key;
    if (!key) throw new Error("Für die DHL-Sendungsverfolgung fehlt der DHL-API-Schlüssel (dhl_api_key, kostenlos auf developer.dhl.com).");
    const res = await fetch(`https://api-eu.dhl.com/track/shipments?trackingNumber=${encodeURIComponent(p.number)}&language=de`, {
      headers: { "DHL-API-Key": key, Accept: "application/json" },
      signal: AbortSignal.timeout(15_000),
    });
    p.checked = Date.now();
    if (res.status === 404) { p.status = "Noch keine Daten bei DHL"; p.status_code = "unknown"; this.save(); return null; }
    if (res.status === 429) throw new Error("DHL: zu viele Abfragen – später erneut");
    if (!res.ok) throw new Error(`DHL antwortet mit HTTP ${res.status}`);
    const body = await res.json() as { shipments?: { status?: { statusCode?: string; status?: string; description?: string; timestamp?: string; location?: { address?: { addressLocality?: string } } }; estimatedTimeOfDelivery?: string; estimatedDeliveryTimeFrame?: { estimatedFrom?: string } }[] };
    const s = body.shipments?.[0];
    if (!s?.status) { this.save(); return null; }
    const where = s.status.location?.address?.addressLocality;
    const text = [s.status.description || s.status.status, where].filter(Boolean).join(" – ");
    const code = s.status.statusCode ?? "unknown";
    const changed = text && text !== p.last_event;
    p.status = s.status.status ?? s.status.description;
    p.status_code = code;
    p.last_event = text;
    p.estimated = s.estimatedTimeOfDelivery ?? s.estimatedDeliveryTimeFrame?.estimatedFrom ?? null;
    let change: ParcelChange | null = null;
    if (changed) {
      if (code === "delivered" && !p.delivered_at) {
        p.delivered_at = Date.now();
        change = PICKUP.test(text)
          ? { parcel: p, kind: "pickup", text: `Paket „${p.label}“ liegt zur Abholung bereit: ${text}` }
          : { parcel: p, kind: "delivered", text: `Paket „${p.label}“ zugestellt (${text})` };
      } else if (PICKUP.test(text)) change = { parcel: p, kind: "pickup", text: `Paket „${p.label}“ liegt zur Abholung bereit: ${text}` };
      else if (code === "failure" || PROBLEM.test(text)) change = { parcel: p, kind: "problem", text: `Problem mit Paket „${p.label}“: ${text}` };
      else change = { parcel: p, kind: "update", text: `Paket „${p.label}“: ${text}` };
    }
    this.save();
    return change;
  }

  /** Alle offenen Sendungen prüfen (höchstens alle 45 Minuten je Sendung). */
  async poll(): Promise<ParcelChange[]> {
    if (!this.enabled) return [];
    const out: ParcelChange[] = [];
    for (const p of this.list.filter((x) => !x.delivered_at && Date.now() - x.added < 30 * 86_400_000)) {
      if (p.checked && Date.now() - p.checked < 45 * 60_000) continue;
      try { const c = await this.refresh(p); if (c) out.push(c); } catch (e) { log.warn(`${p.number}: ${e instanceof Error ? e.message : e}`); }
    }
    return out;
  }
}
