import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createRequire } from "node:module";
import type * as Fints from "fints-lib";
import type { BankKey, Config } from "../core/config.js";
import { bankInfo } from "../core/banks.js";
import { logger } from "../core/log.js";

const log = logger("payment");
const require = createRequire(import.meta.url);
const fints = require("fints-lib") as typeof Fints;

export interface TransferOrder {
  bank: BankKey;
  fromIban: string;
  debtorName: string;
  toIban: string;
  toName: string;
  amountCents: number;
  reference: string;
  endToEndId: string;
}

export interface TransferHooks {
  /** Die Bank wartet auf die Freigabe in ihrer App (pushTAN, BestSign, DKB-App). */
  onBankApproval?: (text: string) => Promise<void>;
}

export type TransferResult =
  | { status: "submitted"; bankReference?: string; needsBankApproval: boolean }
  | { status: "dryrun" }
  | { status: "failed"; error: string };

export interface PaymentProvider {
  readonly name: string;
  transfer(order: TransferOrder, hooks?: TransferHooks): Promise<TransferResult>;
}

/** Testmodus: führt keine Überweisung aus, protokolliert nur. */
export class DryRunProvider implements PaymentProvider {
  readonly name = "dryrun";
  async transfer(order: TransferOrder): Promise<TransferResult> {
    log.info(`TESTMODUS – würde überweisen: ${order.amountCents / 100} EUR an ${order.toName} (${order.toIban})`);
    return { status: "dryrun" };
  }
}

/** Bankleitzahl aus einer deutschen IBAN (Stellen 5–12). */
export function blzFromIban(iban: string): string {
  const clean = iban.replace(/\s+/g, "").toUpperCase();
  if (!/^DE\d{20}$/.test(clean)) throw new Error("Nur deutsche IBANs werden per FinTS unterstützt.");
  return clean.slice(4, 12);
}

/**
 * Statusabfrage der App-Freigabe korrigieren: Die Bibliothek schickte die Abfragen mit derselben
 * Nachrichtennummer wie die Nachricht, die die Freigabe ausgelöst hat (und danach immer wieder mit derselben).
 * Die Bank lehnt doppelte Nachrichtennummern ab – die Freigabe in der App kam dann nie an.
 */
/**
 * HKTAN Prozess 4 mit Bezug auf ein Geschäftssegment (z. B. HKSPA).
 * Die Bibliothek setzt bei Prozess 4 immer „HKIDN“ als Bezug, egal was man angibt.
 */
function tanFor(version: number, segmentReference: string, segNo: number): unknown {
  const seg = new fints.HKTAN({ segNo, version, process: "4", segmentReference }) as unknown as { serialize: () => unknown[] };
  seg.serialize = () => ["4", segmentReference];
  return seg;
}

/**
 * HKTAN für die Statusabfrage der App-Freigabe: TAN-Prozess „S“ (FinTS 3.0, Decoupled).
 * Die Bibliothek kann „S“ nicht serialisieren – gleicher Aufbau wie Prozess 2, nur mit „S“.
 */
function statusSegment(version: number, aref: string): unknown {
  const seg = new fints.HKTAN({ segNo: 3, version, process: "2", aref }) as unknown as { serialize: () => unknown[] };
  const orig = seg.serialize.bind(seg);
  seg.serialize = () => { const r = orig(); r[0] = "S"; return r; };
  return seg;
}

(function patchDecoupledStatus() {
  type Mgr = { dialog: DialogInternals & { connection: { send(r: unknown): Promise<{ dialogId: string }> }; tanMethods: unknown[] };
    status: { transactionReference: string }; _counted?: boolean };
  const proto = (fints as unknown as { DecoupledTanManager: { prototype: Record<string, unknown> } }).DecoupledTanManager.prototype;
  proto.checkStatus = async function (this: Mgr) {
    const d = this.dialog;
    // Die auslösende Nachricht wurde gesendet, aber wegen der TAN-Anforderung nicht mitgezählt
    if (!this._counted) { d.msgNo++; this._counted = true; }
    const request = new fints.Request({
      blz: d.blz, name: d.name, pin: d.pin, systemId: d.systemId, dialogId: d.dialogId, msgNo: d.msgNo,
      segments: [statusSegment(d.hktanVersion >= 7 ? 7 : 6, this.status.transactionReference)],
      tanMethods: d.tanMethods,
    } as unknown as ConstructorParameters<typeof fints.Request>[0]);
    const response = await d.connection.send(request);
    d.msgNo++;
    if (response.dialogId) d.dialogId = response.dialogId;
    return response;
  };
})();

/** Innere Felder des Dialogs der FinTS-Bibliothek, die wir für den eigenen Dialogaufbau brauchen. */
type DialogInternals = {
  blz: string; name: string; pin: string; productId: string; systemId: string; dialogId: string; msgNo: number;
  hktanVersion: number;
  sync: () => Promise<unknown>;
  init: () => Promise<{ dialogId: string }>;
  send: (r: unknown) => Promise<{ dialogId: string }>;
};

type TanMethodLike = {
  name?: string; securityFunction?: string; decoupledMaxStatusRequests?: number;
  decoupledWaitBeforeFirstStatusRequest?: number; decoupledWaitBetweenStatusRequests?: number;
};

/**
 * Die Bank nennt die Wartezeiten der App-Freigabe in Sekunden, die Bibliothek wartet aber Millisekunden –
 * dadurch war die Wartezeit nach wenigen Millisekunden „abgelaufen“. Hier in Millisekunden umrechnen und
 * so viele Abfragen erlauben, dass mindestens 5 Minuten Zeit zum Freigeben bleiben.
 */
export function fixDecoupledTiming(methods: TanMethodLike[]): void {
  for (const m of methods) {
    if (m.decoupledMaxStatusRequests === undefined && m.decoupledWaitBetweenStatusRequests === undefined) continue;
    const first = m.decoupledWaitBeforeFirstStatusRequest ?? 5;
    const between = m.decoupledWaitBetweenStatusRequests ?? 3;
    m.decoupledWaitBeforeFirstStatusRequest = Math.max(first < 1000 ? first * 1000 : first, 3000);
    m.decoupledWaitBetweenStatusRequests = Math.max(between < 1000 ? between * 1000 : between, 2000);
    const needed = Math.ceil(5 * 60_000 / m.decoupledWaitBetweenStatusRequests);
    m.decoupledMaxStatusRequests = Math.max(m.decoupledMaxStatusRequests ?? needed, needed);
  }
}

/** App-Freigabe vor allen anderen Verfahren, damit niemand eine TAN abtippen muss. */
export function preferDecoupled<T extends TanMethodLike>(methods: T[]): T[] {
  const score = (m: T) =>
    m.decoupledMaxStatusRequests !== undefined ? 0 : /push|app|bestsign|decoupled|secure ?go/i.test(m.name ?? "") ? 1 : 2;
  return methods.sort((a, b) => score(a) - score(b));
}

export interface BankTestResult {
  accounts: { iban: string; name?: string }[];
  tanMethods: string[];
}

/** Schritt an die Fehlermeldung hängen, damit klar ist, wo die Bank abgelehnt hat. */
function tagStep(e: unknown, step: string): unknown {
  if (e instanceof Error && !(e instanceof fints.PinError)) e.message = `${e.message} [Schritt: ${step}]`;
  return e;
}

/** Übersetzt Bankfehler in verständliche Sätze. */
function explain(e: unknown): string {
  if (e instanceof fints.PinError) return "Anmeldename oder PIN falsch.";
  if (e instanceof fints.AuthenticationError) return "Die Bank hat die Anmeldung abgelehnt (Produkt-ID oder Zugang prüfen).";
  if (e instanceof fints.DecoupledTanError) {
    const detail = e.message.replace(/^Server error:\s*/, "");
    if (/timed out|Maximum status requests/i.test(detail)) return "Die Freigabe in der Banking-App kam nicht rechtzeitig (10 Minuten).";
    if (/cancel/i.test(detail)) return "Die Freigabe wurde abgebrochen.";
    return `Die Bank hat die Freigabe-Abfrage nicht angenommen: ${detail}`;
  }
  const msg = e instanceof Error ? e.message : String(e);
  if (/9078|produkt.{0,20}(nicht|unbekannt|ungültig)|product.{0,20}(not|unknown|invalid)/i.test(msg)) return `Die Bank lehnt die Produkt-ID ab: ${msg}`;
  if (/9391/.test(msg)) return `Die Bank kennt die Kundensystem-ID des Hausgeists nicht (9391). Bitte nach dem Update erneut testen. Originalmeldung: ${msg}`;
  if (/9370/.test(msg)) return `Die Bank lehnt die Signatur ab (9370 – falsches oder fehlendes TAN-Verfahren). Originalmeldung: ${msg}`;
  return msg;
}

const NO_DECOUPLED =
  "Die Bank verlangt eine TAN zum Abtippen. Bitte stell im Online-Banking die App-Freigabe (S-pushTAN, BestSign oder DKB-App) als TAN-Verfahren ein.";

/**
 * Überweisungen per FinTS 3.0 – jede deutsche Bank mit PIN/TAN-Zugang.
 * Freigabe läuft immer über die Banking-App der Bank (Decoupled TAN) –
 * der Hausgeist sieht und speichert niemals eine TAN.
 */
export class FinTSProvider implements PaymentProvider {
  readonly name = "fints";

  constructor(private readonly config: Config) {}

  private client(bank: BankKey, blz: string, override?: { login: string; pin: string; url?: string }) {
    const productId = this.config.fints_product_id.replace(/\s+/g, "");
    if (!productId) throw new Error("Die FinTS-Produkt-ID fehlt. Bitte in der App unter Verwaltung → Konten eintragen.");
    if (productId.length !== 25) throw new Error(`Die FinTS-Registrierungsnummer muss genau 25 Zeichen haben (eingetragen: ${productId.length}).`);
    const login = override ?? this.config.bank_logins[bank];
    const info = bankInfo(this.config, bank);
    if (!login) throw new Error(`Für ${info.name} ist noch kein Bankzugang hinterlegt.`);
    const url = login.url || info.url;
    if (!url) throw new Error(`Für ${info.name} ist keine FinTS-Adresse bekannt – bitte im Bankzugang eintragen.`);

    const state = { tanMethods: [] as string[] };
    // Kundensystem-ID merken: Nach der ersten Freigabe kennt die Bank den Hausgeist unter dieser ID
    // und verlangt (meist 90 Tage lang) keine neue Freigabe – bei jeder neuen ID dagegen schon.
    const systemKey = `${blz}|${(login as { login?: string }).login ?? ""}`;
    const systemIds = this.systemIds;
    // Nach jedem Dialogaufbau die App-Freigabe nach vorn sortieren.
    class Client extends fints.PinTanClient {
      /** Diese Bank verlangt schon für die Kontenliste (HKSPA) die starke Anmeldung (z. B. apoBank). */
      private spaNeedsTan = false;

      override async accounts(existing?: Fints.Dialog): Promise<Fints.SEPAAccount[]> {
        if (!existing && !this.spaNeedsTan) {
          try {
            return await super.accounts();
          } catch (e) {
            const msg = e instanceof Error ? e.message : String(e);
            if (!/9370|9075|9076|3076/.test(msg)) throw e;
            this.spaNeedsTan = true; // nochmal, diesmal mit HKTAN zur Kontenliste
          }
        }
        if (existing) return super.accounts(existing);
        const dialog = this.createDialog();
        await dialog.sync();
        await dialog.init();
        const dd = dialog as unknown as DialogInternals;
        const segments: unknown[] = [new fints.HKSPA({ segNo: 3 })];
        if (dd.hktanVersion >= 6) segments.push(tanFor(dd.hktanVersion >= 7 ? 7 : 6, "HKSPA", 4));
        const response = await dd.send((this as unknown as { createRequest(d: unknown, s: unknown[]): unknown }).createRequest(dialog, segments)) as unknown as { findSegment(c: unknown): { accounts: Fints.SEPAAccount[] } | undefined };
        await dialog.end();
        const hispa = response.findSegment(fints.HISPA);
        if (!hispa) throw new Error("Die Bank hat keine Kontenliste geliefert.");
        return hispa.accounts;
      }

      override createDialog(cfg?: Fints.DialogConfig) {
        const d = super.createDialog(cfg);
        const dd = d as unknown as DialogInternals;
        const origSync = dd.sync.bind(d);
        dd.sync = async () => {
          let r: unknown;
          try { r = await origSync(); }
          catch (e) { throw tagStep(e, "Synchronisierung"); }
          // „999“ (Einschritt ohne TAN) neben echten Verfahren: Die Bibliothek signiert dann ALLES mit 999 –
          // Banken wie die apoBank lehnen das ab (9370 „Anzahl Signaturen unzureichend“). Also weglassen.
          const real = (d.tanMethods as TanMethodLike[]).filter((m) => m.securityFunction !== "999");
          if (real.length) (d as unknown as { tanMethods: TanMethodLike[] }).tanMethods = real;
          const known = systemIds.get(systemKey);
          if (known) dd.systemId = known;
          fixDecoupledTiming(d.tanMethods as TanMethodLike[]);
          preferDecoupled(d.tanMethods as TanMethodLike[]);
          state.tanMethods = d.tanMethods.map((m: TanMethodLike) => m.name ?? m.securityFunction ?? "?");
          return r;
        };
        // Eigener Dialogaufbau: die Bibliothek schickt hier die Kundensystem-ID „0“ statt der beim
        // Synchronisieren erhaltenen (Sparkasse: 9391 „Kundensystem-ID ungültig“) und lässt beim
        // HKTAN den Segmentbezug HKIDN weg (Volksbanken/apoBank: 9050/9370).
        dd.init = async () => {
          preferDecoupled(d.tanMethods as TanMethodLike[]);
          const systemId = dd.systemId && dd.systemId !== "0" ? dd.systemId : "0";
          const segments: unknown[] = [
            new fints.HKIDN({ segNo: 3, blz: dd.blz, name: dd.name, systemId }),
            new fints.HKVVB({ segNo: 4, productId: dd.productId, lang: 0 }),
          ];
          if (dd.hktanVersion >= 6) {
            segments.push(new fints.HKTAN({ segNo: 5, version: dd.hktanVersion >= 7 ? 7 : 6, process: "4", segmentReference: "HKIDN" }));
          }
          let response: { dialogId: string };
          try {
            response = await dd.send(new fints.Request({
              blz: dd.blz, name: dd.name, pin: dd.pin, systemId, dialogId: dd.dialogId, msgNo: dd.msgNo,
              segments, tanMethods: d.tanMethods,
            } as unknown as ConstructorParameters<typeof fints.Request>[0]));
          } catch (e) {
            if (e instanceof fints.TanRequiredError) throw e;
            throw tagStep(e, `Anmeldung (Verfahren ${(d.tanMethods as TanMethodLike[]).map((m) => m.securityFunction).join("/")})`);
          }
          dd.dialogId = response.dialogId;
          state.tanMethods = d.tanMethods.map((m: TanMethodLike) => m.name ?? m.securityFunction ?? "?");
          return response;
        };
        return d;
      }
    }
    const client = new Client({
      url,
      blz,
      name: login.login,
      pin: login.pin,
      productId,
      timeout: 60_000,
      // bis zu ~5 Minuten auf die Freigabe in der Banking-App warten
      decoupledTanConfig: { maxStatusRequests: 100, waitBeforeFirstStatusRequest: 5000, waitBetweenStatusRequests: 3000, totalTimeout: 10 * 60_000 },
    });
    (client as unknown as { hgSystemKey: string }).hgSystemKey = systemKey;
    return { client, state };
  }

  /** Gemerkte Kundensystem-IDs je Bank und Zugang (auf dem Pi). */
  private get systemIds() {
    const file = join(this.config.dataDir ?? "/data", "fints-systems.json");
    const load = (): Record<string, string> => { try { return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {}; } catch { return {}; } };
    return {
      get: (k: string) => load()[k],
      set: (k: string, id: string) => { const all = load(); all[k] = id; writeFileSync(file, JSON.stringify(all), { mode: 0o600 }); },
      forget: (k: string) => { const all = load(); delete all[k]; writeFileSync(file, JSON.stringify(all), { mode: 0o600 }); },
    };
  }

  /** Führt op aus; verlangt die Bank eine App-Freigabe, wird darauf gewartet. */
  private async withApproval<T>(
    client: Fints.PinTanClient,
    op: () => Promise<T>,
    hooks?: TransferHooks,
  ): Promise<{ value: T } | { confirmed: true }> {
    const key = (client as unknown as { hgSystemKey?: string }).hgSystemKey;
    try {
      return { value: await op() };
    } catch (e) {
      if (!(e instanceof fints.TanRequiredError)) {
        // Bank kennt die gemerkte ID nicht mehr → beim nächsten Versuch neu anmelden
        if (key && /9391/.test(e instanceof Error ? e.message : String(e))) this.systemIds.forget(key);
        throw e;
      }
      if (!e.isDecoupledTan()) {
        await e.dialog?.end().catch(() => undefined);
        throw new Error(NO_DECOUPLED);
      }
      await hooks?.onBankApproval?.(e.challengeText || "Bitte in der Banking-App freigeben.");
      await client.handleDecoupledTanChallenge(e);
      const approvedId = (e.dialog as unknown as { systemId?: string } | undefined)?.systemId;
      if (key && approvedId && approvedId !== "0") this.systemIds.set(key, approvedId);
      await e.dialog?.end().catch(() => undefined);
      return { confirmed: true };
    }
  }

  private async accounts(client: Fints.PinTanClient, hooks?: TransferHooks): Promise<Fints.SEPAAccount[]> {
    const first = await this.withApproval(client, () => client.accounts(), hooks);
    if ("value" in first) return first.value;
    // Anmeldung war freigabepflichtig – jetzt erneut abrufen.
    const second = await this.withApproval(client, () => client.accounts(), hooks);
    if ("value" in second) return second.value;
    throw new Error("Die Bank hat nach der Freigabe keine Konten geliefert.");
  }

  /**
   * Prüft ohne Rückfrage, ob die Bank die Registrierungsnummer schon kennt.
   * Wartet NIE auf eine App-Freigabe: verlangt die Bank eine, ist die Nummer ja angenommen.
   */
  async probe(bank: BankKey, blz: string): Promise<"active" | "pending" | "pin" | "error"> {
    try {
      const { client } = this.client(bank, blz);
      await client.accounts();
      return "active";
    } catch (e) {
      if (e instanceof fints.TanRequiredError) {
        await e.dialog?.end().catch(() => undefined);
        return "active";
      }
      if (e instanceof fints.PinError) return "pin";
      const msg = e instanceof Error ? e.message : String(e);
      if (/9078|nicht registriert/i.test(msg)) return "pending";
      log.warn(`FinTS-Prüfung ${bankInfo(this.config, bank).name}: ${msg}`);
      return "error";
    }
  }

  /** Verbindungstest aus der App: Konten und TAN-Verfahren anzeigen. */
  async test(bank: BankKey, blz: string, login?: { login: string; pin: string; url?: string }, hooks?: TransferHooks): Promise<BankTestResult> {
    try {
      const { client, state } = this.client(bank, blz, login);
      const list = await this.accounts(client, hooks);
      return {
        accounts: list.map((a) => ({ iban: a.iban, name: (a as { accountName?: string }).accountName })),
        tanMethods: state.tanMethods,
      };
    } catch (e) {
      throw new Error(explain(e));
    }
  }

  async transfer(order: TransferOrder, hooks?: TransferHooks): Promise<TransferResult> {
    try {
      const { client } = this.client(order.bank, blzFromIban(order.fromIban));
      const list = await this.accounts(client, hooks);
      const account = list.find((a) => a.iban.replace(/\s+/g, "") === order.fromIban.replace(/\s+/g, ""));
      if (!account) return { status: "failed", error: `Das Konto ${order.fromIban} ist in diesem Bankzugang nicht freigeschaltet.` };

      const request: Fints.CreditTransferRequest = {
        debtorName: order.debtorName,
        creditor: { name: order.toName.slice(0, 70), iban: order.toIban.replace(/\s+/g, "") },
        amount: order.amountCents / 100,
        currency: "EUR",
        endToEndId: order.endToEndId,
        remittanceInformation: order.reference.slice(0, 140),
      };
      const result = await this.withApproval(client, () => client.creditTransfer(account, request), hooks);
      if ("value" in result) {
        log.info(`Überweisung übermittelt: ${order.amountCents / 100} EUR an ${order.toName}`);
        return { status: "submitted", bankReference: result.value.taskId ?? order.endToEndId, needsBankApproval: false };
      }
      log.info(`Überweisung nach App-Freigabe übermittelt: ${order.amountCents / 100} EUR an ${order.toName}`);
      return { status: "submitted", bankReference: order.endToEndId, needsBankApproval: false };
    } catch (e) {
      const error = explain(e);
      log.error(`Überweisung fehlgeschlagen: ${error}`);
      return { status: "failed", error };
    }
  }
}

/** Wählt bei jeder Zahlung live den Modus aus den Einstellungen. */
export class SwitchingProvider implements PaymentProvider {
  constructor(
    private readonly config: Config,
    private readonly dryrun: DryRunProvider,
    readonly fints: FinTSProvider,
  ) {}
  get name(): string {
    return this.config.payment_mode;
  }
  transfer(order: TransferOrder, hooks?: TransferHooks): Promise<TransferResult> {
    return (this.config.payment_mode === "fints" ? this.fints : this.dryrun).transfer(order, hooks);
  }
}
