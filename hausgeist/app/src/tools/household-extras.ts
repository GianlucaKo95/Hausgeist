import { tool } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import { formatEuro } from "../core/checks.js";
import { TAX_CATEGORIES, type TaxCategory } from "../core/tax-folder.js";
import { SPEND_CATEGORIES } from "../core/spending.js";
import type { BookingKind } from "../core/trips.js";
import { isoDay } from "../core/time.js";
import { ok, safe, type ToolContext } from "./context.js";

const cents = (eur?: number | null) => (eur == null ? null : Math.round(eur * 100));
const need = <T>(v: T | undefined, what: string): T => { if (!v) throw new Error(`${what} nicht verfügbar`); return v; };

/** Bestellungen/Rücksendungen, Reisen, Steuermappe, Ausgaben – Werkzeuge für Katrina, Scottie, Rachel, Mike, Louis. */
export function householdExtraTools(ctx: ToolContext) {
  const u = ctx.user.id;
  return [
    // ── Bestellungen und Rücksendungen ──────────────────────────────────────
    tool("orders", "Bestellungen mit Rückgabefrist und Status (freigegeben = Warenkorb freigegeben, im Shop noch abzuschließen; bestellt, rueckgabe_geplant, zurueckgeschickt, erstattet, behalten). Ohne Filter: offene.", {
      all: z.boolean().default(false),
    }, safe(async (a) => {
      const list = need(ctx.orders, "Bestellungen").all(u).filter((o) => a.all || !["erstattet", "behalten"].includes(o.status));
      return ok(list.map((o) => ({ id: o.id, shop: o.shop, artikel: o.items, betrag: o.amount_cents != null ? formatEuro(o.amount_cents) : undefined, bestellt: o.order_date, rueckgabe_bis: o.return_by, status: o.status, zurueck_am: o.returned_at ?? undefined, erstattet_am: o.refunded_at ?? undefined })));
    })),
    tool("order_update", "Bestellung anlegen oder Status setzen. „Das geht zurück“ → rueckgabe_geplant; Paket ist zurück unterwegs → zurueckgeschickt; Geld ist da → erstattet; „behalte ich“ → behalten. Merkst du dir von selbst, wenn es im Gespräch oder in Mails auftaucht.", {
      id: z.string().optional(),
      shop: z.string().min(2).optional(),
      items: z.string().optional(),
      amount_eur: z.number().nonnegative().optional(),
      order_date: z.string().optional().describe("JJJJ-MM-TT"),
      return_days: z.number().int().min(0).max(365).optional(),
      status: z.enum(["freigegeben", "bestellt", "rueckgabe_geplant", "zurueckgeschickt", "erstattet", "behalten"]).optional(),
    }, safe(async (a) => {
      const store = need(ctx.orders, "Bestellungen");
      let o = store.find(u, { id: a.id, shop: a.shop, items: a.items, amount_cents: cents(a.amount_eur) });
      if (!o) {
        if (!a.shop) throw new Error("Bestellung nicht gefunden – für eine neue brauche ich den Shop.");
        o = store.addOrder(u, { shop: a.shop, items: a.items ?? "", amount_cents: cents(a.amount_eur), order_date: a.order_date, return_days: a.return_days }).order;
      }
      if (a.status === "zurueckgeschickt") o = store.markReturned(u, { shop: o.shop, items: o.items, amount_cents: o.amount_cents });
      else if (a.status) store.update(o, { status: a.status, ...(a.status === "erstattet" ? { refunded_at: isoDay(new Date()) } : {}) });
      return ok({ id: o.id, shop: o.shop, status: o.status, rueckgabe_bis: o.return_by });
    })),

    // ── Reisen ──────────────────────────────────────────────────────────────
    tool("trips", "Geplante Reisen mit allen Buchungen (Flug, Hotel, Bahn, Mietwagen …), Mitreisenden und Notizen.", {}, safe(async () => {
      return ok(need(ctx.trips, "Reisen").all(u).filter((t) => t.end >= isoDay(new Date())).map((t) => ({ id: t.id, titel: t.title, von: t.start, bis: t.end, mitreisende: t.travellers, buchungen: t.bookings, notizen: t.notes })));
    })),
    tool("trip_booking", "Buchung zu einer Reise hinzufügen (wird automatisch der passenden Reise zugeordnet) oder Reise ergänzen (Titel, Mitreisende, Notiz). Merkst du dir von selbst, wenn eine Buchung auftaucht.", {
      kind: z.enum(["flug", "hotel", "bahn", "mietwagen", "faehre", "veranstaltung", "sonstiges"]).optional(),
      title: z.string().optional().describe("z. B. „LH 1840 DUS → PMI“ oder „Hotel Can Bordoy“"),
      start: z.string().optional().describe("JJJJ-MM-TT oder JJJJ-MM-TTTHH:MM (bei Flügen mit Uhrzeit)"),
      end: z.string().optional(),
      place: z.string().optional(),
      reference: z.string().optional().describe("Buchungsnummer"),
      provider: z.string().optional(),
      trip_title: z.string().optional(),
      travellers: z.array(z.string()).optional(),
      note: z.string().optional(),
    }, safe(async (a) => {
      const store = need(ctx.trips, "Reisen");
      if (a.kind && a.title && a.start) {
        const r = store.addBooking(u, { kind: a.kind as BookingKind, title: a.title, start: a.start, end: a.end ?? null, place: a.place ?? null, reference: a.reference ?? null, provider: a.provider ?? null }, a.trip_title);
        if (a.travellers || a.note) store.update(r.trip, { travellers: a.travellers, notes: a.note ? [a.note] : undefined });
        return ok({ reise: r.trip.title, von: r.trip.start, bis: r.trip.end, neu: r.isNew });
      }
      const t = a.trip_title ? store.get(u, a.trip_title) : store.all(u).find((x) => x.end >= isoDay(new Date()));
      if (!t) throw new Error("Keine passende Reise – für eine Buchung brauche ich Art, Titel und Beginn.");
      store.update(t, { travellers: a.travellers, notes: a.note ? [a.note] : undefined });
      return ok({ reise: t.title, mitreisende: t.travellers, notizen: t.notes });
    })),

    // ── Steuermappe ─────────────────────────────────────────────────────────
    tool("order_remove", "Bestellung entfernen – nur wenn falsch erkannt oder doppelt (sonst Status per order_update setzen). id aus orders.", { id: z.string() }, safe(async (a) => {
      const o = need(ctx.orders, "Bestellungen").remove(u, a.id);
      return ok(o ? `Entfernt: ${o.shop} – ${o.items}` : "Bestellung nicht gefunden");
    })),
    tool("trip_remove", "Reise entfernen (abgesagt, falsch erkannt, doppelt) oder mit booking_id nur eine einzelne Buchung daraus. id/Titel aus trips.", {
      trip: z.string().optional().describe("id oder Titel der Reise"), booking_id: z.string().optional(),
    }, safe(async (a) => {
      const t = need(ctx.trips, "Reisen");
      if (a.booking_id) return ok(t.removeBooking(u, a.booking_id) ? "Buchung entfernt" : "Buchung nicht gefunden");
      if (!a.trip) return ok("trip oder booking_id angeben");
      const r = t.remove(u, a.trip);
      return ok(r ? `Reise entfernt: ${r.title}` : "Reise nicht gefunden");
    })),

    tool("tax_folder", "Steuermappe eines Jahres: Belege je steuerlicher Kategorie mit Summen und Hinweisen (bei Handwerkern zählt nur der Arbeitsanteil). Keine Steuerberatung – Ordnung und Summen.", {
      year: z.number().int().min(2020).max(2100).default(new Date().getFullYear()),
      details: z.boolean().default(false),
    }, safe(async (a) => {
      const tf = need(ctx.tax, "Steuermappe");
      return ok({
        jahr: a.year,
        kategorien: tf.summary(u, a.year).map((s) => ({ kategorie: s.label, belege: s.count, summe: formatEuro(s.total_cents), absetzbar_relevant: formatEuro(s.relevant_cents), hinweise: s.hints })),
        ...(a.details ? { belege: tf.entries(u, a.year).map((e) => ({ id: e.id, datum: e.date, von: e.issuer, betrag: formatEuro(e.amount_cents), arbeitsanteil: e.labor_cents != null ? formatEuro(e.labor_cents) : undefined, kategorie: TAX_CATEGORIES[e.category], notiz: e.note })) } : {}),
      });
    })),
    tool("tax_add", "Beleg in die Steuermappe legen oder Kategorie korrigieren (gleicher Aussteller, Datum, Betrag = Korrektur).", {
      category: z.enum(Object.keys(TAX_CATEGORIES) as [TaxCategory, ...TaxCategory[]]),
      issuer: z.string().min(2),
      date: z.string().describe("JJJJ-MM-TT"),
      amount_eur: z.number().positive(),
      labor_eur: z.number().nonnegative().optional().describe("Bei Handwerker/haushaltsnah: ausgewiesene Arbeitskosten"),
      note: z.string().optional(),
    }, safe(async (a) => {
      const r = need(ctx.tax, "Steuermappe").add({ user_id: u, year: Number(a.date.slice(0, 4)), category: a.category, issuer: a.issuer, date: a.date, amount_cents: Math.round(a.amount_eur * 100), labor_cents: cents(a.labor_eur), note: a.note, source: "Chat" });
      return ok({ gemerkt: true, neu: r.isNew, id: r.entry.id });
    })),
    tool("tax_remove", "Beleg aus der Steuermappe entfernen (id aus tax_folder details).", { id: z.string() }, safe(async (a) => ok(need(ctx.tax, "Steuermappe").remove(u, a.id) ? "Entfernt" : "Nicht gefunden"))),

    // ── Ausgaben ────────────────────────────────────────────────────────────
    tool("spending", "Ausgaben eines Monats nach Kategorien (Umbuchungen zwischen eigenen Konten ausgenommen), mit größten Posten und Vergleich zum Schnitt der Vormonate.", {
      month: z.string().regex(/^\d{4}-\d{2}$/).optional().describe("JJJJ-MM, Standard: aktueller Monat"),
    }, safe(async (a) => {
      const sp = need(ctx.spending, "Ausgabenüberblick");
      const banking = need(ctx.banking, "Umsatzabruf");
      const visible = new Set((await banking.accounts()).filter((x) => !x.holder_id || x.holder_id === u).map((x) => x.id));
      const snaps = banking.data.all().filter((s) => visible.has(s.account_id));
      const month = a.month ?? isoDay(new Date()).slice(0, 7);
      await sp.learn(snaps.flatMap((s) => s.transactions.filter((t) => t.date.startsWith(month))));
      const rows = sp.month(snaps, month);
      const out = sp.outliers(snaps, month);
      return ok({
        monat: month, summe: formatEuro(rows.reduce((s, r) => s + r.cents, 0)),
        kategorien: rows.map((r) => ({ kategorie: r.category, summe: formatEuro(r.cents), buchungen: r.count, groesste: r.top.map((t) => `${t.name} ${formatEuro(t.cents)}`) })),
        auffaellig: out.map((o) => ({ kategorie: o.category, summe: formatEuro(o.cents), schnitt_vormonate: formatEuro(o.avg_cents) })),
      });
    })),
    tool("spending_category", `Kategorie eines Gegenübers oder Händlers korrigieren (gilt künftig immer, auch eigene Kategorien). Standard: ${SPEND_CATEGORIES.join(", ")}; „Nicht mitzählen“ nimmt Buchungen aus der Auswertung (z. B. Geld an den Partner).`, {
      counterparty: z.string().min(2).describe("Gegenüber; bei Zahlungsdienstleistern den Händler mit „via:“, z. B. „via:rossmann“"), category: z.string().min(2).max(40),
    }, safe(async (a) => ok({ angepasst: need(ctx.spending, "Ausgabenüberblick").setCategory(a.counterparty, a.category) }))),
  ];
}
