import { sender } from "../core/agent-names.js";
import { randomUUID } from "node:crypto";
import { db, audit, listUsers } from "../core/db.js";
import { formatEuro } from "../core/checks.js";
import type { PaymentProvider } from "../adapters/payment.js";
import type { HomeAssistant } from "../adapters/homeassistant.js";
import type { DocumentAgent } from "./document.js";
import { logger } from "../core/log.js";
import { isHiddenAccount } from "../core/hidden-accounts.js";
import type { BankSync } from "../core/banking-sync.js";

const log = logger("executor");

/**
 * Ausführer für Stufe-2-Aktionen. Fester Code, kein Sprachmodell:
 * zahlt ausschließlich mit den eingefrorenen Werten der Freigabe.
 */
export class Executor {
  /** Umsatzabruf – für den Doppelzahlungs-Check vor jeder Überweisung. */
  banking?: BankSync;

  constructor(
    private readonly payments: PaymentProvider,
    private readonly ha: HomeAssistant,
    private readonly documents: DocumentAgent,
  ) {}

  async execute(approvalId: string): Promise<void> {
    const { data: a } = await db().from("approvals").select("*").eq("id", approvalId).single();
    if (!a || a.status !== "approved") {
      log.error(`Freigabe ${approvalId} nicht freigegeben – Abbruch`);
      return;
    }
    const { data: inv } = await db().from("invoices").select("id, issuer, status, review_note, created_at").eq("id", a.invoice_id).single();
    const { data: account } = a.account_id
      ? await db().from("accounts").select("iban, label, bank, holder_id").eq("id", a.account_id).single()
      : { data: null };

    const notifyDecider = async (title: string, msg: string) => {
      const users = await listUsers();
      const u = users.find((x) => x.id === a.decided_by);
      if (u?.notify_service) await this.ha.notify(u.notify_service, sender("finance", title), msg);
    };

    if (!inv || inv.status !== "approved") return;
    if (account && isHiddenAccount(a.account_id)) {
      await db().from("invoices").update({ status: "failed", review_note: `Konto ${account.label} ist für den Hausgeist ausgeblendet` }).eq("id", inv.id);
      await notifyDecider("Zahlung nicht ausgeführt", `${inv.issuer}: Das Konto ${account.label} ist ausgeblendet – ich habe nichts überwiesen. Bitte mit einem anderen Konto neu anstoßen.`);
      return;
    }
    if (!account) {
      await db().from("invoices").update({ status: "failed", review_note: "Kein Zahlerkonto" }).eq("id", inv.id);
      await notifyDecider("Zahlung nicht möglich", `${inv.issuer}: kein Zahlerkonto hinterlegt.`);
      return;
    }

    // Persönliches Konto: nur freigeben, wenn die Inhaberin bzw. der Inhaber selbst entschieden hat
    if (account.holder_id && a.decided_by !== account.holder_id) {
      log.error(`Freigabe ${approvalId}: persönliches Konto, aber nicht vom Inhaber freigegeben – Abbruch`);
      await db().from("invoices").update({ status: "failed", review_note: "Persönliches Konto – nur der Inhaber kann freigeben" }).eq("id", inv.id);
      return;
    }
    // Doppelzahlungen verhindern: Ist dieselbe Zahlung schon im Konto gebucht oder läuft ein früherer Versuch
    // (jede Wiederholung ist eine eigene Rechnung), dessen Ausgang noch unklar ist? Dann nicht überweisen.
    const note = String((inv as { review_note?: string | null }).review_note ?? "");
    if (this.banking && a.iban && !note.includes("[Doppelzahlung geprüft]")) {
      try {
        const chk = await this.banking.paymentCheck({
          iban: a.iban, amount_cents: a.amount_cents, issuer: inv.issuer, reference: a.reference ?? "", payerAccountId: a.account_id,
          since: String((inv as { created_at?: string }).created_at ?? a.decided_at ?? new Date().toISOString()), excludeApprovalId: a.id,
        });
        if (chk.booked.length) {
          const h = chk.booked[0];
          const when = new Date(`${h.tx.date}T12:00:00Z`).toLocaleDateString("de-DE");
          await db().from("invoices").update({ status: "paid", review_note: `Schon bezahlt – Buchung vom ${when} auf ${h.account}; nicht erneut überwiesen` }).eq("id", inv.id);
          await notifyDecider("Nicht überwiesen – schon bezahlt", `${inv.issuer}: ${formatEuro(a.amount_cents)} ist bereits am ${when} von ${h.account} abgegangen. Ich habe nicht noch einmal überwiesen.`);
          await audit({ agent: "executor", action: "transfer", level: 2, result: "already_paid", ref_table: "approvals", ref_id: approvalId, detail: { tx: h.tx.id, account: h.account } });
          return;
        }
        if (chk.unclear.length) {
          const t = chk.unclear[0];
          const when = new Date(t.decided_at).toLocaleString("de-DE", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });
          await db().from("invoices").update({ status: "failed", review_note: `Zurückgehalten: früherer Versuch vom ${when} (${t.account}) noch nicht im Konto sichtbar – könnte trotzdem durchgegangen sein` }).eq("id", inv.id);
          await notifyDecider("Überweisung zurückgehalten",
            `${inv.issuer}: ${formatEuro(a.amount_cents)} – es gab schon einen Versuch am ${when} von ${t.account}, der noch nicht im Konto auftaucht. Damit nicht doppelt bezahlt wird, habe ich nichts überwiesen. Ich prüfe die Umsätze weiter${chk.fresh ? "" : " (gerade kein frischer Abruf möglich)"}. Wenn sicher ist, dass nichts rausging, sag „trotzdem überweisen“.`);
          await audit({ agent: "executor", action: "transfer", level: 2, result: "held_duplicate", ref_table: "approvals", ref_id: approvalId, detail: chk });
          return;
        }
      } catch (e) {
        log.warn(`Doppelzahlungs-Check für ${inv.issuer} fehlgeschlagen: ${e instanceof Error ? e.message : e}`);
      }
    }
    await db().from("invoices").update({ status: "paying" }).eq("id", inv.id);
    const holder = account.holder_id ? (await listUsers()).find((u) => u.id === account.holder_id) : undefined;
    const result = await this.payments.transfer({
      bank: account.bank,
      debtorName: holder?.name ?? account.label,
      fromIban: account.iban,
      toIban: a.iban,
      toName: inv.issuer,
      amountCents: a.amount_cents,
      reference: a.reference ?? "",
      endToEndId: randomUUID().replace(/-/g, "").slice(0, 35),
      acceptNameMismatch: String((inv as { review_note?: string | null }).review_note ?? "").includes("[Namensabgleich bestätigt]"),
    }, {
      onBankApproval: (text) =>
        notifyDecider("Bitte in der Banking-App freigeben", `${inv.issuer}: ${formatEuro(a.amount_cents)} von ${account.label}. ${text}`.trim()),
    });

    if (result.status === "dryrun") {
      await db().from("invoices").update({ status: "approved", review_note: "Testmodus: nicht überwiesen" }).eq("id", inv.id);
      await notifyDecider("Testmodus", `${inv.issuer}: ${formatEuro(a.amount_cents)} von ${account.label} – nicht überwiesen.`);
      await audit({ agent: "executor", action: "transfer", level: 2, result: "dryrun", ref_table: "approvals", ref_id: approvalId });
      await this.fileInvoice(inv.id, ["Testmodus"]);
    } else if (result.status === "submitted") {
      await db().from("invoices").update({ status: "paid" }).eq("id", inv.id);
      await notifyDecider(
        "Überweisung übermittelt",
        `${inv.issuer}: ${formatEuro(a.amount_cents)} von ${account.label}.`,
      );
      await audit({ agent: "executor", action: "transfer", level: 2, result: "submitted", ref_table: "approvals", ref_id: approvalId, detail: result });
      await this.fileInvoice(inv.id, ["bezahlt"]);
    } else {
      await db().from("invoices").update({ status: "failed", review_note: result.error }).eq("id", inv.id);
      await notifyDecider("Zahlung fehlgeschlagen", `${inv.issuer}: ${result.error}`);
      await audit({ agent: "executor", action: "transfer", level: 2, result: "failed", ref_table: "approvals", ref_id: approvalId, detail: { error: result.error } });
    }
  }

  async fileInvoice(invoiceId: string, extraTags: string[]): Promise<void> {
    const { data: inv } = await db()
      .from("invoices")
      .select("id, source_sha256, issuer, invoice_number, invoice_date, category")
      .eq("id", invoiceId)
      .single();
    if (!inv) return;
    try {
      const taskId = await this.documents.file(inv.source_sha256, {
        filename: `${inv.issuer}-${inv.invoice_number ?? inv.id}`.replace(/[^\w-]+/g, "_"),
        title: [inv.issuer, inv.invoice_number].filter(Boolean).join(" "),
        tags: ["Rechnung", inv.category ?? "", ...extraTags],
        created: inv.invoice_date,
        refId: inv.id,
      });
      if (taskId) await db().from("invoices").update({ paperless_task_id: taskId }).eq("id", inv.id);
    } catch (e) {
      log.error(`Ablage von ${inv.issuer} fehlgeschlagen`, e);
    }
  }
}
