import { tool } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import { formatEuro } from "../core/checks.js";
import { SentinelStop } from "../adapters/shop-browser.js";
import { ok, requireAdult, type ToolContext } from "./context.js";

/**
 * Browser-Werkzeuge für alle Agenten (echter Browser auf dem Pi). Jede Aktion geht durch Sentinel:
 * fremde Domains, Passwort-/Zahlungsfelder, CAPTCHAs und verbindliche Knöpfe (Kaufen, Absenden, Buchen, Kündigen …)
 * sind gesperrt – Letztere drückt nur eine Freigabe aus der App.
 */
export function webBrowserTools(ctx: ToolContext, agent: string) {
  const b = () => {
    if (!ctx.shopBrowser) throw new Error("Der Browser ist nicht verfügbar");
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
  // Eigener Tab je Person und Agent – Agenten kommen sich nicht mehr in die Quere
  const sid = `${u}:${agent}`;

  return [
    tool("web_open", "Browser: Website öffnen (echter Browser, Anmeldungen bleiben erhalten) – für Shops, Buchungen, Formulare, Kündigungen, Terminvergaben. Nicht für Amazon. also = weitere Domains, die zur Aufgabe gehören (z. B. eigene Login-Domain des Anbieters). Ergebnis: Text und Elemente mit Kennung (e12 …).", {
      url: z.string().url(), also: z.array(z.string()).max(5).default([]),
    }, guard(async (a: { url: string; also: string[] }) => b().open(sid, u, a.url, a.also))),

    tool("web_view", "Browser: aktuelle Seite neu lesen.", {}, guard(async () => b().view(sid))),

    tool("web_click", "Browser: Element anklicken (Kennung aus web_view). Verbindliche Knöpfe (Kaufen, Absenden, Buchen, Kündigen …) drückt nur die Freigabe → web_ready.", {
      ref: z.string(),
    }, guard(async (a: { ref: string }) => b().click(sid, a.ref))),

    tool("web_type", "Browser: Text in ein Feld schreiben (Suche, Name, Adresse, Kundennummer, Nachricht). Passwort- und Zahlungsfelder sind gesperrt. Nur Angaben verwenden, die der Nutzer gemacht hat oder die aus seinen Unterlagen stammen.", {
      ref: z.string(), text: z.string().max(2000),
    }, guard(async (a: { ref: string; text: string }) => b().type(sid, a.ref, a.text))),

    tool("web_select", "Browser: Option in einer Auswahl wählen (Datum, Uhrzeit, Größe, Tarif).", {
      ref: z.string(), option: z.string(),
    }, guard(async (a: { ref: string; option: string }) => b().select(sid, a.ref, a.option))),

    tool("web_login", "Browser: mit dem hinterlegten Zugang anmelden. Benutzerfeld und Passwortfeld (Kennungen) angeben – die Daten füllt der Tresor ein, du siehst sie nicht.", {
      user_ref: z.string(), password_ref: z.string(),
    }, guard(async (a: { user_ref: string; password_ref: string }) => b().login(sid, a.user_ref, a.password_ref))),

    tool("web_logins", "Für welche Websites ein Zugang hinterlegt ist.", {}, guard(async () => {
      const l = ctx.shopVault?.list(u) ?? [];
      return l.length ? JSON.stringify(l) : "Keine Zugänge hinterlegt (App → Einstellungen → Zugänge für Websites).";
    })),

    tool("web_ready", "Browser: Du bist auf der letzten Seite vor dem verbindlichen Schritt (Bestellübersicht, Buchungs-/Kündigungs-/Formularzusammenfassung). Sentinel prüft den Knopf (und bei Kosten den Betrag) und legt es dem Nutzer zur Freigabe vor; danach drückt der Hausgeist den Knopf selbst und meldet die Bestätigung. Bei Käufen items und total_euro angeben.", {
      ref: z.string().describe("Kennung des Kauf-/Absende-Knopfs"),
      title: z.string().describe("Was passiert, kurz – z. B. „Kündigung Fitnessstudio zum 31.03.“ oder „Otto: Kaffeemühle“"),
      details: z.string().describe("Was abgeschickt wird: wichtigste Angaben aus dem Formular, Termin, Frist, Lieferadresse, Zahlart"),
      total_euro: z.number().positive().optional().describe("Betrag laut Seite, wenn es etwas kostet (Pflicht bei Käufen)"),
      items: z.array(z.object({ name: z.string(), quantity: z.number().int().positive(), price_euro: z.number().nonnegative(), url: z.string().url().optional() })).optional().describe("Bei Käufen: Artikel"),
    }, guard(async (a: { ref: string; title: string; details: string; total_euro?: number; items?: { name: string; quantity: number; price_euro: number; url?: string }[] }) => {
      const c = await b().prepare(sid, a.ref, a.total_euro != null ? Math.round(a.total_euro * 100) : null);
      if (c.purchase) {
        if (!a.items?.length) throw new SentinelStop("Kauf: items angeben.");
        const items = a.items.map((i) => ({ name: i.name, quantity: i.quantity, price_cents: Math.round(i.price_euro * 100), url: i.url ?? null }));
        const summary = `${a.title} – ${formatEuro(c.total_cents!)} (Hausgeist bestellt selbst)`;
        const r = await ctx.actions.request("order", { shop: c.domain, items, total_cents: c.total_cents!, note: a.details, checkout_id: c.id, checkout_url: c.url },
          { agent, summary, requestedBy: ctx.user, origin: ctx.origin });
        return JSON.stringify({ status: "Freigabe angefragt", gesamt: formatEuro(c.total_cents!), an: r.approvers });
      }
      const summary = `${a.title}${c.total_cents ? ` – ${formatEuro(c.total_cents)}` : ""}: „${c.buy_text}“ auf ${c.domain}. ${a.details}`.slice(0, 600);
      const r = await ctx.actions.request("booking", {
        title: a.title, checkin: "", checkout: "", guests: "", total_cents: c.total_cents,
        options: [{ provider: c.domain, url: c.url }], checkout_id: c.id, details: a.details, button: c.buy_text,
      }, { agent, summary, requestedBy: ctx.user, origin: ctx.origin });
      return JSON.stringify({ status: "Freigabe angefragt", knopf: c.buy_text, an: r.approvers });
    })),

    tool("web_close", "Browser schließen (spart Leistung).", {}, guard(async () => { await ctx.shopBrowser?.closeTab(sid); return "geschlossen"; })),
  ];
}
