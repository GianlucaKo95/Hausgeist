// Reine Prüflogik ohne Seiteneffekte – bewusst getrennt, damit sie testbar ist
// und kein Sprachmodell an Freigabe- oder Zahlungsentscheidungen beteiligt ist.

export type Role = "admin" | "adult" | "child";

export interface AppUser {
  id: string;
  name: string;
  role: Role;
  approval_limit_cents: number;
  ha_user_id: string | null;
  notify_service: string | null;
}

export function normalizeIban(raw: string): string {
  return raw.replace(/\s+/g, "").toUpperCase();
}

/** Prüfsumme nach ISO 13616 (mod 97). */
export function isValidIban(raw: string): boolean {
  const iban = normalizeIban(raw);
  if (!/^[A-Z]{2}\d{2}[A-Z0-9]{11,30}$/.test(iban)) return false;
  const rearranged = iban.slice(4) + iban.slice(0, 4);
  let remainder = 0;
  for (const ch of rearranged) {
    const value = ch >= "A" && ch <= "Z" ? (ch.charCodeAt(0) - 55).toString() : ch;
    for (const digit of value) remainder = (remainder * 10 + Number(digit)) % 97;
  }
  return remainder === 1;
}

export function formatIban(raw: string): string {
  return normalizeIban(raw).replace(/(.{4})/g, "$1 ").trim();
}

export function formatEuro(cents: number): string {
  return new Intl.NumberFormat("de-DE", { style: "currency", currency: "EUR" }).format(cents / 100);
}

export type PayeeStatus = "known" | "new" | "iban_changed";

export function payeeStatus(
  iban: string,
  knownIbansForPayee: string[],
  payeeExists: boolean,
): PayeeStatus {
  const n = normalizeIban(iban);
  if (!payeeExists) return "new";
  return knownIbansForPayee.map(normalizeIban).includes(n) ? "known" : "iban_changed";
}

export interface ApprovalRequest {
  amount_cents: number;
  payee_status: PayeeStatus;
  /** Inhaber des Zahlerkontos: gesetzt = persönliches Konto, nur diese Person entscheidet */
  account_holder_id?: string | null;
}

/** Persönliche Konten (mit Inhaber) sieht nur ihr Inhaber; gemeinsame Konten alle Erwachsenen. */
export function canSeeAccount(user: AppUser, holderId: string | null | undefined): boolean {
  if (user.role === "child") return false;
  return !holderId || holderId === user.id;
}

export type ApprovalDecision = { allowed: true } | { allowed: false; reason: string };

/**
 * Darf dieser Nutzer diese Zahlung freigeben?
 * - Kinder nie.
 * - Neue oder geänderte Empfänger-IBAN nur Admin.
 * - Erwachsene bis zu ihrem Limit (Standard 500 €), darüber nur Admin.
 */
export function canApprove(user: AppUser, req: ApprovalRequest): ApprovalDecision {
  if (user.role === "child") return { allowed: false, reason: "Kinder können keine Zahlungen freigeben." };
  // Persönliches Konto: entscheidet ausschließlich der Inhaber (auch nicht der Admin)
  if (req.account_holder_id) {
    return req.account_holder_id === user.id
      ? { allowed: true }
      : { allowed: false, reason: "Zahlung von einem persönlichen Konto – nur die Inhaberin bzw. der Inhaber kann freigeben." };
  }
  if (req.payee_status !== "known" && user.role !== "admin")
    return { allowed: false, reason: "Neue oder geänderte IBAN – nur der Admin kann freigeben." };
  if (user.role === "adult" && req.amount_cents > user.approval_limit_cents)
    return {
      allowed: false,
      reason: `Betrag über deinem Limit von ${formatEuro(user.approval_limit_cents)} – nur der Admin kann freigeben.`,
    };
  return { allowed: true };
}

/** Wer bekommt die Freigabe-Nachricht? Alle, die freigeben dürften. */
export function approversFor(users: AppUser[], req: ApprovalRequest): AppUser[] {
  return users.filter((u) => u.notify_service && canApprove(u, req).allowed);
}

/** Schlüssel zur Dublettenerkennung: gleicher Aussteller + Rechnungsnummer, sonst Betrag + IBAN + Datum. */
export function duplicateKey(inv: {
  issuer: string;
  invoice_number: string | null;
  iban: string;
  amount_cents: number;
  invoice_date: string | null;
}): string {
  const issuer = inv.issuer.trim().toLowerCase().replace(/\s+/g, " ");
  if (inv.invoice_number) return `nr:${issuer}:${inv.invoice_number.trim().toLowerCase()}`;
  return `amt:${normalizeIban(inv.iban)}:${inv.amount_cents}:${inv.invoice_date ?? "?"}`;
}

export type ActionKind = "send_mail" | "order" | "ha_service" | "calendar_event" | "booking" | "pc_command" | "fritz_reboot";

/**
 * Freigaberechte für Stufe-2-Aktionen außer Zahlungen.
 * - Kinder nie.
 * - Bestellungen: Erwachsene bis zu ihrem Limit, darüber nur Admin.
 * - Mail senden: nur der Besitzer des Postfachs oder der Admin.
 * - Alles andere: Erwachsene und Admin.
 */
export function canApproveAction(
  user: AppUser,
  action: { kind: ActionKind; amount_cents: number | null; mailbox_owner_id?: string | null },
): ApprovalDecision {
  if (user.role === "child") return { allowed: false, reason: "Kinder können keine Aktionen freigeben." };
  if ((action.kind === "pc_command" || action.kind === "fritz_reboot") && user.role !== "admin")
    return { allowed: false, reason: "Befehle am PC und an der FRITZ!Box kann nur der Admin freigeben." };
  if ((action.kind === "order" || action.kind === "booking") && user.role === "adult" && (action.amount_cents ?? 0) > user.approval_limit_cents)
    return { allowed: false, reason: `Bestellung über deinem Limit von ${formatEuro(user.approval_limit_cents)} – nur der Admin kann freigeben.` };
  if (action.kind === "send_mail" && user.role !== "admin" && action.mailbox_owner_id && action.mailbox_owner_id !== user.id)
    return { allowed: false, reason: "Nur der Besitzer des Postfachs oder der Admin kann diese Mail freigeben." };
  return { allowed: true };
}

/** Home-Assistant-Domains, deren Dienste immer eine Freigabe brauchen. */
export const SENSITIVE_HA_DOMAINS = ["lock", "alarm_control_panel", "cover", "siren", "valve"];

export function isSensitiveHaService(domain: string): boolean {
  return SENSITIVE_HA_DOMAINS.includes(domain);
}

/** Einzelne Geräte, die trotz harmloser Domain sicherheitsrelevant sind – z. B. Autofenster (beim MG ein switch). */
const SENSITIVE_ENTITY = /window_(driver|passenger|rear)|sunroof|schiebedach|fenster_(fahrer|beifahrer|hinten)/i;

export function isSensitiveTarget(domain: string, entityId: string): boolean {
  return isSensitiveHaService(domain) || isSensitiveHaService(entityId.split(".")[0]) || SENSITIVE_ENTITY.test(entityId);
}

/** Autotüren, Kofferraum, Schlösser des Autos – nie ohne Freigabe (zusätzlich zu Fenstern/Schiebedach). */
const CAR_ACCESS = /door|tuer|tür|boot|trunk|kofferraum|tailgate|heckklappe|lock|schloss|garage/i;

export type ActionOrigin = "chat" | "wakeup" | "routine";

/**
 * Autopilot: Darf eine Aktion ohne Freigabe laufen? Nur wenn die Person sie selbst im Chat oder per Wecker
 * beauftragt hat (nicht aus Hintergrund-Routinen, die fremde Mails/Webseiten lesen), sie sie ohnehin freigeben dürfte
 * und es keine der ausgenommenen Arten ist (Überweisungen laufen gar nicht über Aktionen).
 */
export function autopilotAllows(
  cfg: { enabled: boolean; purchase_limit_eur: number },
  user: AppUser | null,
  act: { kind: ActionKind; amount_cents: number | null; mailbox_owner_id?: string | null; domain?: string; entity_id?: string },
  origin: ActionOrigin | undefined,
): { allowed: boolean; reason?: string } {
  if (!cfg.enabled) return { allowed: false, reason: "Autopilot aus" };
  if (origin !== "chat" && origin !== "wakeup") return { allowed: false, reason: "aus einer Hintergrund-Routine" };
  if (!user || user.role === "child") return { allowed: false, reason: "Person ohne Freigaberecht" };
  if (act.kind === "pc_command") return { allowed: false, reason: "PC-Befehle immer mit Freigabe" };
  if (act.kind === "ha_service") {
    const domain = act.domain ?? act.entity_id?.split(".")[0] ?? "";
    if (["lock", "alarm_control_panel"].includes(domain)) return { allowed: false, reason: "Schlösser/Alarmanlage immer mit Freigabe" };
    if (act.entity_id && (SENSITIVE_ENTITY.test(act.entity_id) || CAR_ACCESS.test(act.entity_id))) return { allowed: false, reason: "Autofenster/-türen immer mit Freigabe" };
  }
  if ((act.kind === "order" || act.kind === "booking") && (act.amount_cents ?? 0) > cfg.purchase_limit_eur * 100)
    return { allowed: false, reason: `über ${cfg.purchase_limit_eur} €` };
  const can = canApproveAction(user, act);
  return can.allowed ? { allowed: true } : { allowed: false, reason: can.reason };
}

/** Schlüssel im data-JSON geplanter Schaltungen für eine Bedingung („nur wenn …“). */
export const ONLY_IF_KEY = "_only_if";

/** Entity-Whitelist mit einfachen Platzhaltern, z. B. "climate.*" oder "sensor.pv_*". */
export function entityAllowed(entityId: string, patterns: string[]): boolean {
  return patterns.some((p) => {
    const re = new RegExp("^" + p.split("*").map((s) => s.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*") + "$");
    return re.test(entityId);
  });
}

/** Spätester Kündigungstermin: Vertragsende minus Kündigungsfrist. */
export function noticeDeadline(endDate: string | null, noticeDays: number | null): string | null {
  if (!endDate || noticeDays == null) return null;
  const d = new Date(`${endDate}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - noticeDays);
  return d.toISOString().slice(0, 10);
}

export interface AccountRule {
  id: string;
  label: string;
  match_names: string[];
  is_default: boolean;
}

/**
 * Zahlerkonto vorschlagen: 1. Standardkonto des Zahlungsempfängers,
 * 2. Konto, dessen Namensliste zum Rechnungsempfänger passt, 3. Standardkonto.
 */
export function suggestAccount(
  accounts: AccountRule[],
  recipientName: string | null,
  payeeDefaultAccountId: string | null,
  requesterId?: string | null,
): AccountRule | null {
  if (payeeDefaultAccountId) {
    const a = accounts.find((x) => x.id === payeeDefaultAccountId);
    if (a) return a;
  }
  if (recipientName) {
    const r = recipientName.toLowerCase();
    const hit = accounts.find((a) => a.match_names.some((n) => n && r.includes(n.toLowerCase())));
    if (hit) return hit;
  }
  // Standardkonto: zuerst das persönliche der anfragenden Person, dann das gemeinsame
  const defaults = accounts.filter((a) => a.is_default);
  return (requesterId ? defaults.find((a) => (a as { holder_id?: string | null }).holder_id === requesterId) : undefined)
    ?? defaults.find((a) => !(a as { holder_id?: string | null }).holder_id)
    ?? defaults[0] ?? null;
}
