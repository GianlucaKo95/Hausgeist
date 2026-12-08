import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isoDay } from "./time.js";
import type { Config } from "./config.js";
import { audit, db, listUsers } from "./db.js";
import type { AppUser } from "./checks.js";
import { formatEuro } from "./checks.js";
import { NeedsApprovalError, fintsTrail, fintsWire, type FinTSProvider, type TransferHooks, type BankTx } from "../adapters/payment.js";
import { BankingData, anomalies, findRecurring, priceIncrease, findPayment, businessDaysBetween, type Recurring, type AccountSnapshot } from "./banking-data.js";
import { bankInfo } from "./banks.js";
import { logger } from "./log.js";
import { visibleAccounts } from "./hidden-accounts.js";

const log = logger("umsaetze");

export interface AccountRow { id: string; label: string; iban: string; bank: string; holder_id: string | null }
export interface BankHint { user_ids: string[]; kind: string; key: string; text: string }

const eur = (c: number) => formatEuro(Math.abs(c));
const day = (iso: string) => new Date(`${iso.slice(0, 10)}T12:00:00Z`).toLocaleDateString("de-DE", { day: "2-digit", month: "2-digit" });

/** Darf diese Person das Konto sehen? Gemeinsame alle Erwachsenen, persönliche nur der Inhaber. */
export const visibleAccount = (u: Pick<AppUser, "id" | "role">, holder: string | null) => u.role !== "child" && (!holder || holder === u.id);

/**
 * Liest Kontostände und Umsätze per FinTS (nur lesend), speichert sie auf dem Pi und
 * leitet Hinweise ab: Zahlung nicht angekommen, Auffälligkeiten, Preiserhöhungen, Kontostand knapp.
 */
export class BankSync {
  readonly data: BankingData;
  /** Wann zuletzt um eine Freigabe gebeten wurde – überlebt Neustarts (sonst bei jedem Update erneut). */
  private get hintFile() { return join(this.config.dataDir, "bank-approval-hints.json"); }
  private get lastApprovalHint(): Record<string, number> {
    try { return JSON.parse(readFileSync(this.hintFile, "utf8")); } catch { return {}; }
  }
  private noteApprovalHint(bank: string) {
    try { writeFileSync(this.hintFile, JSON.stringify({ ...this.lastApprovalHint, [bank]: Date.now() })); } catch { /* egal */ }
  }

  constructor(private readonly config: Config, private readonly fints: FinTSProvider) {
    this.data = new BankingData(config.dataDir ?? "/data");
  }

  get enabled(): boolean {
    return this.config.bank_sync && Boolean(this.config.fints_product_id.trim());
  }

  async accounts(): Promise<AccountRow[]> {
    const { data, error } = await db().from("accounts").select("id, label, iban, bank, holder_id");
    if (error) throw error;
    return visibleAccounts((data ?? []) as AccountRow[]);
  }

  /** Ein Konto abrufen. wait = auf Freigabe in der Banking-App warten (nur auf ausdrücklichen Wunsch). */
  async syncOne(acc: AccountRow, opts: { wait?: boolean; hooks?: TransferHooks } = {}): Promise<{ fresh: BankTx[]; snapshot: AccountSnapshot }> {
    if (!this.config.bank_logins[acc.bank]) throw new Error(`Für ${acc.label} ist kein Bankzugang hinterlegt.`);
    try {
      fintsTrail(); fintsWire();
      const d = await this.fints.accountData(acc.bank, acc.iban, this.data.fetchFrom(acc.id), opts);
      const fresh = this.data.update(acc, d);
      log.info(`${acc.label}: ${d.transactions.length} Buchungen gelesen, ${fresh.length} neu`);
      return { fresh, snapshot: this.data.get(acc.id)! };
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      this.data.markProblem(acc, e instanceof NeedsApprovalError ? "freigabe" : "fehler", msg);
      // Echte Fehler und Abrufe, bei denen auf die Freigabe gewartet wurde, für die Diagnose festhalten
      if (!(e instanceof NeedsApprovalError) || opts.wait) {
        await audit({ agent: "bank", action: "sync_error", level: 0, result: `${acc.label}: ${msg}`.slice(0, 500), detail: { bank: acc.bank, wait: Boolean(opts.wait), trail: fintsTrail(), wire: fintsWire() } }).catch(() => undefined);
      }
      throw e;
    }
  }

  /** Alle Konten im Hintergrund abrufen (ohne auf Freigaben zu warten) und Hinweise ableiten. */
  async syncAll(): Promise<BankHint[]> {
    if (!this.enabled) { log.info("Umsatzabruf aus (Einstellung oder FinTS-Produkt-ID fehlt)"); return []; }
    const accounts = await this.accounts();
    log.info(`Umsätze abrufen: ${accounts.length} Konten`);
    this.data.prune(accounts.map((a) => a.id));
    const users = (await listUsers()).filter((u) => u.role !== "child");
    const hints: BankHint[] = [];
    const freshBy: Record<string, BankTx[]> = {};
    const blocked = new Set<string>();
    // Ein Zugang nach dem anderen – Banken mögen keine parallelen Dialoge
    for (const acc of accounts) {
      if (blocked.has(acc.bank)) continue;
      try {
        freshBy[acc.id] = (await this.syncOne(acc)).fresh;
      } catch (e) {
        const recipients = this.recipients(acc, users, true);
        if (e instanceof NeedsApprovalError) blocked.add(acc.bank);
        if (e instanceof NeedsApprovalError && Date.now() - (this.lastApprovalHint[acc.bank] ?? 0) > 5 * 86_400_000) {
          this.noteApprovalHint(acc.bank);
          hints.push({
            user_ids: recipients, kind: "bank-freigabe", key: `freigabe|${acc.bank}|${isoDay(new Date())}`,
            text: `${bankInfo(this.config, acc.bank).name} möchte für die Umsätze eine Freigabe in der Banking-App (das verlangt die Bank etwa alle 90 Tage). Sag „Umsätze abrufen“ oder tippe in der App bei ${acc.label} auf „Aktualisieren“ – dann bestätigst du es einmal.`,
          });
        } else if (e instanceof NeedsApprovalError) {
          log.info(`${acc.label}: Bank möchte eine Freigabe – im Hintergrund übersprungen`);
        }
        if (!(e instanceof NeedsApprovalError)) {
          log.warn(`${acc.label}: Umsätze nicht abrufbar – ${e instanceof Error ? e.message : e}`);
        }
      }
    }
    hints.push(...(await this.analyze(accounts, freshBy, users)));
    return hints;
  }

  /** Empfänger: Inhaber bei persönlichen Konten, sonst alle Erwachsenen (bzw. nur der Admin für Zugangsdinge). */
  private recipients(acc: AccountRow, users: AppUser[], adminOnly = false): string[] {
    if (acc.holder_id) return [acc.holder_id];
    return users.filter((u) => (adminOnly ? u.role === "admin" : u.role !== "child")).map((u) => u.id);
  }

  async analyze(accounts: AccountRow[], freshBy: Record<string, BankTx[]>, users: AppUser[]): Promise<BankHint[]> {
    const hints: BankHint[] = [];
    const byId = new Map(accounts.map((a) => [a.id, a]));

    // 1. Auffälligkeiten unter den neuen Buchungen
    for (const [id, fresh] of Object.entries(freshBy)) {
      const acc = byId.get(id);
      const snap = this.data.get(id);
      if (!acc || !snap || !fresh.length) continue;
      for (const a of anomalies(snap.transactions, fresh)) {
        const what = a.reason === "doppelt" ? "Doppelte Abbuchung?" : a.reason === "neue_lastschrift" ? "Neue Lastschrift" : "Ungewöhnlich hohe Abbuchung";
        hints.push({
          user_ids: this.recipients(acc, users), kind: "umsatz", key: `umsatz|${a.tx.id}`,
          text: `${what} auf ${acc.label}: ${eur(a.tx.amount_cents)} an ${a.tx.name || "unbekannt"} am ${day(a.tx.date)} (${a.detail}).${a.tx.purpose ? ` Verwendungszweck: „${a.tx.purpose.slice(0, 80)}“.` : ""} Soll ich nachsehen, wofür das ist, oder einen Widerspruch vorbereiten?`,
        });
      }
      // 2. Preiserhöhung bei regelmäßigen Zahlungen (nur wenn die neueste Buchung gerade neu kam)
      const freshIds = new Set(fresh.map((t) => t.id));
      for (const r of findRecurring(id, snap.transactions)) {
        const inc = priceIncrease(r);
        const newest = snap.transactions.filter((t) => t.date === r.last_date && -t.amount_cents === r.amount_cents);
        if (!inc || !newest.some((t) => freshIds.has(t.id))) continue;
        hints.push({
          user_ids: this.recipients(acc, users), kind: "abo", key: `abo|${r.key}|${r.last_date}`,
          text: `${r.name} ist teurer geworden: ${eur(r.amount_cents)} statt ${eur(r.previous_cents ?? 0)} (${r.interval}, +${eur(inc)}). Soll ich prüfen, ob sich eine Kündigung oder ein Wechsel lohnt?`,
        });
      }
    }

    // 3. Freigegebene Überweisungen: im Konto angekommen?
    const since = new Date(Date.now() - 14 * 86_400_000).toISOString();
    const { data: pays } = await db().from("approvals").select("id, amount_cents, iban, account_id, decided_by, decided_at, invoices(issuer, status)")
      .eq("status", "approved").gte("decided_at", since);
    for (const p of pays ?? []) {
      const inv = p.invoices as unknown as { issuer: string; status: string } | null;
      if (!inv || inv.status !== "paid" || !p.account_id || this.data.isReconciled(p.id)) continue;
      const snap = this.data.get(p.account_id);
      if (!snap?.fetched_at) continue;
      const hit = findPayment(snap.transactions, { iban: p.iban, amount_cents: p.amount_cents, since: p.decided_at });
      if (hit) { this.data.reconcile(p.id, hit.id); continue; }
      if (businessDaysBetween(p.decided_at, new Date()) < 3) continue;
      const acc = byId.get(p.account_id);
      hints.push({
        user_ids: [p.decided_by ?? acc?.holder_id].filter(Boolean) as string[], kind: "zahlung", key: `zahlung|${p.id}`,
        text: `Die Überweisung an ${inv.issuer} über ${eur(p.amount_cents)} vom ${day(p.decided_at)} taucht noch nicht im Konto ${snap.label} auf. Soll ich bei der Bank nachsehen oder dem Empfänger Bescheid geben?`,
      });
    }

    // 4. Kontostand vs. anstehende Abbuchungen der nächsten 7 Tage
    const { data: pending } = await db().from("approvals").select("amount_cents, account_id").eq("status", "pending");
    const today = isoDay(new Date());
    const in7 = isoDay(new Date(Date.now() + 7 * 86_400_000));
    for (const acc of accounts) {
      const snap = this.data.get(acc.id);
      if (!snap?.balance || snap.status !== "ok") continue;
      const upcoming = findRecurring(acc.id, snap.transactions).filter((r) => r.interval !== "wöchentlich" && r.next_date >= today && r.next_date <= in7);
      const open = (pending ?? []).filter((x) => x.account_id === acc.id);
      const due = upcoming.reduce((s, r) => s + r.amount_cents, 0) + open.reduce((s, x) => s + x.amount_cents, 0);
      const balance = snap.balance.available_cents ?? snap.balance.booked_cents;
      if (!due || balance - due >= 0) continue;
      const first = upcoming.sort((a, b) => a.next_date.localeCompare(b.next_date))[0];
      const list = [...upcoming.slice(0, 3).map((r) => `${r.name} ${eur(r.amount_cents)} (${day(r.next_date)})`), ...(open.length ? [`${open.length} offene Rechnung(en)`] : [])].join(", ");
      hints.push({
        user_ids: this.recipients(acc, users), kind: "kontostand", key: `konto|${acc.id}|${first?.next_date ?? today}`,
        text: `Auf ${acc.label} wird es knapp: ${eur(balance)} verfügbar, in den nächsten 7 Tagen gehen voraussichtlich ${eur(due)} ab (${list}). Soll ich eine Umbuchung von einem anderen Konto vorbereiten?`,
      });
    }
    return hints;
  }

  /** Regelmäßige Zahlungen über alle sichtbaren Konten. */
  recurringFor(u: Pick<AppUser, "id" | "role">): (Recurring & { account: string })[] {
    return this.data.all().filter((s) => visibleAccount(u, s.holder_id))
      .flatMap((s) => findRecurring(s.account_id, s.transactions).map((r) => ({ ...r, account: s.label })));
  }

  snapshotsFor(u: Pick<AppUser, "id" | "role">): AccountSnapshot[] {
    return this.data.all().filter((s) => visibleAccount(u, s.holder_id));
  }
}
