import { sender } from "../core/agent-names.js";
import { isoDay } from "../core/time.js";
import { keyForBlz, loginForIban } from "../core/banks.js";
import { tool } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import { db } from "../core/db.js";
import { randomUUID } from "node:crypto";
import { formatEuro, isValidIban, normalizeIban } from "../core/checks.js";
import { ok, safe, requireAdult, requireAdmin, type ToolContext } from "./context.js";
import { visibleAccounts } from "../core/hidden-accounts.js";

const euro = (c: number) => formatEuro(c);

export function financeTools(ctx: ToolContext) {
  const banking = ctx.banking;
  /** Nur Konten, die die Person sehen darf (gemeinsame + eigene). */
  const pickAccounts = (name?: string) => {
    if (!banking) throw new Error("Umsätze sind auf diesem Hausgeist nicht verfügbar.");
    const all = banking.snapshotsFor(ctx.user);
    if (!name) return all;
    const n = name.toLowerCase();
    const hit = all.filter((s) => s.label.toLowerCase().includes(n) || s.iban.endsWith(n.replace(/\s+/g, "")));
    if (!hit.length) throw new Error(`Kein Konto „${name}“ gefunden. Verfügbar: ${all.map((s) => s.label).join(", ") || "keine"}`);
    return hit;
  };
  return [
    tool("bank_overview", "Kontostände aller Konten, die die Person sehen darf, mit Stand des letzten Abrufs und anstehenden regelmäßigen Abbuchungen (14 Tage).", {}, safe(async () => {
      requireAdult(ctx);
      const snaps = pickAccounts();
      if (!snaps.length) return ok("Noch keine Umsätze abgerufen – refresh_bank_data nutzen (oder Bankzugang/Produkt-ID fehlt).");
      const soon = isoDay(new Date(Date.now() + 14 * 86_400_000));
      const rec = banking!.recurringFor(ctx.user);
      return ok(snaps.map((s) => ({
        konto: s.label, iban_ende: s.iban.slice(-4), persoenlich: Boolean(s.holder_id),
        kontostand: s.balance ? euro(s.balance.booked_cents) : "unbekannt",
        verfuegbar: s.balance?.available_cents != null ? euro(s.balance.available_cents) : undefined,
        stand: s.fetched_at, status: s.status === "ok" ? "aktuell" : s.status === "freigabe" ? "Bank will Freigabe – refresh_bank_data" : s.error,
        anstehend: rec.filter((r) => r.account_id === s.account_id && r.next_date <= soon).map((r) => `${r.next_date}: ${r.name} ${formatEuro(r.amount_cents)}`),
      })));
    })),

    tool("bank_transactions", "Umsätze durchsuchen (Buchungen der letzten bis zu 400 Tage, Stand letzter Abruf). Beträge: Ausgaben negativ.", {
      konto: z.string().optional().describe("Teil des Kontonamens oder letzte IBAN-Stellen"),
      suche: z.string().optional().describe("Text in Empfänger/Absender oder Verwendungszweck"),
      von: z.string().optional().describe("JJJJ-MM-TT, Standard: vor 30 Tagen"),
      bis: z.string().optional(),
      nur: z.enum(["ausgaben", "eingaenge", "alle"]).default("alle"),
      min_euro: z.number().optional().describe("Mindestbetrag (Betrag ohne Vorzeichen)"),
      limit: z.number().int().min(1).max(200).default(50),
    }, safe(async (a) => {
      requireAdult(ctx);
      const from = a.von ?? isoDay(new Date(Date.now() - 30 * 86_400_000));
      const q = a.suche?.toLowerCase();
      const rows = pickAccounts(a.konto).flatMap((s) => s.transactions.map((t) => ({ ...t, konto: s.label })))
        .filter((t) => t.date >= from && (!a.bis || t.date <= a.bis))
        .filter((t) => a.nur === "alle" || (a.nur === "ausgaben" ? t.amount_cents < 0 : t.amount_cents > 0))
        .filter((t) => !a.min_euro || Math.abs(t.amount_cents) >= a.min_euro * 100)
        .filter((t) => !q || `${t.name} ${t.purpose}`.toLowerCase().includes(q))
        .sort((x, y) => y.date.localeCompare(x.date));
      const sum = rows.reduce((s, t) => s + t.amount_cents, 0);
      return ok({
        anzahl: rows.length, summe: euro(sum),
        buchungen: rows.slice(0, a.limit).map((t) => ({ datum: t.date, betrag: euro(t.amount_cents), name: t.name || undefined, zweck: t.purpose.slice(0, 140) || undefined, lastschrift: t.debit_order || undefined, konto: t.konto })),
      });
    })),

    tool("recurring_payments", "Regelmäßige Abbuchungen (Abos, Verträge, Versicherungen, Miete) aus den Umsätzen – mit Rhythmus, letztem und nächstem Termin und Preisänderungen.", {}, safe(async () => {
      requireAdult(ctx);
      if (!banking) return ok("Umsätze sind auf diesem Hausgeist nicht verfügbar.");
      const list = banking.recurringFor(ctx.user);
      const monthly = list.reduce((s, r) => s + r.amount_cents * (r.interval === "monatlich" ? 1 : r.interval === "wöchentlich" ? 4.33 : r.interval === "vierteljährlich" ? 1 / 3 : 1 / 12), 0);
      return ok({
        pro_monat_gesamt: formatEuro(Math.round(monthly)),
        zahlungen: list.map((r) => ({
          name: r.name, betrag: formatEuro(r.amount_cents), rhythmus: r.interval, zuletzt: r.last_date, naechste: r.next_date, konto: r.account,
          vorher: r.previous_cents !== null && r.previous_cents !== r.amount_cents ? formatEuro(r.previous_cents) : undefined,
        })),
      });
    })),

    tool("refresh_bank_data", "Kontostände und Umsätze jetzt bei der Bank abrufen. Verlangt die Bank eine Freigabe, bekommt die Person eine Mitteilung und hat 10 Minuten Zeit in der Banking-App.", {
      konto: z.string().optional(),
    }, safe(async (a) => {
      requireAdult(ctx);
      if (!banking?.enabled) return ok("Umsatzabruf ist aus oder die FinTS-Produkt-ID fehlt (Verwaltung → Konten).");
      const rows = (await banking.accounts()).filter((r) => (!r.holder_id || r.holder_id === ctx.user.id))
        .filter((r) => !a.konto || r.label.toLowerCase().includes(a.konto.toLowerCase()) || r.iban.endsWith(a.konto.replace(/\s+/g, "")));
      if (!rows.length) return ok("Kein passendes Konto.");
      const out: string[] = [];
      for (const r of rows) {
        try {
          const { fresh, snapshot } = await banking.syncOne(r, {
            wait: true,
            hooks: { onBankApproval: async (text) => { if (ctx.user.notify_service) await ctx.ha.notify(ctx.user.notify_service, sender("finance", "Banking-App öffnen"), `${r.label}: ${text}`).catch(() => undefined); /* Hinweis ist nur Komfort – Abruf läuft weiter, Freigabe geht auch ohne Push */ } },
          });
          out.push(`${r.label}: ${snapshot.balance ? euro(snapshot.balance.booked_cents) : "Kontostand unbekannt"}, ${fresh.length} neue Buchungen`);
        } catch (e) {
          out.push(`${r.label}: ${e instanceof Error ? e.message : e}`);
        }
      }
      return ok(out.join("\n"));
    })),

    tool("list_invoices", "Rechnungen auflisten, optional nach Status und Zeitraum.", {
      status: z.enum(["pending_approval", "approved", "rejected", "paying", "paid", "failed", "needs_review"]).optional(),
      since: z.string().optional().describe("Datum JJJJ-MM-TT"),
      limit: z.number().int().min(1).max(100).default(20),
    }, safe(async (a) => {
      requireAdult(ctx);
      let q = db().from("invoices")
        .select("id, issuer, amount_cents, due_date, status, category, recipient_name, created_at, review_note")
        .order("created_at", { ascending: false }).limit(a.limit);
      if (a.status) q = q.eq("status", a.status);
      if (a.since) q = q.gte("created_at", a.since);
      const { data, error } = await q;
      if (error) throw error;
      return ok((data ?? []).map((i) => ({ ...i, betrag: formatEuro(i.amount_cents) })));
    })),

    tool("spending_summary", "Ausgaben aus Rechnungen nach Kategorie und Monat, verglichen mit den Budgets.", {
      months: z.number().int().min(1).max(24).default(3),
    }, safe(async (a) => {
      requireAdult(ctx);
      const since = new Date();
      since.setMonth(since.getMonth() - a.months);
      const { data, error } = await db().from("invoices")
        .select("amount_cents, category, invoice_date, created_at, status")
        .in("status", ["paid", "approved", "pending_approval"])
        .gte("created_at", since.toISOString());
      if (error) throw error;
      const sums: Record<string, Record<string, number>> = {};
      for (const i of data ?? []) {
        const month = String(i.invoice_date ?? i.created_at).slice(0, 7);
        const cat = i.category ?? "Sonstiges";
        sums[month] ??= {};
        sums[month][cat] = (sums[month][cat] ?? 0) + i.amount_cents;
      }
      const { data: budgets } = await db().from("budgets").select("category, monthly_cents");
      return ok({ ausgaben_cent: sums, budgets_cent: budgets ?? [] });
    })),

    tool("set_budget", "Monatsbudget für eine Kategorie setzen (Stufe 1).", {
      category: z.string(),
      monthly_euro: z.number().nonnegative(),
    }, safe(async (a) => {
      requireAdult(ctx);
      const { error } = await db().from("budgets").upsert({ category: a.category, monthly_cents: Math.round(a.monthly_euro * 100) }, { onConflict: "category" });
      if (error) throw error;
      return ok(`Budget ${a.category}: ${formatEuro(Math.round(a.monthly_euro * 100))} pro Monat`);
    })),

    tool("remove_budget", "Monatsbudget einer Kategorie entfernen.", { category: z.string() }, safe(async (a) => {
      requireAdult(ctx);
      const { data, error } = await db().from("budgets").delete().ilike("category", a.category).select("category");
      if (error) throw error;
      return ok(data?.length ? `Budget ${data[0].category} entfernt` : "Kein Budget mit dieser Kategorie");
    })),

    tool("remove_payee", "Zahlungsempfänger entfernen (nur Admin) – ganz oder mit iban nur diese eine IBAN. Danach gilt die IBAN wieder als unbekannt und braucht den Admin.", {
      name: z.string(), iban: z.string().optional(),
    }, safe(async (a) => {
      if (ctx.user.role !== "admin") throw new Error("Nur der Admin kann Zahlungsempfänger entfernen.");
      const { data: p } = await db().from("payees").select("id, name, ibans").ilike("name", a.name).maybeSingle();
      if (!p) return ok("Empfänger nicht gefunden");
      const norm = (x: string) => x.replace(/\s/g, "").toUpperCase();
      if (a.iban) {
        const rest = (p.ibans as string[]).filter((i) => norm(i) !== norm(a.iban!));
        if (rest.length === (p.ibans as string[]).length) return ok("Diese IBAN ist beim Empfänger nicht hinterlegt");
        if (rest.length) { await db().from("payees").update({ ibans: rest }).eq("id", p.id); return ok(`IBAN bei ${p.name} entfernt`); }
      }
      const { error } = await db().from("payees").delete().eq("id", p.id);
      if (error) throw new Error("Empfänger hängt an bestehenden Rechnungen – nicht löschbar. Einzelne IBAN entfernen geht.");
      return ok(`Empfänger ${p.name} entfernt`);
    })),

    tool("invoice_status", "Rechnung von Hand abschließen: paid = schon anders bezahlt (bar, Lastschrift, vom Nutzer selbst); rejected = wird nicht bezahlt (storniert, Gutschrift, erledigt sich). Zieht offene Freigaben dazu zurück. Nicht während einer laufenden Überweisung.", {
      id: z.string().uuid(), status: z.enum(["paid", "rejected"]), note: z.string().min(3),
    }, safe(async (a) => {
      requireAdult(ctx);
      const { data: inv } = await db().from("invoices").select("issuer, status").eq("id", a.id).maybeSingle();
      if (!inv) return ok("Rechnung nicht gefunden");
      if (inv.status === "paying") throw new Error("Überweisung läuft gerade – erst das Ergebnis abwarten.");
      await db().from("approvals").update({ status: "expired" }).eq("invoice_id", a.id).eq("status", "pending");
      const { error } = await db().from("invoices").update({ status: a.status, review_note: a.note }).eq("id", a.id);
      if (error) throw error;
      return ok(`${inv.issuer}: ${a.status === "paid" ? "als bezahlt markiert" : "als erledigt (nicht zahlen) markiert"}`);
    })),

    tool("withdraw_approval", "Offene Freigabe zurückziehen, die sich erledigt hat (id aus pending_approvals; Zahlung oder Aktion). Bei Zahlungen wird die Rechnung auf „nicht zahlen“ gesetzt – willst du sie als bezahlt markieren, nimm invoice_status.", {
      id: z.string().uuid(), reason: z.string().min(3),
    }, safe(async (a) => {
      requireAdult(ctx);
      const { data: ap } = await db().from("approvals").update({ status: "expired" }).eq("id", a.id).eq("status", "pending").select("invoice_id");
      if (ap?.length) {
        if (ap[0].invoice_id) await db().from("invoices").update({ status: "rejected", review_note: `Zurückgezogen: ${a.reason}` }).eq("id", ap[0].invoice_id).eq("status", "pending_approval");
        return ok("Zahlungsfreigabe zurückgezogen");
      }
      const { data: act } = await db().from("actions").update({ status: "expired" }).eq("id", a.id).eq("status", "pending").select("id");
      return ok(act?.length ? "Freigabe zurückgezogen" : "Keine offene Freigabe mit dieser ID");
    })),

    tool("list_accounts_and_payees", "Eigene Konten und bekannte Zahlungsempfänger anzeigen.", {}, safe(async () => {
      requireAdult(ctx);
      const [{ data: accounts }, { data: payees }] = await Promise.all([
        db().from("accounts").select("id, label, bank, is_default, match_names, holder_id").or(`holder_id.is.null,holder_id.eq.${ctx.user.id}`),
        db().from("payees").select("name, ibans"),
      ]);
      return ok({ accounts: visibleAccounts(accounts ?? []).map(({ id: _id, ...a }) => a), payees });
    })),

    tool("pending_approvals", "Offene Freigaben (Zahlungen und andere Aktionen).", {}, safe(async () => {
      requireAdult(ctx);
      const [{ data: pays }, { data: acts }] = await Promise.all([
        db().from("approvals").select("id, amount_cents, payee_status, created_at, invoices(issuer, due_date)").eq("status", "pending"),
        db().from("actions").select("id, kind, summary, created_at").eq("status", "pending"),
      ]);
      return ok({ zahlungen: pays ?? [], aktionen: acts ?? [] });
    })),

    tool("request_payment", "Überweisung ohne Rechnungsmail zur Freigabe vorlegen (Stufe 2), z. B. „Überweise 50 € an X“. Gleiche Prüfungen wie bei Rechnungen; neue IBAN braucht immer den Admin.", {
      payee: z.string().describe("Name des Empfängers"),
      iban: z.string(),
      amount_euro: z.number().positive(),
      reference: z.string().describe("Verwendungszweck"),
      due_date: z.string().optional().describe("JJJJ-MM-TT"),
      account: z.string().optional().describe("Wunschkonto, z. B. DKB"),
      category: z.string().optional(),
      name_mismatch_ok: z.boolean().default(false).describe("Nur wenn der Namensabgleich der Bank vorher abwich (Name passt nicht/ungefähr) und der Nutzer ausdrücklich sagt, es soll trotzdem raus"),
      duplicate_ok: z.boolean().default(false).describe("Nur wenn eine Überweisung wegen eines früheren, noch nicht gebuchten Versuchs zurückgehalten wurde und der Nutzer ausdrücklich bestätigt, dass nichts rausging („trotzdem überweisen“)"),
    }, safe(async (a) => {
      requireAdult(ctx);
      const r = await ctx.finance.createPaymentRequest({
        acceptNameMismatch: a.name_mismatch_ok, duplicateChecked: a.duplicate_ok,
        source: "chat", sha: `manual:${randomUUID()}`, issuer: a.payee, iban: a.iban,
        amount_cents: Math.round(a.amount_euro * 100), reference: a.reference, due_date: a.due_date ?? null,
        accountLabel: a.account ?? null, category: a.category ?? null, requestedBy: ctx.user,
      });
      return ok(r.message);
    })),

    tool("add_account", "Eigenes Bankkonto anlegen (nur Admin).", {
      label: z.string().describe("z. B. Sparkasse Giro"),
      bank: z.string().optional().describe("Bankzugang (Schlüssel) – leer lassen, wird aus der IBAN bestimmt"),
      iban: z.string(),
      only_me: z.boolean().default(false).describe("Persönliches Konto nur für mich (unsichtbar für andere, nur ich gebe Zahlungen frei)"),
      match_names: z.array(z.string()).default([]).describe("Namen auf Rechnungen, die von diesem Konto bezahlt werden"),
      is_default: z.boolean().default(false),
    }, safe(async (a) => {
      requireAdmin(ctx);
      if (!isValidIban(a.iban)) throw new Error("IBAN ist ungültig");
      const holder: string | null = a.only_me ? ctx.user.id : null;
      if (a.is_default && !holder) await db().from("accounts").update({ is_default: false }).eq("is_default", true);
      const { error } = await db().from("accounts").insert({
        label: a.label, bank: a.bank || loginForIban(ctx.config, a.iban) || keyForBlz(normalizeIban(a.iban).slice(4, 12)), iban: normalizeIban(a.iban), holder_id: holder, match_names: a.match_names, is_default: a.is_default && !holder,
      });
      if (error) throw error;
      return ok(`Konto ${a.label} angelegt`);
    })),

    tool("add_payee", "Zahlungsempfänger mit geprüfter IBAN hinterlegen (nur Admin). Danach gelten Rechnungen mit dieser IBAN als bekannt.", {
      name: z.string(),
      iban: z.string(),
      default_account: z.string().optional().describe("Konto-Bezeichnung, von dem bezahlt wird"),
    }, safe(async (a) => {
      requireAdmin(ctx);
      if (!isValidIban(a.iban)) throw new Error("IBAN ist ungültig");
      let accountId: string | null = null;
      if (a.default_account) {
        const { data } = await db().from("accounts").select("id").ilike("label", `%${a.default_account}%`).limit(1);
        accountId = data?.[0]?.id ?? null;
      }
      const iban = normalizeIban(a.iban);
      const { data: existing } = await db().from("payees").select("id, ibans").ilike("name", a.name).maybeSingle();
      if (existing) {
        const ibans = Array.from(new Set([...(existing.ibans ?? []), iban]));
        await db().from("payees").update({ ibans, ...(accountId ? { default_account_id: accountId } : {}) }).eq("id", existing.id);
      } else {
        const { error } = await db().from("payees").insert({ name: a.name, ibans: [iban], default_account_id: accountId });
        if (error) throw error;
      }
      return ok(`${a.name} mit IBAN hinterlegt`);
    })),

    tool("process_upload_as_invoice", "Eine in der App hochgeladene Rechnung (Foto oder PDF) einlesen und zur Zahlung vorlegen.", {
      upload_id: z.string().uuid(),
    }, safe(async (a) => ok(await ctx.intake.handleFile(await uploadSource(ctx, a.upload_id))))),
  ];
}

async function uploadSource(ctx: ToolContext, id: string) {
  const { getUpload } = await import("../core/uploads.js");
  const { isSupportedMime } = await import("../agents/extract.js");
  const up = getUpload(id);
  if (!up) throw new Error("Datei nicht gefunden");
  if (up.meta.userId !== ctx.user.id && ctx.user.role === "child") throw new Error("Keine Berechtigung");
  if (!isSupportedMime(up.meta.mime)) throw new Error(`Dateityp ${up.meta.mime} wird nicht unterstützt`);
  return { source: "app", filename: up.meta.name, data: up.data, mime: up.meta.mime, owner: ctx.user };
}

export { uploadSource };
