import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isoDay } from "./time.js";
import type { Config } from "./config.js";
import { audit, db, listUsers } from "./db.js";
import type { AppUser } from "./checks.js";
import { formatEuro } from "./checks.js";
import { NeedsApprovalError, fintsTrail, fintsWire, type FinTSProvider, type TransferHooks, type BankTx } from "../adapters/payment.js";
import { BankingData, anomalies, findRecurring, priceIncrease, findPayments, businessDaysBetween, counterpartyKey, type Recurring, type AccountSnapshot } from "./banking-data.js";
import { bankInfo } from "./banks.js";
import { logger } from "./log.js";
import { autoSyncEnabled, visibleAccounts } from "./hidden-accounts.js";

const log = logger("umsaetze");

export interface AccountRow { id: string; label: string; iban: string; bank: string; holder_id: string | null }
export interface BankHint { user_ids: string[]; kind: string; key: string; text: string }

const eur = (c: number) => formatEuro(Math.abs(c));

/** Buchungen zu einer Zahlung: Betrag + Empfänger-IBAN; ohne IBAN in der Buchung muss der Name passen. */
function paymentHits(snaps: AccountSnapshot[], p: { iban: string; amount_cents: number; since: string; issuer: string }): { tx: BankTx; account: string; account_id: string }[] {
  const issuerKey = counterpartyKey({ name: p.issuer, iban: "", purpose: "" }).split(" ")[0] ?? "";
  return snaps.flatMap((snap) => findPayments(snap.transactions, p)
    .filter((t) => t.iban || (issuerKey.length > 2 && counterpartyKey(t).includes(issuerKey)))
    .map((tx) => ({ tx, account: snap.label, account_id: snap.account_id })));
}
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
      // Automatische Aktualisierung für dieses Konto ausgeschaltet → nur auf Wunsch
      if (!autoSyncEnabled(acc.id)) continue;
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

    // 3. Freigegebene Überweisungen mit dem Konto abgleichen. Wiederholte Versuche sind jeweils eigene
    //    Rechnungen – daher nach Empfänger-IBAN + Betrag gruppieren:
    //    gebucht → Rechnung als bezahlt markieren (auch wenn der Versuch als „fehlgeschlagen“ galt),
    //    mehrfach gebucht → Doppelzahlung melden, gar nicht gebucht → nachfragen.
    const since = new Date(Date.now() - 21 * 86_400_000).toISOString();
    const { data: pays } = await db().from("approvals").select("id, invoice_id, amount_cents, iban, account_id, decided_by, decided_at, invoices(issuer, status)")
      .eq("status", "approved").gte("decided_at", since).order("decided_at");
    const groups = new Map<string, NonNullable<typeof pays>>();
    for (const p of pays ?? []) {
      if (!p.decided_at || !p.iban) continue;
      const k = `${String(p.iban).replace(/\s+/g, "").toUpperCase()}|${p.amount_cents}`;
      groups.set(k, [...(groups.get(k) ?? []), p]);
    }
    const snaps = this.data.all().filter((x) => x.fetched_at);
    for (const list of groups.values()) {
      const inv = (p: (typeof list)[number]) => p.invoices as unknown as { issuer: string; status: string } | null;
      const first = list[0];
      const issuer = inv(first)?.issuer ?? "";
      const hits = paymentHits(snaps, { iban: first.iban, amount_cents: first.amount_cents, since: first.decided_at!, issuer });
      const used = new Set<string>();
      for (const p of list) {
        if (this.data.isReconciled(p.id)) { used.add(this.data.reconciledTx(p.id) ?? ""); continue; }
      }
      // Buchungen den Versuchen der Reihe nach zuordnen: bezahlt markierte zuerst, dann die übrigen
      const order = [...list].sort((x, y) => Number(inv(y)?.status === "paid") - Number(inv(x)?.status === "paid") || String(x.decided_at).localeCompare(String(y.decided_at)));
      for (const p of order) {
        if (this.data.isReconciled(p.id)) continue;
        const hit = hits.find((h) => !used.has(h.tx.id) && h.tx.date >= String(p.decided_at).slice(0, 10));
        if (!hit) continue;
        used.add(hit.tx.id);
        this.data.reconcile(p.id, hit.tx.id);
        if (inv(p)?.status !== "paid") {
          await db().from("invoices").update({ status: "paid", review_note: `Im Konto gefunden: Buchung vom ${day(hit.tx.date)} auf ${hit.account}` }).eq("id", p.invoice_id);
          await audit({ agent: "bank", action: "payment_found", level: 1, result: `${issuer}: ${eur(p.amount_cents)} am ${hit.tx.date} (${hit.account})`, ref_table: "invoices", ref_id: p.invoice_id }).catch(() => undefined);
        }
      }
      const booked = hits.filter((h) => used.has(h.tx.id));
      if (booked.length > 1) {
        const acc = byId.get(booked[0].account_id);
        hints.push({
          user_ids: [first.decided_by ?? acc?.holder_id].filter(Boolean) as string[], kind: "doppelzahlung",
          key: `doppelt|${booked.map((h) => h.tx.id).sort().join(",")}`,
          text: `${issuer} wurde ${booked.length}× bezahlt: ${booked.map((h) => `${eur(h.tx.amount_cents)} am ${day(h.tx.date)} (${h.account})`).join(", ")}. Soll ich die Rückforderung der doppelten Zahlung vorbereiten?`,
        });
      }
      // Nichts gebucht, obwohl ein Versuch als übermittelt gilt
      const submitted = list.filter((p) => inv(p)?.status === "paid" && !this.data.isReconciled(p.id));
      if (!booked.length && submitted.length) {
        const p = submitted[0];
        const snap = this.data.get(p.account_id ?? "");
        if (snap?.fetched_at && businessDaysBetween(p.decided_at!, new Date()) >= 3) {
          hints.push({
            user_ids: [p.decided_by ?? byId.get(p.account_id ?? "")?.holder_id].filter(Boolean) as string[], kind: "zahlung", key: `zahlung|${p.id}`,
            text: `Die Überweisung an ${issuer} über ${eur(p.amount_cents)} vom ${day(p.decided_at!)} taucht noch nicht im Konto ${snap.label} auf. Soll ich bei der Bank nachsehen oder dem Empfänger Bescheid geben?`,
          });
        }
      }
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

  /**
   * Vor einer Überweisung: Ist dieselbe Zahlung (Empfänger-IBAN + Betrag) schon im Konto gebucht,
   * oder gab es kürzlich einen Versuch, dessen Ausgang unklar ist? Holt dafür frische Umsätze
   * (ohne auf eine App-Freigabe zu warten) und durchsucht alle Konten des Haushalts.
   */
  async paymentCheck(p: { iban: string; amount_cents: number; since: string; issuer: string; reference: string; payerAccountId: string; excludeApprovalId: string }): Promise<{
    booked: { tx: BankTx; account: string }[];
    unclear: { decided_at: string; account: string }[];
    fresh: boolean;
  }> {
    const accounts = await this.accounts();
    // Frühere freigegebene Versuche an denselben Empfänger mit demselben Betrag (je Versuch eine eigene Rechnung!)
    const since30 = new Date(Date.now() - 30 * 86_400_000).toISOString();
    const iban = p.iban.replace(/\s+/g, "").toUpperCase();
    const { data: earlier } = await db().from("approvals").select("id, decided_at, account_id, reference, invoices(status)")
      .eq("status", "approved").eq("iban", iban).eq("amount_cents", p.amount_cents).gte("decided_at", since30).neq("id", p.excludeApprovalId);
    // Derselbe Vorgang = gleicher Verwendungszweck oder innerhalb einer Woche. Monatliche Zahlungen gleicher Höhe
    // (Miete, Beiträge) sind dagegen eigene Vorgänge und dürfen nicht als „schon bezahlt“ gelten.
    const norm = (r: unknown) => String(r ?? "").toLowerCase().replace(/[^a-z0-9]/g, "");
    const week = Date.now() - 7 * 86_400_000;
    const all = (earlier ?? []).filter((e) => e.decided_at && (e.invoices as unknown as { status?: string } | null)?.status !== "rejected");
    const tried = all.filter((e) => (p.reference && norm(e.reference) === norm(p.reference)) || Date.parse(e.decided_at as string) >= week);
    const otherTx = new Set(all.filter((e) => !tried.includes(e)).map((e) => this.data.reconciledTx(e.id as string)).filter(Boolean) as string[]);
    const firstTry = tried.map((e) => e.decided_at as string).sort()[0];
    const since = firstTry && firstTry < p.since ? firstTry : p.since;
    // Frische Umsätze: Zahlerkonto und alle Konten früherer Versuche
    const ids = new Set([p.payerAccountId, ...tried.map((e) => e.account_id as string)]);
    let fresh = true;
    for (const acc of accounts.filter((a) => ids.has(a.id))) {
      try { await this.syncOne(acc, { wait: false }); } catch { fresh = false; }
    }
    const booked = paymentHits(this.data.all(), { iban, amount_cents: p.amount_cents, since, issuer: p.issuer }).filter((h) => !otherTx.has(h.tx.id));
    const unclear = tried.filter((e) => businessDaysBetween(e.decided_at as string, new Date()) < 3)
      .map((e) => ({ decided_at: e.decided_at as string, account: accounts.find((a) => a.id === e.account_id)?.label ?? "?" }));
    return { booked, unclear, fresh };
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
