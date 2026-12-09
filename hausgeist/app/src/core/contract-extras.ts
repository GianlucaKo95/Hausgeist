import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Recurring } from "./banking-data.js";

/**
 * Zusatzangaben zu Verträgen, die nicht in die Datenbank-Tabelle passen (ohne Schemaänderung):
 * Art (Vertrag/Kredit), Kreditdaten und die zugeordnete regelmäßige Zahlung.
 */
export interface ContractExtra {
  kind: "vertrag" | "kredit";
  /** Schlüssel der regelmäßigen Zahlung (Gegenüber), der dieser Vertrag zugeordnet ist */
  recurring_key?: string | null;
  /** Zuordnung von Louis (true) oder vom Nutzer (false) */
  auto_matched?: boolean;
  interest_rate?: number | null;    // % p. a.
  loan_cents?: number | null;       // Kreditsumme
  remaining_cents?: number | null;  // Restschuld (Stand)
  remaining_at?: string | null;
}

let file = "/data/contract-extras.json";
let cache: Record<string, ContractExtra> | null = null;

export function initContractExtras(dataDir: string): void { file = join(dataDir, "contract-extras.json"); cache = null; }

function load(): Record<string, ContractExtra> {
  if (!cache) { try { cache = JSON.parse(readFileSync(file, "utf8")); } catch { cache = {}; } }
  return cache!;
}

export function contractExtra(id: string): ContractExtra { return load()[id] ?? { kind: "vertrag" }; }

export function setContractExtra(id: string, patch: Partial<ContractExtra>): ContractExtra {
  const all = load();
  all[id] = { ...(all[id] ?? { kind: "vertrag" }), ...patch };
  try { writeFileSync(file, JSON.stringify(all, null, 1)); } catch { /* egal */ }
  return all[id];
}

export function removeContractExtra(id: string): void {
  const all = load();
  delete all[id];
  try { writeFileSync(file, JSON.stringify(all, null, 1)); } catch { /* egal */ }
}

const norm = (s: string) => s.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]/g, "");
const monthly = (r: Pick<Recurring, "amount_cents" | "interval">) =>
  r.interval === "jährlich" ? r.amount_cents / 12 : r.interval === "vierteljährlich" ? r.amount_cents / 3 : r.interval === "wöchentlich" ? r.amount_cents * 4.33 : r.amount_cents;

/**
 * Louis' Zuordnung: passende regelmäßige Zahlung zu einem Vertrag – nach Anbietername, sonst nach Betrag
 * (± 3 %). Bereits anderen Verträgen zugeordnete Zahlungen werden übersprungen.
 */
export function matchRecurring(c: { provider: string; title?: string | null; monthly_cents?: number | null }, recurring: Recurring[], taken: Set<string>): Recurring | undefined {
  const free = recurring.filter((r) => !taken.has(r.key));
  const p = norm(c.provider).slice(0, 10);
  const byName = p.length >= 3 ? free.find((r) => { const n = norm(r.name); return n.includes(p) || p.includes(n.slice(0, 10)); }) : undefined;
  if (byName) return byName;
  if (!c.monthly_cents) return undefined;
  const byAmount = free.filter((r) => Math.abs(monthly(r) - c.monthly_cents!) <= Math.max(100, c.monthly_cents! * 0.03));
  return byAmount.length === 1 ? byAmount[0] : undefined;
}

export { monthly as monthlyOf };
