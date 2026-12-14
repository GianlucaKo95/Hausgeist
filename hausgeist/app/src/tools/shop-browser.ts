import { tool } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import { formatEuro } from "../core/checks.js";
import { SentinelStop } from "../adapters/shop-browser.js";
import { ok, requireAdult, type ToolContext } from "./context.js";

/** Werkzeuge des Shop-Browsers (Katrina). Jede Aktion geht durch Sentinel. */
export function shopBrowserTools(ctx: ToolContext) {
  const b = () => {
    if (!ctx.shopBrowser) throw new Error("Der Shop-Browser ist nicht verfügbar");
    requireAdult(ctx);
    return ctx.shopBrowser;
  };
  // Sentinel-Stopps sind keine Fehler, sondern Anweisungen: an den Nutzer übergeben
  const guard = <A>(fn: (a: A) => Promise<string>) => async (a: A) => {
    try { return ok(await fn(a)); } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      return { content: [{ type: "text" as const, text: e instanceof SentinelStop ? `STOPP – ${msg}` : `Fehler: ${msg}` }], isError: !(e instanceof SentinelStop) };
    }
  };
  const u = ctx.user.id;

  return [
    tool("shop_open", "Shop-Browser: Seite eines Shops öffnen (echter Browser auf dem Pi, Anmeldung und Warenkorb bleiben erhalten). Nicht für Amazon. Ergebnis: Text und Elemente mit Kennung (e12 …).", {
      url: z.string().url(),
    }, guard(async (a: { url: string }) => b().open(u, a.url))),

    tool("shop_view", "Shop-Browser: aktuelle Seite neu lesen.", {}, guard(async () => b().view())),

    tool("shop_click", "Shop-Browser: Element anklicken (Kennung aus shop_view). Den Kauf-Knopf drückt nie Katrina, sondern die Freigabe.", {
      ref: z.string(),
    }, guard(async (a: { ref: string }) => b().click(a.ref))),

    tool("shop_type", "Shop-Browser: Text in ein Feld schreiben (Suche, Menge, Lieferadresse). Passwort- und Zahlungsfelder sind gesperrt.", {
      ref: z.string(), text: z.string().max(200),
    }, guard(async (a: { ref: string; text: string }) => b().type(a.ref, a.text))),

    tool("shop_select", "Shop-Browser: Option in einer Auswahl wählen (Größe, Farbe, Versandart).", {
      ref: z.string(), option: z.string(),
    }, guard(async (a: { ref: string; option: string }) => b().select(a.ref, a.option))),

    tool("shop_login", "Shop-Browser: mit dem hinterlegten Zugang anmelden. Benutzerfeld und Passwortfeld (Kennungen) angeben – die Daten füllt der Tresor ein, du siehst sie nicht.", {
      user_ref: z.string(), password_ref: z.string(),
    }, guard(async (a: { user_ref: string; password_ref: string }) => b().login(a.user_ref, a.password_ref))),

    tool("shop_logins", "Für welche Shops ein Zugang hinterlegt ist.", {}, guard(async () => {
      const l = ctx.shopVault?.list(u) ?? [];
      return l.length ? JSON.stringify(l) : "Keine Shop-Zugänge hinterlegt (App → Einstellungen → Shop-Zugänge).";
    })),

    tool("shop_checkout_ready", "Shop-Browser: Du bist auf der letzten Seite vor dem Kauf (Bestellübersicht mit Gesamtbetrag). Sentinel prüft Kauf-Knopf und Betrag und legt die Bestellung zur Freigabe vor. Nach der Freigabe drückt der Hausgeist den Knopf selbst und meldet die Bestellnummer.", {
      buy_ref: z.string().describe("Kennung des Kauf-Knopfs"),
      shop: z.string(),
      items: z.array(z.object({ name: z.string(), quantity: z.number().int().positive(), price_euro: z.number().nonnegative(), url: z.string().url().optional() })).min(1),
      total_euro: z.number().positive().describe("Gesamtbetrag laut Seite inkl. Versand"),
      note: z.string().optional().describe("z. B. Lieferadresse, Zahlart, Lieferdatum"),
    }, guard(async (a: { buy_ref: string; shop: string; items: { name: string; quantity: number; price_euro: number; url?: string }[]; total_euro: number; note?: string }) => {
      const c = await b().prepare(a.buy_ref, Math.round(a.total_euro * 100));
      const items = a.items.map((i) => ({ name: i.name, quantity: i.quantity, price_cents: Math.round(i.price_euro * 100), url: i.url ?? null }));
      const summary = `${a.shop}: ${items.map((i) => `${i.quantity}× ${i.name}`).join(", ")} – ${formatEuro(c.total_cents)} (Hausgeist bestellt selbst)`;
      const r = await ctx.actions.request("order", { shop: a.shop, items, total_cents: c.total_cents, note: a.note ?? null, checkout_id: c.id, checkout_url: c.url },
        { agent: "shopping", summary, requestedBy: ctx.user, origin: ctx.origin });
      return JSON.stringify({ status: "Freigabe angefragt", gesamt: formatEuro(c.total_cents), an: r.approvers });
    })),

    tool("shop_close", "Shop-Browser schließen (spart Leistung).", {}, guard(async () => { await ctx.shopBrowser?.close(); return "geschlossen"; })),
  ];
}
