import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { BankTx, AccountData } from "../adapters/payment.js";

/**
 * Kontostände und Umsätze auf dem Pi (nur lesend abgerufen, keine Datenbank-Änderung nötig)
 * und die Auswertungen daraus: Zahlungsabgleich, Auffälligkeiten, regelmäßige Zahlungen, Kontostand-Warnung.
 */

export interface AccountSnapshot {
  account_id: string;
  iban: string;
  label: string;
  holder_id: string | null;
  fetched_at: string | null;
  status: "ok" | "freigabe" | "fehler" | "neu";
  error?: string;
  balance: AccountData["balance"];
  transactions: BankTx[];
}

interface Store {
  /** 2 = Vorzeichen aus isCredit (vorher waren auch Gutschriften negativ) */
  version?: number;
  accounts: Record<string, AccountSnapshot>;
  /** Freigabe-ID → Buchungs-ID (Zahlung im Konto gefunden) */
  reconciled: Record<string, string>;
}

const DAY = 86_400_000;

export class BankingData {
  private readonly file: string;
  private store: Store;

  constructor(dataDir: string) {
    this.file = join(dataDir, "bank-data.json");
    try {
      const s = JSON.parse(readFileSync(this.file, "utf8")) as Partial<Store>;
      this.store = { version: 2, accounts: s.accounts ?? {}, reconciled: s.reconciled ?? {} };
      // Jahreswechsel-Fehler früherer Versionen: Buchungen mehr als 30 Tage in der Zukunft verwerfen (kommen korrigiert neu)
      const limit = new Date(Date.now() + 30 * DAY).toISOString().slice(0, 10);
      for (const a of Object.values(this.store.accounts)) a.transactions = a.transactions.filter((t) => t.date <= limit);
      // Alte Daten mit falschen Vorzeichen verwerfen – der nächste Abruf holt die 90 Tage neu
      if ((s.version ?? 1) < 2) { this.store.accounts = {}; this.save(); }
    } catch {
      this.store = { version: 2, accounts: {}, reconciled: {} };
    }
  }

  private save(): void {
    try { writeFileSync(this.file, JSON.stringify(this.store), { mode: 0o600 }); } catch { /* nächster Versuch */ }
  }

  get(accountId: string): AccountSnapshot | undefined { return this.store.accounts[accountId]; }
  all(): AccountSnapshot[] { return Object.values(this.store.accounts); }

  /** Ab wann neu abrufen: beim ersten Mal 90 Tage (so weit geht es meist ohne Freigabe), sonst ab der letzten Buchung − 7 Tage. */
  fetchFrom(accountId: string): Date {
    const s = this.store.accounts[accountId];
    const today = new Date().toISOString().slice(0, 10);
    // Buchungen „in der Zukunft“ (Jahreswechsel-Fehler, Vormerkungen) nie als Startpunkt – sonst Von > Bis (9010)
    const last = s?.transactions.map((t) => t.date).filter((d) => d <= today).sort().pop();
    if (!last) return new Date(Date.now() - 89 * DAY);
    const from = Math.max(Date.parse(`${last}T00:00:00Z`) - 7 * DAY, Date.now() - 89 * DAY);
    return new Date(Math.min(from, Date.now() - DAY));
  }

  /** Neue Buchungen einfügen (Dubletten nach ID), Stand merken. Gibt die neuen Buchungen zurück. */
  update(acc: { id: string; iban: string; label: string; holder_id: string | null }, data: AccountData): BankTx[] {
    const prev = this.store.accounts[acc.id];
    const known = new Set(prev?.transactions.map((t) => t.id) ?? []);
    const fresh = data.transactions.filter((t) => !known.has(t.id));
    const cutoff = new Date(Date.now() - 400 * DAY).toISOString().slice(0, 10);
    const transactions = [...(prev?.transactions ?? []), ...fresh].filter((t) => t.date >= cutoff).sort((a, b) => a.date.localeCompare(b.date)).slice(-3000);
    this.store.accounts[acc.id] = {
      account_id: acc.id, iban: acc.iban, label: acc.label, holder_id: acc.holder_id,
      fetched_at: new Date().toISOString(), status: "ok", balance: data.balance ?? prev?.balance ?? null, transactions,
    };
    this.save();
    // Beim allerersten Abruf ist alles „neu“ – dann nichts als neu melden
    return prev?.fetched_at ? fresh : [];
  }

  markProblem(acc: { id: string; iban: string; label: string; holder_id: string | null }, status: "freigabe" | "fehler", error: string): void {
    const prev = this.store.accounts[acc.id];
    this.store.accounts[acc.id] = {
      account_id: acc.id, iban: acc.iban, label: acc.label, holder_id: acc.holder_id,
      fetched_at: prev?.fetched_at ?? null, balance: prev?.balance ?? null, transactions: prev?.transactions ?? [],
      status, error: error.slice(0, 300),
    };
    this.save();
  }

  /** Konten entfernen, die es nicht mehr gibt. */
  prune(accountIds: string[]): void {
    for (const id of Object.keys(this.store.accounts)) if (!accountIds.includes(id)) delete this.store.accounts[id];
    this.save();
  }

  isReconciled(approvalId: string): boolean { return Boolean(this.store.reconciled[approvalId]); }
  reconcile(approvalId: string, txId: string): void { this.store.reconciled[approvalId] = txId; this.save(); }
  reconciledTx(approvalId: string): string | undefined { return this.store.reconciled[approvalId]; }
}

// ── Auswertungen ─────────────────────────────────────────────────────────

/** Gegenpartei vergleichbar machen („PayPal (Europe) S.a.r.l. et Cie., S.C.A.“ → „paypal europe“). */
export function counterpartyKey(t: Pick<BankTx, "name" | "iban" | "purpose">): string {
  const legal = new Set(["gmbh", "ag", "se", "kg", "co", "mbh", "ev", "sarl", "sca", "et", "cie", "ltd", "inc", "bv", "nv", "plc", "llc", "ug", "ohg", "kgaa"]);
  const name = t.name.toLowerCase()
    .replace(/\b([a-z])\.(?=[a-z]\.)/g, "$1") // „s.a.r.l.“ → „sarl.“, „b.v.“ → „bv.“
    .replace(/[^a-zäöüß0-9 ]/g, " ").split(/\s+/).filter((w) => w && !legal.has(w) && w.length > 1).slice(0, 3).join(" ");
  return name || t.iban || t.purpose.toLowerCase().slice(0, 24);
}

export interface Recurring {
  key: string;
  name: string;
  interval: "monatlich" | "vierteljährlich" | "jährlich" | "wöchentlich";
  amount_cents: number;
  previous_cents: number | null;
  last_date: string;
  next_date: string;
  count: number;
  account_id: string;
}

const median = (xs: number[]) => { const s = [...xs].sort((a, b) => a - b); return s.length ? s[Math.floor(s.length / 2)] : 0; };
const addDaysIso = (d: string, n: number) => new Date(Date.parse(`${d}T12:00:00Z`) + n * DAY).toISOString().slice(0, 10);

/** Regelmäßige Abbuchungen erkennen (Abos, Verträge, Versicherungen, Miete …). */
export function findRecurring(accountId: string, txs: BankTx[]): Recurring[] {
  const groups = new Map<string, BankTx[]>();
  for (const t of txs) {
    if (t.amount_cents >= 0) continue;
    const k = counterpartyKey(t);
    groups.set(k, [...(groups.get(k) ?? []), t]);
  }
  const out: Recurring[] = [];
  for (const [key, list] of groups) {
    if (list.length < 2) continue;
    const sorted = [...list].sort((a, b) => a.date.localeCompare(b.date));
    const gaps = sorted.slice(1).map((t, i) => (Date.parse(t.date) - Date.parse(sorted[i].date)) / DAY);
    const g = median(gaps);
    const interval = g >= 5 && g <= 9 ? "wöchentlich" : g >= 25 && g <= 35 ? "monatlich" : g >= 85 && g <= 97 ? "vierteljährlich" : g >= 350 && g <= 380 ? "jährlich" : null;
    if (!interval) continue;
    // Monatlich braucht mindestens 3 Buchungen; gleichmäßige Abstände
    const minCount = interval === "jährlich" || interval === "vierteljährlich" ? 2 : 3;
    if (sorted.length < minCount) continue;
    if (gaps.filter((x) => Math.abs(x - g) > (interval === "wöchentlich" ? 2 : 6)).length > gaps.length / 3) continue;
    // Beträge müssen stabil sein (Abo/Vertrag), sonst ist es z. B. der wöchentliche Supermarkt
    const amounts = sorted.map((t) => -t.amount_cents);
    const typical = median(amounts);
    if (amounts.filter((a) => Math.abs(a - typical) > typical * 0.2).length > amounts.length / 3) continue;
    const last = sorted[sorted.length - 1];
    const prev = sorted[sorted.length - 2];
    const step = interval === "wöchentlich" ? 7 : interval === "monatlich" ? 30 : interval === "vierteljährlich" ? 91 : 365;
    let next = addDaysIso(last.date, step);
    if (interval === "monatlich") {
      // gleicher Tag im Folgemonat (Ende des Monats berücksichtigen)
      const d = new Date(`${last.date}T12:00:00Z`);
      const day = d.getUTCDate();
      const n = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1, 12));
      const lastDay = new Date(Date.UTC(n.getUTCFullYear(), n.getUTCMonth() + 1, 0, 12)).getUTCDate();
      n.setUTCDate(Math.min(day, lastDay));
      next = n.toISOString().slice(0, 10);
    }
    out.push({
      key, name: last.name || key, interval, amount_cents: -last.amount_cents, previous_cents: prev ? -prev.amount_cents : null,
      last_date: last.date, next_date: next, count: sorted.length, account_id: accountId,
    });
  }
  return out.sort((a, b) => b.amount_cents - a.amount_cents);
}

/** Preiserhöhung bei einer regelmäßigen Zahlung (≥ 3 % und ≥ 0,50 €). */
export function priceIncrease(r: Recurring): number | null {
  if (r.previous_cents === null || r.count < 3) return null;
  const diff = r.amount_cents - r.previous_cents;
  return diff >= 50 && diff / r.previous_cents >= 0.03 ? diff : null;
}

/** Auffälligkeiten unter neuen Buchungen: doppelte Abbuchung, neue Lastschrift, ungewöhnlich hoher Betrag. */
export function anomalies(history: BankTx[], fresh: BankTx[]): { tx: BankTx; reason: "doppelt" | "neue_lastschrift" | "ungewoehnlich_hoch"; detail: string }[] {
  const out: { tx: BankTx; reason: "doppelt" | "neue_lastschrift" | "ungewoehnlich_hoch"; detail: string }[] = [];
  const freshIds = new Set(fresh.map((t) => t.id));
  const older = history.filter((t) => !freshIds.has(t.id));
  const span = older.length ? (Date.now() - Date.parse(older[0].date)) / DAY : 0;
  for (const t of fresh) {
    if (t.amount_cents >= 0) continue;
    const key = counterpartyKey(t);
    const same = history.filter((x) => x.id !== t.id && counterpartyKey(x) === key);
    const twin = same.find((x) => x.amount_cents === t.amount_cents && Math.abs(Date.parse(x.date) - Date.parse(t.date)) <= 3 * DAY);
    if (twin && t.amount_cents <= -500) {
      out.push({ tx: t, reason: "doppelt", detail: `gleicher Betrag am ${twin.date}` });
      continue;
    }
    const before = older.filter((x) => counterpartyKey(x) === key);
    if (t.debit_order && before.length === 0 && span >= 45 && t.amount_cents <= -2000) {
      out.push({ tx: t, reason: "neue_lastschrift", detail: "Diese Firma hat bisher nie abgebucht" });
      continue;
    }
    if (before.length >= 3) {
      const typical = median(before.map((x) => -x.amount_cents));
      if (-t.amount_cents >= Math.max(typical * 2.5, typical + 5000)) out.push({ tx: t, reason: "ungewoehnlich_hoch", detail: `sonst meist ${(typical / 100).toFixed(2).replace(".", ",")} €` });
    }
  }
  return out;
}

/** Überweisung im Konto finden: gleiche Empfänger-IBAN und gleicher Betrag ab dem Freigabetag. */
export function findPayment(txs: BankTx[], p: { iban: string; amount_cents: number; since: string }): BankTx | null {
  const iban = p.iban.replace(/\s+/g, "").toUpperCase();
  return txs.find((t) => t.amount_cents === -p.amount_cents && t.date >= p.since.slice(0, 10) && (!t.iban || t.iban.toUpperCase() === iban)) ?? null;
}

/** Alle passenden Abbuchungen (gleicher Betrag, Empfänger-IBAN, ab Datum) – für Doppelzahlungen. */
export function findPayments(txs: BankTx[], p: { iban: string; amount_cents: number; since: string }): BankTx[] {
  const iban = p.iban.replace(/\s+/g, "").toUpperCase();
  return txs.filter((t) => t.amount_cents === -p.amount_cents && t.date >= p.since.slice(0, 10) && (!t.iban || t.iban.toUpperCase() === iban));
}

/** Bankarbeitstage zwischen zwei Daten (ohne Wochenenden). */
export function businessDaysBetween(fromIso: string, to: Date): number {
  let n = 0;
  const d = new Date(`${fromIso.slice(0, 10)}T12:00:00Z`);
  while (d.getTime() < to.getTime() - DAY / 2) {
    d.setUTCDate(d.getUTCDate() + 1);
    const wd = d.getUTCDay();
    if (wd !== 0 && wd !== 6) n++;
  }
  return n;
}
