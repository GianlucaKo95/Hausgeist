import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createRequire } from "node:module";
import type * as Fints from "fints-lib";
import type { BankKey, Config } from "../core/config.js";
import { bankInfo } from "../core/banks.js";
import { logger } from "../core/log.js";

const baseLog = logger("payment");
/** Letzte FinTS-Schritte (ohne Geheimnisse) – für die Diagnose fehlgeschlagener Abrufe. */
const trail: string[] = [];
const keep = (lvl: string, m: unknown) => { trail.push(`${new Date().toISOString().slice(11, 19)} ${lvl} ${String(m).slice(0, 300)}`); if (trail.length > 25) trail.shift(); };
const log = {
  info: (m: string) => { keep("i", m); baseLog.info(m); },
  warn: (m: string) => { keep("w", m); baseLog.warn(m); },
  error: (m: string) => { keep("e", m); baseLog.error(m); },
};
export function fintsTrail(): string[] { return trail.splice(0); }
const require = createRequire(import.meta.url);
const fints = require("fints-lib") as typeof Fints;
// Die Bibliothek kennt HITANS v7 mit 30 Feldern je Verfahren – laut FinTS-Spezifikation sind es 26
// (v6 + fünf Decoupled-Felder). Mit der falschen Länge geraten ab dem zweiten Verfahren alle Werte durcheinander
// (apoBank: Verfahren „/2048“, „Aufforderung/0“). Hier richtigstellen.
{
  const map = (fints as unknown as { tanMethodArgumentMap: Map<number, string[]> }).tanMethodArgumentMap;
  const v6 = map.get(6);
  if (v6) map.set(7, [...v6, "decoupledMaxStatusRequests", "decoupledWaitBeforeFirstStatusRequest", "decoupledWaitBetweenStatusRequests", "decoupledManualConfirmationAllowed", "decoupledAutoConfirmationAllowed"]);
}
const pain = require(require.resolve("fints-lib/dist/pain.js")) as {
  selectPain001Descriptor(formats: string[]): unknown;
  buildCreditTransferSubmission(req: unknown, account: unknown, descriptor: unknown): unknown;
};
// Bild-/Flicker-Daten einer TAN-Abfrage (HHD_UC) tolerant lesen: Die apoBank schickt dort Daten, die nicht
// dem Matrix-Format entsprechen – die Bibliothek las dann über das Pufferende hinaus
// („Attempt to access memory outside buffer bounds“) und brach den ganzen Abruf ab, statt die Freigabe anzufordern.
{
  const parse = require(require.resolve("fints-lib/dist/parse.js")) as { Parse: { challengeHhdUc(s: unknown): [string, Buffer] } };
  const orig = parse.Parse.challengeHhdUc.bind(parse.Parse);
  parse.Parse.challengeHhdUc = (s: unknown) => {
    try { return orig(s); } catch { return ["", Buffer.alloc(0)]; }
  };
}
// MT940-Leser aus dem Umfeld von fints-lib (gleiche Version wie dort)
const mt940 = require(require.resolve("mt940-js", { paths: [require.resolve("fints-lib")] })) as { read(b: Buffer): Promise<Fints.Statement[]> };

export interface TransferOrder {
  bank: BankKey;
  fromIban: string;
  debtorName: string;
  toIban: string;
  toName: string;
  amountCents: number;
  reference: string;
  endToEndId: string;
  /** Namensabgleich ergab keinen/ähnlichen Treffer und die Person hat trotzdem bestätigt */
  acceptNameMismatch?: boolean;
}

export interface TransferHooks {
  /** Die Bank wartet auf die Freigabe in ihrer App (pushTAN, BestSign, DKB-App). */
  onBankApproval?: (text: string) => Promise<void>;
}

export type TransferResult =
  | { status: "submitted"; bankReference?: string; needsBankApproval: boolean }
  | { status: "dryrun" }
  | { status: "failed"; error: string };

/** Eine Buchung, vereinheitlicht (Betrag in Cent, Ausgaben negativ). */
export interface BankTx {
  id: string;
  date: string;
  amount_cents: number;
  name: string;
  iban: string;
  purpose: string;
  /** Lastschrift (vom Empfänger eingezogen) */
  debit_order: boolean;
}

export interface AccountData {
  balance: { booked_cents: number; available_cents: number | null; currency: string } | null;
  transactions: BankTx[];
}

/** Die Bank will für den Abruf eine Freigabe in ihrer App – im Hintergrund nicht abwarten. */
export class NeedsApprovalError extends Error {
  constructor(bank: string) { super(`${bank}: Für den Umsatzabruf ist eine Freigabe in der Banking-App nötig.`); }
}

/** Buchungen aus MT940 vereinheitlichen; stabile ID aus Datum, Betrag, Gegenpartei und Verwendungszweck. */
export function normalizeStatements(iban: string, statements: Fints.Statement[]): BankTx[] {
  const out: BankTx[] = [];
  const seen = new Map<string, number>();
  for (const st of statements) {
    for (const t of st.transactions) {
      const d = t.descriptionStructured;
      const ref = d?.reference as { raw?: string; text?: string } | undefined;
      const purpose = (ref?.raw ?? d?.text ?? t.description ?? "").replace(/\s+/g, " ").trim();
      const name = (d?.name ?? "").replace(/\s+/g, " ").trim();
      // isCredit (C/RC) zählt – „isExpense“ von mt940-js ist fast immer true, auch bei Gutschriften
      const cents = Math.round(t.amount * 100) * (t.isCredit ? 1 : -1);
      const date = String(t.entryDate || t.valueDate).slice(0, 10);
      const base = `${iban}|${date}|${cents}|${name}|${purpose.slice(0, 80)}`;
      const n = (seen.get(base) ?? 0) + 1; // gleiche Buchung zweimal am Tag → eigene IDs
      seen.set(base, n);
      out.push({
        id: hashId(`${base}|${n}`), date, amount_cents: cents, name, iban: (d?.iban ?? "").replace(/\s+/g, ""),
        purpose: purpose.slice(0, 300),
        debit_order: /lastschrift|einzug|direct debit/i.test(`${d?.text ?? ""} ${t.description ?? ""}`) || ["105", "106", "107", "005", "006"].includes(String(t.code ?? "").replace(/\D/g, "").slice(-3)),
      });
    }
  }
  return out;
}

function hashId(s: string): string {
  let h1 = 0x811c9dc5, h2 = 0x01000193;
  for (let i = 0; i < s.length; i++) { h1 = Math.imul(h1 ^ s.charCodeAt(i), 16777619); h2 = Math.imul(h2 ^ s.charCodeAt(i), 2246822519); }
  return (h1 >>> 0).toString(16).padStart(8, "0") + (h2 >>> 0).toString(16).padStart(8, "0");
}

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
 * HKTAN (Prozess 4) für einen Auftrag, mit der Bezeichnung des TAN-Mediums (z. B. „iPhone Luca“).
 * Die Bibliothek setzte dort den Namen des TAN-Verfahrens („pushTAN 2.0“) ein bzw. ohne Medium „HKIDN“
 * als Bezug – die Sparkasse antwortet darauf mit 9050/9110 („Signatur fehlerhaft“, „unerwarteter Aufbau“).
 */
export function tanWithMedium(version: number, segmentReference: string, segNo: number, medium?: string, account?: { iban: string; bic?: string }): unknown {
  const seg = new fints.HKTAN({ segNo, version, process: "4", segmentReference }) as unknown as { serialize: () => unknown[] };
  // Wie python-fints: Auftraggeberkonto (IBAN:BIC) mitgeben, wenn der Auftrag ein Konto hat
  const acc = account?.iban ? [account.iban, account.bic ?? ""] : "";
  seg.serialize = () => {
    if (version < 6) return ["4", segmentReference];
    if (medium) return ["4", segmentReference, acc, "", "", "", "", "", "", "", medium];
    return acc ? ["4", segmentReference, acc] : ["4", segmentReference];
  };
  return seg;
}

/**
 * Text auf den SEPA-Zeichensatz bringen (Umlaute umschreiben, Sonderzeichen entfernen). Die Bibliothek
 * erklärt das XML als UTF-8, verschickt die Nachricht aber als ISO-8859-1 – „ö“ macht das XML ungültig.
 */
export function sepaText(t: string, max: number): string {
  const map: Record<string, string> = { ä: "ae", ö: "oe", ü: "ue", Ä: "Ae", Ö: "Oe", Ü: "Ue", ß: "ss", "€": "EUR", "&": "+" };
  return t.replace(/[äöüÄÖÜß€&]/g, (c) => map[c]).normalize("NFD").replace(/[\u0300-\u036f]/g, "")
    .replace(/[^A-Za-z0-9/\-?:().,'+ ]/g, " ").replace(/\s+/g, " ").trim().slice(0, max);
}

/**
 * FinTS-Sonderzeichen maskieren. Die SEPA-Formatkennung „urn:iso:std:…:pain.001.001.03“ ging unmaskiert raus –
 * jeder Doppelpunkt trennte für die Bank ein neues Feld: „unerwarteter Aufbau“ (9110).
 */
export function finTsEscape(t: string): string {
  return t.replace(/\?(?=[?:+'@])/g, "\u0000").replace(/[?:+'@]/g, "?$&").replace(/\u0000\?/g, "?");
}

const xmlEsc = (t: string) => t.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;");

/**
 * SEPA-Überweisung im aktuellen Format pain.001.001.09 (DK-Anlage 3 ab Version 3.9, mit Namensabgleich).
 * Die Bibliothek kann nur pain.001.001.03; mit Namensabgleich antwortet die Sparkasse darauf mit 9000.
 */
export function buildPain001v09(req: { debtorName: string; creditor: { name: string; iban: string; bic?: string }; amount: number; endToEndId?: string; remittanceInformation?: string },
  account: { iban: string; bic?: string }, now = new Date()): string {
  const id = `HG${now.toISOString().replace(/\D/g, "").slice(0, 17)}`;
  const amount = req.amount.toFixed(2);
  const created = now.toISOString().slice(0, 19);
  const agent = (bic?: string) => bic ? `<FinInstnId><BICFI>${xmlEsc(bic)}</BICFI></FinInstnId>` : `<FinInstnId><Othr><Id>NOTPROVIDED</Id></Othr></FinInstnId>`;
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<Document xmlns="urn:iso:std:iso:20022:tech:xsd:pain.001.001.09" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xsi:schemaLocation="urn:iso:std:iso:20022:tech:xsd:pain.001.001.09 pain.001.001.09.xsd">',
    "<CstmrCdtTrfInitn>",
    `<GrpHdr><MsgId>${id}</MsgId><CreDtTm>${created}</CreDtTm><NbOfTxs>1</NbOfTxs><CtrlSum>${amount}</CtrlSum><InitgPty><Nm>${xmlEsc(req.debtorName)}</Nm></InitgPty></GrpHdr>`,
    `<PmtInf><PmtInfId>${id}</PmtInfId><PmtMtd>TRF</PmtMtd><BtchBookg>false</BtchBookg><NbOfTxs>1</NbOfTxs><CtrlSum>${amount}</CtrlSum>`,
    "<PmtTpInf><SvcLvl><Cd>SEPA</Cd></SvcLvl></PmtTpInf>",
    // Einzelüberweisung ohne Termin: laut DK-Anlage 3 „nicht belegt“ = 1999-01-01 (sonst 9150 „Ausführungsdatum darf nicht belegt werden“)
    `<ReqdExctnDt><Dt>1999-01-01</Dt></ReqdExctnDt>`,
    `<Dbtr><Nm>${xmlEsc(req.debtorName)}</Nm></Dbtr><DbtrAcct><Id><IBAN>${xmlEsc(account.iban)}</IBAN></Id></DbtrAcct><DbtrAgt>${agent(account.bic)}</DbtrAgt><ChrgBr>SLEV</ChrgBr>`,
    `<CdtTrfTxInf><PmtId><EndToEndId>${xmlEsc(req.endToEndId || "NOTPROVIDED")}</EndToEndId></PmtId><Amt><InstdAmt Ccy="EUR">${amount}</InstdAmt></Amt>`,
    req.creditor.bic ? `<CdtrAgt>${agent(req.creditor.bic)}</CdtrAgt>` : "",
    `<Cdtr><Nm>${xmlEsc(req.creditor.name)}</Nm></Cdtr><CdtrAcct><Id><IBAN>${xmlEsc(req.creditor.iban)}</IBAN></Id></CdtrAcct>`,
    req.remittanceInformation ? `<RmtInf><Ustrd>${xmlEsc(req.remittanceInformation)}</Ustrd></RmtInf>` : "",
    "</CdtTrfTxInf></PmtInf></CstmrCdtTrfInitn></Document>",
  ].join("");
}

/** Alle Rückmeldecodes aus HIRMG und sämtlichen HIRMS-Segmenten. */
export function allCodes(segments: string[][][]): string[] {
  return segments.filter((sg) => sg[0]?.[0] === "HIRMG" || sg[0]?.[0] === "HIRMS").flatMap((sg) => sg.slice(1).map((d) => d[0])).filter(Boolean);
}

/** Selbst gebautes Segment (für HKVPP/HKVPA, die die Bibliothek nicht kennt). */
class RawSegment {
  constructor(readonly type: string, readonly segNo: number, readonly version: number, private readonly body: string) {}
  toString(): string { return `${this.type}:${this.segNo}:${this.version}${this.body ? `+${this.body}` : ""}'`; }
  get debugString(): string { return `${this.type}:${this.segNo}:${this.version}`; }
}
const bin = (v: string) => `@${v.length}@${v}`;

/** Namensabgleich-Parameter aus der Bankantwort (HIVPPS): Berichtsformat und betroffene Auftragsarten. */
export function vopParams(segments: string[][][]): { format: string; orders: string[]; version: number } | null {
  const all = segments.filter((sg) => sg[0]?.[0] === "HIVPPS");
  if (!all.length) return null;
  // höchste angebotene Version nehmen (HKVPP-Version = HIVPPS-Version)
  const hivpps = all.sort((a, b) => Number(b[0]?.[2] ?? 1) - Number(a[0]?.[2] ?? 1))[0];
  const deg = hivpps.slice(1).find((d) => d.some((f) => /pain\.002|\.xsd/i.test(f))) ?? hivpps[hivpps.length - 1];
  const format = deg.find((f) => /pain\.002|\.xsd/i.test(f)) ?? "sepade.pain.002.001.10.xsd";
  const orders = deg.filter((f) => /^HK[A-Z]{3}$/.test(f));
  return { format, orders, version: Number(hivpps[0]?.[2]) || 1 };
}

export interface VopResult { vopId?: string; pollingId?: string; result?: string; closeName?: string; notice?: string; waitSec?: number }

/** Ergebnis des Namensabgleichs (HIVPP): Einzelergebnis oder aus dem pain.002-Bericht. */
export function vopResult(segments: string[][][]): VopResult | null {
  const h = segments.find((sg) => sg[0]?.[0] === "HIVPP");
  if (!h) return null;
  const f = (i: number, j = 0) => (h[i]?.[j] ?? "") || undefined;
  const evpe = h[6] ?? [];
  let result = evpe[4] || undefined;
  let closeName = evpe[2] || undefined;
  const report = f(5);
  if (!result && report) {
    result = report.match(/\b(RCVC|RVMC|RVNM|RVNA|PDNG)\b/)?.[1];
    closeName ??= report.match(/<Nm>([^<]{1,140})<\/Nm>/)?.[1];
  }
  return { vopId: f(1), pollingId: f(3), result, closeName, notice: f(7), waitSec: Number(f(8)) || undefined };
}

export class NameMismatchError extends Error {
  constructor(readonly result: string, readonly closeName?: string, notice?: string) {
    super(`Namensabgleich: ${result === "RVMC" ? `der Name passt nur ungefähr – bei der Bank heißt der Empfänger „${closeName ?? "?"}“`
      : result === "RVNM" ? "der Name passt nicht zur IBAN"
      : "der Abgleich war bei der Empfängerbank nicht möglich"}.${notice ? ` Hinweis der Bank: ${notice.slice(0, 300)}` : ""} Nichts überwiesen. Wenn es trotzdem raus soll: Zahlung mit bestätigtem Namensabgleich erneut vorlegen.`);
  }
}

/** Name des aktiven TAN-Mediums aus einer HITAB-Antwort (rohe Segmente). */
export function mediumFromHitab(segments: string[][][]): string | undefined {
  const hitab = segments.find((sg) => sg[0]?.[0] === "HITAB");
  if (!hitab) return undefined;
  const pick = (deg: string[]) => deg.slice(2).find((f) => f && f.length >= 3 && !/^\d+$/.test(f) && !/^\d{8}$/.test(f));
  const degs = hitab.slice(2);
  const active = degs.find((d) => d[1] === "1" && pick(d));
  const any = active ?? degs.find((d) => pick(d));
  return any ? pick(any) : undefined;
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

// Namensabgleich-Parameter (HIVPPS) aus der Synchronisierung je Dialog merken
(function captureVopParams() {
  const proto = (fints as unknown as { Dialog: { prototype: { send(r: unknown): Promise<unknown> } } }).Dialog.prototype;
  const orig = proto.send;
  proto.send = async function (this: { hgVop?: unknown }, req: unknown) {
    const r = await orig.call(this, req) as { segmentStrings?: string[][][] };
    if (this.hgVop === undefined && r?.segmentStrings) {
      const v = vopParams(r.segmentStrings);
      if (v) this.hgVop = v;
    }
    return r;
  };
})();

(function patchDecoupledStatus() {
  type Resp = { dialogId: string; success: boolean; errors: string[]; returnValues(): Map<string, unknown> };
  type Mgr = { dialog: DialogInternals & { connection: { send(r: unknown): Promise<Resp> }; tanMethods: unknown[] };
    status: { transactionReference: string }; _counted?: boolean; _mode?: "S" | "2" };
  const proto = (fints as unknown as { DecoupledTanManager: { prototype: Record<string, unknown> } }).DecoupledTanManager.prototype;
  const pending = (r: Resp): Resp => ({ ...r, success: true, errors: [], returnValues: () => new Map([["3956", { code: "3956", message: "Freigabe ausstehend", parameters: [] }]]) });
  proto.checkStatus = async function (this: Mgr): Promise<Resp> {
    const d = this.dialog;
    // Die auslösende Nachricht wurde gesendet, aber wegen der TAN-Anforderung nicht mitgezählt
    if (!this._counted) { d.msgNo++; this._counted = true; }
    const mode = this._mode ?? "S";
    const version = d.hktanVersion >= 7 ? 7 : 6;
    const request = new fints.Request({
      blz: d.blz, name: d.name, pin: d.pin, systemId: d.systemId, dialogId: d.dialogId, msgNo: d.msgNo,
      segments: [mode === "S" ? statusSegment(version, this.status.transactionReference) : new fints.HKTAN({ segNo: 3, version, process: "2", aref: this.status.transactionReference })],
      tanMethods: d.tanMethods,
    } as unknown as ConstructorParameters<typeof fints.Request>[0]);
    const response = await d.connection.send(request);
    d.msgNo++;
    if (response.dialogId) d.dialogId = response.dialogId;
    const codes = [...response.returnValues().keys()];
    log.info(`Freigabe-Status (Prozess ${mode}): ${codes.join(", ") || "–"}${response.success ? "" : ` – ${response.errors.join("; ").slice(0, 200)}`}`);
    // Bank kennt die Statusabfrage „S“ nicht (Atruvia/apoBank: 9110 „Unbekannter Aufbau“) → klassisch mit Prozess 2 nachfragen
    if (mode === "S" && !response.success && codes.some((c) => c === "9110" || c === "9050")) {
      this._mode = "2";
      return pending(response);
    }
    // Prozess 2 ohne TAN: solange noch nicht in der App freigegeben, antworten manche Banken mit einem Fehler – weiter warten,
    // nur ein Formatfehler bricht ab
    if (mode === "2" && !response.success && !codes.some((c) => c === "9110" || c === "9050" || c === "9800")) return pending(response);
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

/**
 * Mitschnitt der letzten FinTS-Nachrichten (gekürzt, PIN/TAN entfernt, Kennung nur als Muster),
 * damit eine abgelehnte Nachricht Zeichen für Zeichen mit der Spezifikation verglichen werden kann.
 */
const WIRE: string[] = [];
export function fintsWire(): string[] { return WIRE.splice(0); }
function maskWire(text: string, secrets: { pin?: string; name?: string }): string {
  let t = text;
  if (secrets.pin) t = t.split(secrets.pin).join("<PIN>");
  if (secrets.name) t = t.split(secrets.name).join(`<KENNUNG:${secrets.name.replace(/[A-Za-zÄÖÜäöüß]/g, "a").replace(/\d/g, "9")}>`);
  // TAN im HNSHA (PIN:TAN) sicherheitshalber ebenfalls
  return t.replace(/(HNSHA:\d+:\d+\+\d+\+\+<PIN>:)[^']*/g, "$1<TAN>");
}
{
  const HC = (fints as unknown as { HttpConnection: { prototype: { send(req: unknown): Promise<unknown> } } }).HttpConnection;
  const orig = HC.prototype.send;
  HC.prototype.send = async function (this: unknown, req: unknown) {
    const r = req as { pin?: string; name?: string; segments?: { type?: string }[] };
    let out = "";
    try {
      out = maskWire(String(req), { pin: r.pin, name: r.name });
      // verschlüsselten Rahmen weglassen, Inhalt (HNVSD) zeigen
      out = out.replace(/HNVSD:999:1\+@\d+@/, "HNVSD[").slice(0, 1400);
    } catch { out = `(${(r.segments ?? []).map((s) => s.type).join(",")})`; }
    try {
      const res = await orig.call(this, req) as { segmentStrings?: string[][][] };
      const codes = (res.segmentStrings ?? []).filter((sg) => /^HIRM[GS]$/.test(sg[0]?.[0] ?? ""))
        .map((sg) => `${sg[0].join(":")} ${sg.slice(1).map((x) => x.slice(0, 2).join(" ")).join(" | ")}`).join(" // ");
      WIRE.push(`→ ${out}\n← ${codes.slice(0, 700)}`);
      if (WIRE.length > 8) WIRE.shift();
      return res;
    } catch (e) {
      WIRE.push(`→ ${out}\n← Fehler: ${(e instanceof Error ? e.message : String(e)).slice(0, 400)}`);
      if (WIRE.length > 8) WIRE.shift();
      throw e;
    }
  };
}

/** Banken, die im HKTAN die Bezeichnung des TAN-Mediums verlangen (sonst 9010 „Nachricht ungültig“). */
const NEEDS_MEDIUM = new Set<string>();

/** Ergebnis der letzten erfolgreichen Synchronisierung je Bank und Zugang (Kundensystem-ID + Bankparameter). */
const SYNC_CACHE = new Map<string, Record<string, unknown>>();
/** Banken, die wiederholte Synchronisierungen ablehnen – dort die gemerkte verwenden. */
const REUSE_SYNC = new Set<string>();
const SYNC_FIELDS = ["systemId", "supportsBalance", "hisalsVersion", "supportsTransactions", "hikazsVersion", "supportsStandingOrders",
  "hicdbVersion", "hkdseVersion", "supportsDirectDebit", "hkccsVersion", "supportsCreditTransfer", "hiwpdsVersion", "hktanVersion",
  "tanMethods", "painFormats", "hikazsMinSignatures", "hisalsMinSignatures", "hgVop"];

/** App-Freigabe vor allen anderen Verfahren, damit niemand eine TAN abtippen muss. */
/**
 * Ist die TAN-Anforderung eine App-Freigabe? Die Bibliothek erkennt das nur an 3955/3956/3076.
 * Die apoBank schickt nur 0030 – obwohl das gewählte Verfahren eine App-Freigabe ist (Push kommt an).
 * Dann am Verfahren erkennen und als App-Freigabe markieren, damit gewartet statt abgebrochen wird.
 */
function markDecoupled(e: Fints.TanRequiredError, force = false): boolean {
  if (e.isDecoupledTan()) return true;
  const methods = ((e.dialog as unknown as { tanMethods?: TanMethodLike[] } | undefined)?.tanMethods ?? []);
  const m = methods[0];
  const looksDecoupled = Boolean(m && (m.decoupledMaxStatusRequests !== undefined || /push|app|bestsign|decoupled|secure ?go|freigabe/i.test(m.name ?? "")));
  log.info(`TAN verlangt (${(e as unknown as { returnCode?: string }).returnCode ?? "?"}), Verfahren: ${methods.map((x) => `${x.securityFunction}/${x.name ?? "?"}${x.decoupledMaxStatusRequests !== undefined ? "/app" : ""}`).join(", ") || "unbekannt"} – ${looksDecoupled || force ? "warte auf App-Freigabe" : "keine App-Freigabe"}`);
  // Eine TAN zum Abtippen kann der Hausgeist nie liefern – wenn ausdrücklich gewartet werden soll, also immer
  // die App-Freigabe abwarten (schlimmstenfalls läuft die Abfrage ins Leere und meldet das).
  if (looksDecoupled || force) (e as unknown as { decoupledTanState: string }).decoupledTanState = fints.DecoupledTanState.INITIATED;
  return looksDecoupled || force;
}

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
  private lastClient?: unknown;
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
      /** Umsatzabruf: Freigabe in der Banking-App abwarten (nur auf ausdrücklichen Wunsch) */
      hgWait = false;
      hgHooks?: TransferHooks;

      override async accounts(existing?: Fints.Dialog): Promise<Fints.SEPAAccount[]> {
        if (!existing && !this.spaNeedsTan) {
          try {
            return await super.accounts();
          } catch (e) {
            const msg = e instanceof Error ? e.message : String(e);
            // 9010 „Nachricht ungültig“: Bank (apoBank) will auch zur Kontenliste ein HKTAN
            if (!/9370|9075|9076|3076|9010/.test(msg) || /99[34]\d|9340/.test(msg)) throw tagStep(e, "Kontenliste");
            log.info(`Kontenliste: Bank verlangt HKTAN (${msg.match(/\[\d{4}\]/g)?.join(" ") ?? "?"}) – neuer Versuch mit HKTAN`);
            this.spaNeedsTan = true; // nochmal, diesmal mit HKTAN zur Kontenliste
          }
        }
        if (NEEDS_MEDIUM.has(blz) && !this.knownMedium()) await this.medium().catch(() => undefined);
        if (existing) return super.accounts(existing);
        const dialog = this.createDialog();
        await dialog.sync();
        await dialog.init();
        const dd = dialog as unknown as DialogInternals;
        const segments: unknown[] = [new fints.HKSPA({ segNo: 3 })];
        if (dd.hktanVersion >= 6) segments.push(tanFor(dd.hktanVersion >= 7 ? 7 : 6, "HKSPA", 4));
        let response: { findSegment(c: unknown): { accounts: Fints.SEPAAccount[] } | undefined };
        try {
          response = await dd.send((this as unknown as { createRequest(d: unknown, s: unknown[]): unknown }).createRequest(dialog, segments)) as unknown as typeof response;
        } catch (e) {
          if (e instanceof fints.TanRequiredError) throw e;
          const msg = e instanceof Error ? e.message : String(e);
          if (/9010/.test(msg) && !NEEDS_MEDIUM.has(blz)) {
            // Vermutlich fehlt die Gerätebezeichnung im HKTAN – ab jetzt mitschicken und neu versuchen
            NEEDS_MEDIUM.add(blz);
            await dialog.end().catch(() => undefined);
            log.info(`Kontenliste mit HKTAN: 9010 – Bank verlangt wohl die TAN-Medium-Bezeichnung, neuer Versuch`);
            return this.accounts();
          }
          throw tagStep(e, `Kontenliste mit HKTAN${NEEDS_MEDIUM.has(blz) ? ` (TAN-Medium ${this.knownMedium() ? `„${this.knownMedium()}“` : "unbekannt"}; ${this.hgMediumNote})` : ""}`);
        }
        await dialog.end();
        const hispa = response.findSegment(fints.HISPA);
        if (!hispa) throw new Error("Die Bank hat keine Kontenliste geliefert.");
        return hispa.accounts;
      }

      private tanMedium?: string | null;
      /** Kurzdiagnose zum letzten Überweisungsversuch (ohne Geheimnisse) */
      hgDiag = "";

      /** TAN-Medium aus den Einstellungen des Bankzugangs (hat Vorrang) */
      hgTanMedium?: string;
      hgMediumNote = "";

      /** Schon bekannte Gerätebezeichnung (von der Bank oder aus den Einstellungen). */
      knownMedium(): string | undefined { return (this.tanMedium ?? undefined) || this.hgTanMedium || undefined; }

      /** Aktives TAN-Medium der Person bei der Bank (HKTAB, Version 5 dann 4) – einmal je Sitzung. */
      private async medium(): Promise<string | undefined> {
        // Bank fragen hat Vorrang (sie kennt die exakte Gerätebezeichnung); Einstellung nur als Ersatz
        if (this.tanMedium !== undefined) return this.tanMedium ?? this.hgTanMedium ?? undefined;
        const notes: string[] = [];
        for (const [version, withTan] of [[5, true], [4, true], [4, false]] as const) {
          const dialog = this.createDialog();
          try {
            await dialog.sync();
            await dialog.init();
            const dd = dialog as unknown as DialogInternals;
            const tab = new fints.HKTAB({ segNo: 3 }) as unknown as { version: number };
            tab.version = version;
            const segs: unknown[] = [tab];
            if (withTan && dd.hktanVersion >= 6) segs.push(tanFor(dd.hktanVersion >= 7 ? 7 : 6, "HKTAB", 4));
            const res = await dd.send((this as unknown as { createRequest(d: unknown, s: unknown[]): unknown }).createRequest(dialog, segs)) as unknown as { segmentStrings: string[][][] };
            const hitab = res.segmentStrings.find((sg) => sg[0]?.[0] === "HITAB");
            this.tanMedium = mediumFromHitab(res.segmentStrings) ?? null;
            notes.push(`HKTAB v${version}${withTan ? "" : " ohne HKTAN"}: ${this.tanMedium ? `„${this.tanMedium}“` : hitab ? `HITAB ohne Namen (${JSON.stringify(hitab.slice(1)).slice(0, 160)})` : "keine HITAB-Antwort"}`);
            if (this.tanMedium) break;
          } catch (e) {
            notes.push(`HKTAB v${version}${withTan ? "" : " ohne HKTAN"}: ${(e instanceof Error ? e.message : String(e)).slice(0, 200)}`);
            this.tanMedium = null;
          } finally {
            await dialog.end().catch(() => undefined);
          }
        }
        this.hgMediumNote = `${notes.join("; ")}${!this.tanMedium && this.hgTanMedium ? " → Einstellung" : ""}`;
        log.info(`TAN-Medium: ${this.tanMedium ?? this.hgTanMedium ?? "keins"} (${this.hgMediumNote})`);
        return this.tanMedium ?? this.hgTanMedium ?? undefined;
      }

      /** Nächste Anfrage senden, ohne dass die Bibliothek bei „TAN nötig“ abbricht – wir werten selbst aus. */
      private async rawSend(dialog: Fints.Dialog, segments: unknown[]): Promise<{ segmentStrings: string[][][]; returnValues(): Map<string, { code: string; message: string; error?: boolean }>; success: boolean; errors: string[]; dialogId: string }> {
        const d = dialog as unknown as DialogInternals & { msgNo: number; dialogId: string; tanMethods: unknown[]; connection: { send(r: unknown): Promise<never> } };
        const request = (this as unknown as { createRequest(d: unknown, s: unknown[]): Record<string, unknown> }).createRequest(dialog, segments);
        request.msgNo = d.msgNo; request.dialogId = d.dialogId; request.tanMethods = d.tanMethods;
        const response = await d.connection.send(request) as { segmentStrings: string[][][]; returnValues(): Map<string, { code: string; message: string; error?: boolean }>; success: boolean; errors: string[]; dialogId: string };
        d.dialogId = response.dialogId;
        d.msgNo++;
        // Die Bibliothek wertet nur das ERSTE HIRMS aus – bei mehreren Segmenten (Namensabgleich + Auftrag + TAN)
        // gingen so „TAN nötig“ und Fehler zu späteren Segmenten verloren. Daher alle Rückmeldungen selbst lesen.
        const failed = allCodes(response.segmentStrings).some((c) => c.startsWith("9"));
        if (failed) {
          // Rückmeldungen je Segment (HIRMS mit Bezugssegment) – zeigt, WELCHES Segment die Bank ablehnt
          const names = new Map<string, string>();
          for (const sg of segments) { const h = String(sg).split("+")[0].split(":"); names.set(h[1], h[0]); }
          const per = response.segmentStrings.filter((sg) => sg[0]?.[0] === "HIRMS" || sg[0]?.[0] === "HIRMG").map((sg) => {
            const ref = sg[0]?.[3];
            const who = sg[0]?.[0] === "HIRMG" ? "Nachricht" : `Seg ${ref}${names.get(ref ?? "") ? ` ${names.get(ref ?? "")}` : ""}`;
            return `${who}: ${sg.slice(1).map((d) => `${d[0]}${d[1] ? `(${d[1]})` : ""} ${d[2] ?? ""}${d.length > 3 ? ` [${d.slice(3).join("|")}]` : ""}`).join("; ")}`;
          });
          throw new Error(`Error(s) in dialog: ${per.join(" // ") || response.errors.join(", ")}`);
        }
        return response;
      }

      /**
       * Überweisung mit Namensabgleich (Verification of Payee, Pflicht seit Okt. 2025: sonst 9076) und
       * korrektem HKTAN (Bezug HKCCS, echtes TAN-Medium, Auftraggeberkonto). Ablauf nach DK-Spezifikation:
       * HKVPP + HKCCS + HKTAN(4) → Ergebnis (HIVPP) → bei Treffer bzw. bestätigter Abweichung Freigabe in der
       * Banking-App, Status mit HKVPA + HKTAN(S) abfragen.
       */
      private retried = false;
      private async creditTransferOnce(account: Fints.SEPAAccount, request: Fints.CreditTransferRequest): Promise<Fints.CreditTransferSubmission> {
        if (this.retried) throw new Error("Die Bank meldet wiederholt 9000 (interne Probleme) – später erneut versuchen.");
        this.retried = true;
        return this.creditTransfer(account, request);
      }

      override async creditTransfer(account: Fints.SEPAAccount, request: Fints.CreditTransferRequest): Promise<Fints.CreditTransferSubmission> {
        const medium = await this.medium();
        const dialog = this.createDialog();
        await dialog.sync();
        await dialog.init();
        const dd = dialog as unknown as DialogInternals & { painFormats: string[]; hkccsVersion?: number; tanMethods: unknown[]; hgVop?: { format: string; orders: string[]; version: number } };
        // Neues Format pain.001.001.09 bevorzugen, wenn die Bank es anbietet (Pflicht im Zusammenspiel mit dem Namensabgleich)
        const v09 = dd.painFormats.find((f) => String(f).includes("pain.001.001.09"));
        const descriptor = v09 ?? pain.selectPain001Descriptor(dd.painFormats);
        const submission = (v09
          ? { xml: buildPain001v09(request as never, account as never) }
          : pain.buildCreditTransferSubmission(request, account, descriptor)) as Fints.CreditTransferSubmission & { xml: string; taskId?: string };
        const tanVersion = dd.hktanVersion >= 7 ? 7 : dd.hktanVersion;
        const vop = dd.hgVop && (dd.hgVop.orders.length === 0 || dd.hgVop.orders.includes("HKCCS")) ? dd.hgVop : null;
        const accept = (this as unknown as { hgAcceptMismatch?: boolean }).hgAcceptMismatch === true;

        const order = (segNo: number) => [
          new fints.HKCCS({ segNo, version: dd.hkccsVersion || 1, account, painDescriptor: finTsEscape(String(descriptor)), painMessage: submission.xml } as never),
          tanWithMedium(tanVersion, "HKCCS", segNo + 1, medium, { iban: account.iban, bic: account.bic }),
        ];
        const m0 = dd.tanMethods[0] as { securityFunction?: string; name?: string } | undefined;
        this.hgDiag = `TAN-Medium ${medium ?? "–"} (${this.hgMediumNote || "?"}), Verfahren ${m0?.securityFunction ?? "?"}/${m0?.name ?? "?"}, HKTAN v${dd.hktanVersion}, HKCCS v${dd.hkccsVersion || 1}, Namensabgleich ${vop ? `v${vop.version} ${vop.format}` : "nicht angeboten"}, angeboten ${dd.painFormats.map((f) => String(f).replace(/^.*(pain\.\d{3}\.\d{3}\.\d{2}).*$/, "$1")).join("/")}, ${String(descriptor).replace(/^.*(pain\.\d{3}\.\d{3}\.\d{2}).*$/, "$1")}`;
        log.info(`Überweisung: ${this.hgDiag}`);

        const hitanRef = (r: { segmentStrings: string[][][] }) => r.segmentStrings.find((sg) => sg[0]?.[0] === "HITAN")?.[3]?.[0];
        const hitanText = (r: { segmentStrings: string[][][] }) => r.segmentStrings.find((sg) => sg[0]?.[0] === "HITAN")?.[4]?.[0];
        const rc = (r: { segmentStrings: string[][][] }) => allCodes(r.segmentStrings);
        const tanNeeded = (r: { segmentStrings: string[][][] }) => Boolean(hitanRef(r)) && rc(r).some((c) => ["0030", "3955", "3956", "3076"].includes(c));
        try {
          // 1) Namensabgleich + Auftrag + TAN-Anforderung
          let segs: unknown[] = vop ? [new RawSegment("HKVPP", 3, vop.version, finTsEscape(vop.format)), ...order(4)] : order(3);
          this.hgDiag += ` | ${segs.map((x) => String(x).split("+").slice(0, 2).join("+").slice(0, 120)).join(" ")}`;
          // (Kein automatischer Neuversuch bei 9000 – war bei der Sparkasse reproduzierbar, nicht vorübergehend.)
          let res = await this.rawSend(dialog, segs);
          this.hgDiag += ` | Antwort ${rc(res).join(",")}${hitanRef(res) ? " +Challenge" : ""}`;
          let v = vop ? vopResult(res.segmentStrings) : null;
          // Ergebnis noch offen: mit Polling-ID nachfragen
          for (let i = 0; vop && v && (v.result === "PDNG" || (!v.result && v.pollingId)) && i < 10; i++) {
            await new Promise((r) => setTimeout(r, Math.min(10, v!.waitSec ?? 2) * 1000));
            segs = [new RawSegment("HKVPP", 3, vop.version, `${finTsEscape(vop.format)}+${bin(v.pollingId ?? "")}`), ...order(4)];
            res = await this.rawSend(dialog, segs);
            v = vopResult(res.segmentStrings) ?? v;
          }
          this.hgDiag += ` | Abgleich ${v?.result ?? "–"}`;
          let sendVpaOnStatus = false;
          const codes = rc(res);
          if (v?.result && v.result !== "RCVC") {
            if (!accept) throw new NameMismatchError(v.result, v.closeName, v.notice);
            // bestätigt: Ausführungsauftrag HKVPA + Auftrag + TAN-Anforderung (DK VoP 1.02)
            res = await this.rawSend(dialog, [new RawSegment("HKVPA", 3, vop?.version ?? 1, bin(v.vopId ?? "")), ...order(4)]);
          } else if (v?.vopId && tanNeeded(res)) {
            // Treffer mit Freigabe-Anforderung: HKVPA geht mit der ersten TAN-Nachricht (außer bei 3091)
            sendVpaOnStatus = !codes.includes("3091");
          } else if (v?.vopId && codes.includes("3945")) {
            // TAN verfallen – Auftrag mit HKVPA neu einreichen
            res = await this.rawSend(dialog, [new RawSegment("HKVPA", 3, vop?.version ?? 1, bin(v.vopId)), ...order(4)]);
          } else if (v?.vopId) {
            // Bank hält den Auftrag (z. B. 3076 ohne Challenge): nur HKVPA + HKTAN, kein zweites HKCCS
            const tan = tanWithMedium(tanVersion, "HKCCS", 4, medium, { iban: account.iban, bic: account.bic });
            res = await this.rawSend(dialog, [new RawSegment("HKVPA", 3, vop?.version ?? 1, bin(v.vopId)), tan]);
          }
          this.hgDiag += ` | danach ${rc(res).join(",")}${hitanRef(res) ? " +Challenge" : ""}`;

          // 2) Freigabe in der Banking-App abwarten (Status mit HKTAN Prozess S)
          if (tanNeeded(res)) {
            const aref = hitanRef(res);
            if (!aref) throw new Error("Die Bank verlangt eine Freigabe, nannte aber keine Auftragsreferenz.");
            await (this as unknown as { hgHooks?: TransferHooks }).hgHooks?.onBankApproval?.(hitanText(res) || "Bitte in der Banking-App freigeben.");
            const started = Date.now();
            await new Promise((r) => setTimeout(r, 5000));
            for (;;) {
              const st: unknown[] = sendVpaOnStatus && v?.vopId ? [new RawSegment("HKVPA", 3, vop?.version ?? 1, bin(v.vopId))] : [];
              const status = statusSegment(tanVersion, aref) as { segNo: number };
              status.segNo = st.length + 3;
              st.push(status);
              const r = await this.rawSend(dialog, st);
              if (!rc(r).includes("3956")) {
                const codes = rc(r);
                this.hgDiag += ` | Status ${codes.join(",")}`;
                // Nur als ausgeführt werten, wenn die Bank es ausdrücklich bestätigt (0010/0020) – sonst lieber Fehler
                // statt „bezahlt“ (Fr., 04.12.: als bezahlt markiert, aber nie gebucht)
                if (!codes.some((c) => c === "0010" || c === "0020")) {
                  const texts = r.segmentStrings.filter((sg) => sg[0]?.[0] === "HIRMS" || sg[0]?.[0] === "HIRMG").flatMap((sg) => sg.slice(1).map((d) => `${d[0]} ${d[2] ?? ""}`));
                  throw new Error(`Bank hat die Ausführung nicht bestätigt (${texts.join("; ").slice(0, 400)}) – nicht als bezahlt gewertet.`);
                }
                const ack = r.segmentStrings.find((sg) => sg[0]?.[0] === "HICCS");
                if (ack?.[1]?.[0]) submission.taskId = ack[1][0];
                break;
              }
              if (Date.now() - started > 10 * 60_000) throw new Error("Keine Freigabe in der Banking-App innerhalb von 10 Minuten – nichts überwiesen.");
              await new Promise((r2) => setTimeout(r2, 3000));
            }
          }
          await dialog.end().catch(() => undefined);
          return submission;
        } catch (e) {
          await dialog.end().catch(() => undefined);
          throw e;
        }
      }

      /**
       * Umsätze seitenweise abrufen. Die Bibliothek schickte bei „weitere Daten vorhanden“ (Aufsetzpunkt, 3040)
       * immer wieder dieselbe erste Anfrage ohne Aufsetzpunkt – eine Endlosschleife, die den Speicher füllte,
       * bis der Hausgeist abstürzte (Sparkasse liefert 90 Tage in mehreren Teilen).
       */
      override async statements(account: Fints.SEPAAccount, startDate?: Date, endDate?: Date, existing?: Fints.Dialog): Promise<Fints.Statement[]> {
        const dialog = existing ?? this.createDialog();
        if (!existing) { await dialog.sync(); await dialog.init(); }
        const dd = dialog as unknown as DialogInternals & { hikazsVersion: number };
        const responses: { findSegments(c: unknown): { bookedTransactions?: string }[] }[] = [];
        let touchdown: string | undefined;
        for (let page = 0; page < 40; page++) {
          const segments: unknown[] = [new fints.HKKAZ({ segNo: 3, version: dd.hikazsVersion, account, startDate, endDate, touchdown } as unknown as ConstructorParameters<typeof fints.HKKAZ>[0])];
          if (dd.hktanVersion >= 6) segments.push(tanFor(dd.hktanVersion >= 7 ? 7 : 6, "HKKAZ", 4));
          const request = (this as unknown as { createRequest(d: unknown, s: unknown[]): unknown }).createRequest(dialog, segments);
          type Resp = { findSegments(c: unknown): { bookedTransactions?: string }[]; getTouchdowns(r: unknown): Map<string, string> };
          let response: Resp;
          try {
            response = await dd.send(request) as unknown as Resp;
          } catch (e) {
            // Manche Banken (apoBank) wollen für Umsätze jedes Mal eine Freigabe: im selben Dialog abwarten,
            // die Antwort nach der Freigabe enthält die Umsätze.
            if (!(e instanceof fints.TanRequiredError) || !this.hgWait || !markDecoupled(e, true)) {
              // Offene Dialoge sauber schließen – sonst lehnt die Bank den nächsten Abruf ab (9010)
              if (!(e instanceof fints.TanRequiredError) && !existing) await dialog.end().catch(() => undefined);
              throw e;
            }
            await this.hgHooks?.onBankApproval?.(e.challengeText || "Bitte in der Banking-App freigeben.");
            response = await this.handleDecoupledTanChallenge(e) as unknown as Resp;
            const approvedId = (e.dialog as unknown as { systemId?: string } | undefined)?.systemId;
            if (approvedId && approvedId !== "0") systemIds.set(systemKey, approvedId);
            // Liefert die Bank die Umsätze nicht mit der Freigabe-Antwort, dieselbe Anfrage noch einmal (jetzt freigegeben)
            if (!response?.findSegments?.(fints.HIKAZ)?.length) {
              const again = (this as unknown as { createRequest(d: unknown, s: unknown[]): unknown }).createRequest(dialog, segments);
              response = await dd.send(again) as unknown as Resp;
            }
          }
          responses.push(response);
          const next = response.getTouchdowns(request).get("HKKAZ");
          if (!next || next === touchdown) break; // fertig – oder die Bank wiederholt sich
          touchdown = next;
        }
        if (!existing) await dialog.end();
        const booked = responses.flatMap((r) => r.findSegments(fints.HIKAZ)).map((s) => s.bookedTransactions ?? "").join("");
        if (!booked) return [];
        const raw = await mt940.read(Buffer.from(booked, "latin1"));
        return raw.map((st) => ({ ...st, transactions: st.transactions.map((t) => ({ ...t, descriptionStructured: fints.parse86Structured(t.description) })) }));
      }

      override createDialog(cfg?: Fints.DialogConfig) {
        const d = super.createDialog(cfg);
        const dd = d as unknown as DialogInternals;
        const origSync = dd.sync.bind(d);
        const rawSendFn = dd.send.bind(d);
        // Verlangt die Bank die Gerätebezeichnung, sie in jedes HKTAN (Prozess 4) eintragen
        const origSend = async (raw: unknown) => {
          const medium = NEEDS_MEDIUM.has(blz) ? this.knownMedium() : undefined;
          if (medium) {
            for (const sg of (raw as { segments: { type?: string; version?: number; process?: string; segmentReference?: string; serialize: () => unknown[] }[] }).segments) {
              if (sg.type !== "HKTAN" || (sg.version ?? 0) < 6 || (sg.process ?? "4") !== "4") continue;
              const ref = sg.segmentReference ?? "";
              sg.serialize = () => ["4", ref, "", "", "", "", "", "", "", "", medium];
            }
          }
          return rawSendFn(raw);
        };
        dd.send = origSend as typeof dd.send;
        dd.sync = async () => {
          let r: unknown;
          // FinTS sieht die Synchronisierung (HKSYN, neue Kundensystem-ID) nur EINMAL je Installation vor;
          // danach gilt die ID weiter und jeder Dialog beginnt direkt mit der Anmeldung. Die Bibliothek
          // synchronisiert vor jedem Dialog neu. Die Sparkasse duldet das, die apoBank lehnt kurz
          // aufeinanderfolgende Synchronisierungen mit 9010 ab. Daher: Ergebnis der letzten erfolgreichen
          // Synchronisierung merken und bei solchen Banken wiederverwenden statt neu zu synchronisieren.
          const cached = SYNC_CACHE.get(systemKey);
          if (cached && REUSE_SYNC.has(blz)) {
            Object.assign(d, structuredClone(cached));
            log.info(`Synchronisierung ${blz}: übersprungen, gemerkte Kundensystem-ID und Bankparameter`);
          } else {
            let lastErr: unknown;
            let synced = false;
            for (let attempt = 0; attempt < 2; attempt++) {
              try { r = await origSync(); lastErr = undefined; synced = true; break; }
              catch (e) {
                lastErr = e;
                const msg = e instanceof Error ? e.message : String(e);
                // 9010 zusammen mit PIN-Fehlern ist eine falsche Anmeldung, keine abgelehnte Wiederholung
                if (!/\[9010\]/.test(msg) || /99[34]\d|9340/.test(msg)) break;
                REUSE_SYNC.add(blz);
                const again = SYNC_CACHE.get(systemKey);
                if (again) {
                  Object.assign(d, structuredClone(again));
                  lastErr = undefined;
                  log.info(`Synchronisierung ${blz}: 9010 – nehme gemerkte Kundensystem-ID und Bankparameter`);
                  break;
                }
                if (attempt === 0) {
                  log.warn(`Synchronisierung ${blz}: 9010, noch nichts gemerkt – neuer Versuch in 8 s`);
                  await new Promise((res) => setTimeout(res, 8000));
                  (d as unknown as { dialogId: string; msgNo: number }).dialogId = "0";
                  (d as unknown as { msgNo: number }).msgNo = 1;
                }
              }
            }
            if (lastErr) throw tagStep(lastErr, "Synchronisierung");
            if (synced) {
              const snap: Record<string, unknown> = {};
              for (const k of SYNC_FIELDS) snap[k] = (d as unknown as Record<string, unknown>)[k];
              try { SYNC_CACHE.set(systemKey, structuredClone(snap)); } catch { /* nicht klonbar – dann eben nicht */ }
            }
          }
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
    (client as unknown as { hgTanMedium?: string }).hgTanMedium = (login as { tan_medium?: string }).tan_medium || undefined;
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

  /** Führt op aus; verlangt die Bank eine App-Freigabe, wird darauf gewartet (außer wait: false). */
  private async withApproval<T>(
    client: Fints.PinTanClient,
    op: () => Promise<T>,
    hooks?: TransferHooks,
    wait = true,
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
      if (!wait) {
        await e.dialog?.end().catch(() => undefined);
        throw new NeedsApprovalError(key ?? "Bank");
      }
      if (!markDecoupled(e, true)) {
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

  /** Erst versuchen, bei Freigabe warten (wait) und danach erneut abrufen. */
  private async twice<T>(client: Fints.PinTanClient, op: () => Promise<T>, hooks: TransferHooks | undefined, wait: boolean, what: string): Promise<T> {
    const first = await this.withApproval(client, op, hooks, wait);
    if ("value" in first) return first.value;
    const second = await this.withApproval(client, op, hooks, wait);
    if ("value" in second) return second.value;
    throw new Error(`Die Bank hat nach der Freigabe keine ${what} geliefert.`);
  }

  /**
   * Kontostand und Umsätze lesen (nur lesend). wait: false = im Hintergrund – verlangt die Bank eine
   * Freigabe, kommt NeedsApprovalError statt einer Mitteilung.
   */
  async accountData(bank: BankKey, iban: string, from: Date, opts: { wait?: boolean; hooks?: TransferHooks } = {}): Promise<AccountData> {
    try {
      return await this.accountDataOnce(bank, iban, from, opts);
    } catch (e) {
      // Bank weist einen Dialog als fehlerhaft ab (oft ein noch offener alter Dialog): kurz warten, einmal neu
      if (e instanceof NeedsApprovalError || !/9010|9800/.test(e instanceof Error ? e.message : String(e))) throw e;
      log.warn(`Umsatzabruf ${bankInfo(this.config, bank).name}: ${e instanceof Error ? e.message : e} – neuer Versuch in 5 s`);
      await new Promise((r) => setTimeout(r, 5_000));
      return this.accountDataOnce(bank, iban, from, opts);
    }
  }

  private async accountDataOnce(bank: BankKey, iban: string, from: Date, opts: { wait?: boolean; hooks?: TransferHooks }): Promise<AccountData> {
    const wait = opts.wait ?? false;
    try {
      const { client } = this.client(bank, blzFromIban(iban));
      Object.assign(client, { hgWait: wait, hgHooks: opts.hooks });
      const list = await this.twice(client, () => client.accounts(), opts.hooks, wait, "Konten");
      const clean = iban.replace(/\s+/g, "").toUpperCase();
      const account = list.find((a) => a.iban.replace(/\s+/g, "").toUpperCase() === clean);
      if (!account) throw new Error(`Das Konto ${clean} ist in diesem Bankzugang nicht freigeschaltet.`);
      const statements = await this.twice(client, async () => {
        try { return await client.statements(account, from, new Date()); } catch (e) { if (e instanceof fints.TanRequiredError) throw e; throw tagStep(e, "Umsätze"); }
      }, opts.hooks, wait, "Umsätze");
      // Saldo aus dem Kontoauszug (kostet keine zweite Freigabe); den eigenen Saldoabruf nur versuchen,
      // wenn keine Freigabe nötig ist – er liefert zusätzlich den verfügbaren Betrag.
      const last = [...statements].reverse().find((s) => s.closingBalance);
      let balance: AccountData["balance"] = last?.closingBalance
        ? { booked_cents: Math.round(last.closingBalance.value * 100) * (last.closingBalance.isCredit ? 1 : -1), available_cents: null, currency: last.closingBalance.currency || "EUR" }
        : null;
      try {
        const b = await this.twice(client, () => client.balance(account), undefined, false, "Kontostand");
        balance = {
          booked_cents: Math.round(b.bookedBalance * 100),
          available_cents: Number.isFinite(b.availableBalance) ? Math.round(b.availableBalance * 100) : null,
          currency: b.currency || "EUR",
        };
      } catch (e) {
        log.info(`Saldoabruf ${bankInfo(this.config, bank).name}: ${e instanceof NeedsApprovalError ? "nur mit Freigabe – Saldo aus dem Kontoauszug" : e instanceof Error ? e.message : e}`);
      }
      return { balance, transactions: normalizeStatements(clean, statements) };
    } catch (e) {
      if (e instanceof NeedsApprovalError) throw new NeedsApprovalError(bankInfo(this.config, bank).name);
      throw new Error(explain(e));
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
      this.lastClient = client;
      (client as unknown as { hgHooks?: TransferHooks; hgAcceptMismatch?: boolean }).hgHooks = hooks;
      (client as unknown as { hgAcceptMismatch?: boolean }).hgAcceptMismatch = order.acceptNameMismatch === true;
      const list = await this.accounts(client, hooks);
      const account = list.find((a) => a.iban.replace(/\s+/g, "") === order.fromIban.replace(/\s+/g, ""));
      if (!account) return { status: "failed", error: `Das Konto ${order.fromIban} ist in diesem Bankzugang nicht freigeschaltet.` };

      const request: Fints.CreditTransferRequest = {
        debtorName: sepaText(order.debtorName, 70),
        creditor: { name: sepaText(order.toName, 70), iban: order.toIban.replace(/\s+/g, "") },
        amount: order.amountCents / 100,
        currency: "EUR",
        endToEndId: sepaText(order.endToEndId, 35).replace(/\s/g, "") || "NOTPROVIDED",
        remittanceInformation: sepaText(order.reference, 140),
      };
      const result = await this.withApproval(client, () => client.creditTransfer(account, request), hooks);
      if ("value" in result) {
        const diag = (client as unknown as { hgDiag?: string }).hgDiag;
        log.info(`Überweisung übermittelt: ${order.amountCents / 100} EUR an ${order.toName} [${diag ?? ""}]`);
        return { status: "submitted", bankReference: result.value.taskId ?? order.endToEndId, needsBankApproval: false, diag } as never;
      }
      log.info(`Überweisung nach App-Freigabe übermittelt: ${order.amountCents / 100} EUR an ${order.toName}`);
      return { status: "submitted", bankReference: order.endToEndId, needsBankApproval: false };
    } catch (e) {
      const diag = (this.lastClient as { hgDiag?: string } | undefined)?.hgDiag;
      const error = `${explain(e)}${diag ? ` [${diag}]` : ""}`;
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
