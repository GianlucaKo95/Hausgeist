import { isoDay } from "../core/time.js";
import { tool } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import { db } from "../core/db.js";
import { formatEuro } from "../core/checks.js";
import { ok, safe, requireAdult, findUser, type ToolContext } from "./context.js";
import { dealsFor, readOffers, type Offer } from "../core/price-service.js";

/** Amazon-Artikelnummer (ASIN) aus Link oder direkt. */
export function asinOf(v: string): string | null {
  const t = v.trim();
  if (/^[A-Z0-9]{10}$/i.test(t)) return t.toUpperCase();
  const m = t.match(/\/(?:dp|gp\/product|gp\/aw\/d|exec\/obidos\/asin)\/([A-Z0-9]{10})(?:[/?#]|$)/i);
  return m ? m[1].toUpperCase() : null;
}

/** Offizieller Warenkorb-Link von Amazon („Add to Cart“-Formular): öffnet App/Seite mit den Artikeln im Korb. */
export function amazonCartLink(items: { asin: string; qty: number }[], domain = "amazon.de"): string {
  const q = items.map((it, i) => `ASIN.${i + 1}=${encodeURIComponent(it.asin)}&Quantity.${i + 1}=${Math.max(1, Math.floor(it.qty))}`).join("&");
  return `https://www.${domain}/gp/aws/cart/add.html?${q}`;
}

const fmtOffer = (o: Offer) => ({
  shop: o.shop, preis: o.price_cents != null ? formatEuro(o.price_cents) : undefined,
  versand: o.shipping_cents != null ? formatEuro(o.shipping_cents) : undefined,
  lieferbar: o.available ?? undefined, produkt: o.name, ean: o.gtin ?? undefined, link: o.url, problem: o.error,
});

export function shoppingTools(ctx: ToolContext) {
  return [
    tool("price_check", "Preise JETZT direkt auf Shop-Produktseiten lesen (eigener Preisdienst: strukturierte Produktdaten, nur wo der Shop es erlaubt, kein Amazon/idealo/geizhals). Für die Prüfung der besten Angebote im Preisvergleich. Gibt Preis, Versand (falls angegeben), Lieferbarkeit und EAN.", {
      urls: z.array(z.string().url()).min(1).max(8),
    }, safe(async (a) => ok((await readOffers(a.urls)).map(fmtOffer)))),

    tool("price_watch", "Produkt dauerhaft beobachten (eigener Preisdienst, täglich, ohne Kosten): Name, EAN falls bekannt, Produktseiten mehrerer Shops (keine Amazon-Links), optional Zielpreis. Gemeldet wird beim Zielpreis oder einem echten Tiefpreis (unter dem Tiefstwert der letzten 90 Tage). Bei bestehendem Produkt werden Shops/Zielpreis ergänzt.", {
      name: z.string().min(2).max(120), ean: z.string().regex(/^\d{8,14}$/).optional(),
      urls: z.array(z.string().url()).min(1).max(15), target_eur: z.number().positive().optional(),
    }, safe(async (a) => {
      const pw = ctx.priceWatch;
      if (!pw) throw new Error("Preisdienst nicht verfügbar");
      const w = pw.add(ctx.user.id, { name: a.name, ean: a.ean ?? null, urls: a.urls, target_cents: a.target_eur != null ? Math.round(a.target_eur * 100) : undefined });
      const offers = await readOffers(w.urls);
      pw.record(w, offers);
      return ok({ beobachtet: w.name, id: w.id, zielpreis: w.target_cents != null ? formatEuro(w.target_cents) : undefined, heute: offers.map(fmtOffer) });
    })),

    tool("price_watches", "Beobachtete Produkte mit aktuellem Bestpreis, Tiefstpreis 90 Tage und Zielpreis.", {}, safe(async () => {
      const pw = ctx.priceWatch;
      if (!pw) throw new Error("Preisdienst nicht verfügbar");
      return ok(pw.all(ctx.user.id).map((w) => {
        const last = w.history.length ? w.history.filter((h) => h.date === w.history[w.history.length - 1].date) : [];
        const best = last.filter((h) => h.available !== false).sort((x, y) => x.cents - y.cents)[0];
        const low = pw.lowBefore(w);
        return { id: w.id, name: w.name, ean: w.ean ?? undefined, shops: w.urls.length, zielpreis: w.target_cents != null ? formatEuro(w.target_cents) : undefined,
          bestpreis: best ? `${formatEuro(best.cents)} bei ${best.shop} (${best.date})` : "noch kein Preis", tiefstpreis_90_tage: low != null ? formatEuro(low) : undefined };
      }));
    })),

    tool("price_unwatch", "Beobachtung eines Produkts beenden (gekauft oder kein Interesse mehr).", { name: z.string().min(1) }, safe(async (a) => {
      if (!ctx.priceWatch) throw new Error("Preisdienst nicht verfügbar");
      return ok(ctx.priceWatch.remove(ctx.user.id, a.name) ? "Beobachtung beendet" : "Nicht gefunden");
    })),

    tool("deals", "Aktuelle Deals und Gutscheine zu einem Produkt/Shop von mydealz (offizieller Feed).", { query: z.string().min(2).max(80) }, safe(async (a) => {
      const d = await dealsFor(a.query);
      return ok(d.length ? d : "Keine aktuellen Deals gefunden (oder Feed nicht erreichbar)");
    })),

    tool("amazon_cart_link", "Warenkorb-Link für Amazon bauen: öffnet die Amazon-App mit den Artikeln im Warenkorb – der Nutzer muss nur noch kaufen. Artikel als ASIN oder Amazon-Link (ASIN findest du per Websuche, z. B. „site:amazon.de Dyson V15 Filter“). Amazon-Seiten selbst kannst du nicht lesen.", {
      items: z.array(z.object({ item: z.string().min(5).describe("ASIN oder Amazon-Link"), qty: z.number().int().min(1).max(20).default(1), name: z.string().optional() })).min(1).max(20),
    }, safe(async (a) => {
      const parsed = a.items.map((it) => ({ asin: asinOf(it.item), qty: it.qty, name: it.name ?? it.item }));
      const bad = parsed.filter((p) => !p.asin).map((p) => p.name);
      if (bad.length) throw new Error(`Keine Amazon-Artikelnummer erkannt: ${bad.join(", ")}`);
      const link = amazonCartLink(parsed.map((p) => ({ asin: p.asin!, qty: p.qty })));
      return ok({ link, markdown: `[In den Amazon-Warenkorb](${link})`, hinweis: "Den Markdown-Link in die Antwort übernehmen – der Nutzer tippt darauf und kauft in der Amazon-App." });
    })),
    // ── Pakete ─────────────────────────────────────────────────────────────
    tool("track_parcel", "DHL-/Deutsche-Post-Sendung verfolgen: Sendungsnummer merken und aktuellen Stand abrufen. Der Hausgeist prüft danach selbst regelmäßig und meldet sich nur, wenn etwas zu tun ist (Abholung, Problem); die Zustellung steht im Wrap-up.", {
      number: z.string().min(8).max(40).describe("Sendungsnummer"),
      label: z.string().max(80).optional().describe("Was drin ist bzw. Absender, z. B. „Amazon – Winterjacke“"),
    }, safe(async (a) => {
      if (!ctx.parcels) throw new Error("Sendungsverfolgung nicht verfügbar");
      const { parcel, isNew } = ctx.parcels.add(ctx.user.id, a.number, a.label ?? "");
      if (!ctx.parcels.enabled) return ok({ gemerkt: true, hinweis: "Für die Abfrage bei DHL fehlt noch der DHL-API-Schlüssel (Add-on-Option dhl_api_key, kostenlos auf developer.dhl.com)." });
      const change = await ctx.parcels.refresh(parcel).catch((e) => ({ text: `Abfrage fehlgeschlagen: ${e instanceof Error ? e.message : e}` }));
      return ok({ neu: isNew, sendung: parcel.number, was: parcel.label, stand: parcel.last_event ?? parcel.status ?? change?.text ?? "noch keine Daten", voraussichtlich: parcel.estimated ?? undefined, zugestellt: Boolean(parcel.delivered_at) });
    })),

    tool("list_parcels", "Verfolgte Pakete mit aktuellem Stand.", {}, safe(async () => {
      if (!ctx.parcels) throw new Error("Sendungsverfolgung nicht verfügbar");
      return ok(ctx.parcels.of(ctx.user.id).map((p) => ({ id: p.id, sendung: p.number, was: p.label, stand: p.last_event ?? p.status ?? "noch nicht abgefragt", voraussichtlich: p.estimated ?? undefined, zugestellt: Boolean(p.delivered_at) })));
    })),

    tool("untrack_parcel", "Paket nicht mehr verfolgen.", { id: z.string().min(1).describe("id oder Sendungsnummer") }, safe(async (a) => {
      return ok(ctx.parcels?.remove(ctx.user.id, a.id) ? "Entfernt" : "Nicht gefunden");
    })),

    // ── Einkaufsliste ──────────────────────────────────────────────────────
    tool("shopping_list", "Einkaufsliste (Lebensmittel & Co. kommen live aus Bring!), optional nur für einen Laden oder eine Bring!-Liste.", {
      store: z.string().optional(),
      include_done: z.boolean().default(false),
    }, safe(async (a) => {
      const items = await ctx.shopping.list(a.store, a.include_done);
      // Leer? Dann sagen, welche Listen gelesen wurden – nicht einfach „leer“ behaupten
      return ok(items.length ? items : { leer: true, gelesen: await ctx.shopping.sources(), hinweis: "Wenn der Nutzer in der Bring!-App Einträge sieht, passt die Verbindung nicht – das so sagen, nicht behaupten, die Liste sei leer." });
    })),

    tool("add_to_list", "Artikel auf die Einkaufsliste setzen (auch für Kinder). Lebensmittel und Drogerie gehen automatisch in Bring!. Laden nur angeben, wenn der Nutzer einen nennt; Menge als quantity (z. B. „2 Liter“). Artikelnamen kurz und im Singular wie in Bring! (z. B. „Milch“, „Bananen“).", {
      items: z.array(z.object({
        item: z.string(), quantity: z.string().optional(), store: z.string().optional(), category: z.string().optional(),
      })).min(1),
    }, safe(async (a) => {
      const r = await ctx.shopping.add(a.items, ctx.user.id);
      const parts = [r.bring ? `${r.bring} in Bring!` : "", r.own ? `${r.own} in der Hausgeist-Liste` : ""].filter(Boolean);
      const skipped = a.items.length - r.bring - r.own;
      return ok(`${parts.join(", ") || "Nichts Neues"}${skipped ? ` (${skipped} standen schon drauf)` : ""}`);
    })),

    tool("check_off", "Artikel als erledigt markieren (ids aus shopping_list).", { ids: z.array(z.string().min(1)).min(1) }, safe(async (a) => {
      await ctx.shopping.checkOff(a.ids);
      return ok("Abgehakt");
    })),

    tool("recurring_purchases", "Artikel, die häufig auf der Liste landen – Vorschläge für wiederkehrende Einkäufe.", {
      min_count: z.number().int().min(2).default(3),
    }, safe(async (a) => {
      const since = new Date(Date.now() - 120 * 86_400_000).toISOString();
      const { data, error } = await db().from("shopping_lists").select("item, created_at").gte("created_at", since);
      if (error) throw error;
      const counts = new Map<string, number>();
      for (const r of data ?? []) {
        const k = String(r.item).trim().toLowerCase();
        counts.set(k, (counts.get(k) ?? 0) + 1);
      }
      return ok([...counts].filter(([, n]) => n >= a.min_count).map(([item, n]) => ({ item, mal_in_120_tagen: n })));
    })),

    // ── Wiederkehrende Artikel ─────────────────────────────────────────────
    tool("set_recurring_item", "Artikel, der automatisch in einem Rhythmus auf die Liste kommt, z. B. Kaffee alle 14 Tage.", {
      item: z.string(), interval_days: z.number().int().min(1), quantity: z.string().optional(),
      store: z.string().optional(), next_due: z.string().optional().describe("JJJJ-MM-TT, Standard: heute + Intervall"),
    }, safe(async (a) => {
      requireAdult(ctx);
      const next = a.next_due ?? isoDay(new Date(Date.now() + a.interval_days * 86_400_000));
      const { error } = await db().from("recurring_items").insert({ item: a.item, interval_days: a.interval_days, quantity: a.quantity ?? null, store: a.store ?? null, next_due: next });
      if (error) throw error;
      return ok(`${a.item} kommt alle ${a.interval_days} Tage auf die Liste, zuerst am ${next}`);
    })),

    tool("list_recurring_items", "Wiederkehrende Artikel.", {}, safe(async () => {
      const { data, error } = await db().from("recurring_items").select("*").eq("active", true).order("next_due");
      if (error) throw error;
      return ok(data ?? []);
    })),

    tool("stop_recurring_item", "Wiederkehrenden Artikel beenden.", { id: z.string().uuid() }, safe(async (a) => {
      requireAdult(ctx);
      await db().from("recurring_items").update({ active: false }).eq("id", a.id);
      return ok("Beendet");
    })),

    // ── Preisalarm ─────────────────────────────────────────────────────────
    tool("create_price_watch", "Preisalarm: täglich prüfen und melden, wenn das Produkt unter den Zielpreis fällt.", {
      product: z.string().describe("möglichst genaue Produktbezeichnung"),
      target_euro: z.number().positive(),
      url: z.string().url().optional().describe("konkrete Produktseite, falls bekannt"),
    }, safe(async (a) => {
      requireAdult(ctx);
      const { error } = await db().from("price_watches").insert({ product: a.product, target_cents: Math.round(a.target_euro * 100), url: a.url ?? null, created_by: ctx.user.id });
      if (error) throw error;
      return ok(`Preisalarm für ${a.product} unter ${formatEuro(Math.round(a.target_euro * 100))} angelegt – wird täglich geprüft`);
    })),

    tool("list_price_watches", "Aktive Preisalarme mit zuletzt gefundenem Preis.", {}, safe(async () => {
      const { data, error } = await db().from("price_watches").select("id, product, target_cents, last_price_cents, last_shop, last_url, last_checked").eq("active", true);
      if (error) throw error;
      return ok(data ?? []);
    })),

    tool("stop_price_watch", "Preisalarm beenden.", { id: z.string().uuid() }, safe(async (a) => {
      requireAdult(ctx);
      await db().from("price_watches").update({ active: false }).eq("id", a.id);
      return ok("Preisalarm beendet");
    })),

    // ── Wunschlisten ───────────────────────────────────────────────────────
    tool("add_wish", "Wunsch auf eine Wunschliste setzen (z. B. für Geburtstag oder Weihnachten). Kinder dürfen auf ihre eigene Liste schreiben.", {
      for_person: z.string().optional().describe("Standard: die fragende Person"),
      item: z.string(), url: z.string().url().optional(), price_euro: z.number().nonnegative().optional(), occasion: z.string().optional(),
    }, safe(async (a) => {
      const target = a.for_person ? await findUser(a.for_person) : { id: ctx.user.id, name: ctx.user.name };
      if (ctx.user.role === "child" && target.id !== ctx.user.id) throw new Error("Kinder können nur auf ihre eigene Wunschliste schreiben");
      const { error } = await db().from("wishlist").insert({
        for_user: target.id, item: a.item, url: a.url ?? null, price_cents: a.price_euro == null ? null : Math.round(a.price_euro * 100),
        occasion: a.occasion ?? null, created_by: ctx.user.id,
      });
      if (error) throw error;
      return ok(`Auf ${target.name}s Wunschliste`);
    })),

    tool("list_wishes", "Wunschliste einer Person. Auf der eigenen Liste wird nicht verraten, was schon reserviert ist.", {
      person: z.string().optional(),
      occasion: z.string().optional(),
    }, safe(async (a) => {
      const target = a.person ? await findUser(a.person) : { id: ctx.user.id, name: ctx.user.name };
      if (ctx.user.role === "child" && target.id !== ctx.user.id) throw new Error("Keine Berechtigung");
      let q = db().from("wishlist").select("id, item, url, price_cents, occasion, reserved_by, done").eq("for_user", target.id).eq("done", false);
      if (a.occasion) q = q.ilike("occasion", a.occasion);
      const { data, error } = await q;
      if (error) throw error;
      const own = target.id === ctx.user.id;
      return ok((data ?? []).map((w) => (own ? { ...w, reserved_by: undefined } : { ...w, reserviert: Boolean(w.reserved_by) })));
    })),

    tool("reserve_wish", "Wunsch reservieren („kaufe ich“), damit nichts doppelt geschenkt wird.", { id: z.string().uuid() }, safe(async (a) => {
      requireAdult(ctx);
      const { data, error } = await db().from("wishlist").update({ reserved_by: ctx.user.id }).eq("id", a.id).is("reserved_by", null).neq("for_user", ctx.user.id).select("id");
      if (error) throw error;
      return ok(data?.length ? "Reserviert" : "Schon reserviert oder eigener Wunsch");
    })),

    tool("complete_wish", "Wunsch als erfüllt markieren.", { id: z.string().uuid() }, safe(async (a) => {
      requireAdult(ctx);
      await db().from("wishlist").update({ done: true }).eq("id", a.id);
      return ok("Erledigt");
    })),

    // ── Bestellung ─────────────────────────────────────────────────────────
    tool("request_order", "Bestellung zur Freigabe vorlegen (Stufe 2). Nach der Freigabe kommt der Warenkorb mit Links; abgeschlossen wird im Shop.", {
      shop: z.string(),
      items: z.array(z.object({
        name: z.string(), quantity: z.number().int().min(1), price_euro: z.number().nonnegative(), url: z.string().url().optional(),
      })).min(1),
      note: z.string().optional(),
    }, safe(async (a) => {
      requireAdult(ctx);
      const items = a.items.map((i) => ({ name: i.name, quantity: i.quantity, price_cents: Math.round(i.price_euro * 100), url: i.url ?? null }));
      const total = items.reduce((s, i) => s + i.price_cents * i.quantity, 0);
      const summary = `${a.shop}: ${items.map((i) => `${i.quantity}× ${i.name}`).join(", ")} – ${formatEuro(total)}`;
      const r = await ctx.actions.request("order", { shop: a.shop, items, total_cents: total, note: a.note ?? null }, { agent: "shopping", summary, requestedBy: ctx.user, origin: ctx.origin });
      if (r.executed) return ok({ status: "Erledigt (Autopilot, ohne Freigabe)", ergebnis: r.executed });
      return ok({ status: "Freigabe angefragt", an: r.approvers, gesamt: formatEuro(total) });
    })),
  ];
}
