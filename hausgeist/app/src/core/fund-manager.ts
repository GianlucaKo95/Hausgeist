import { tool } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Config } from "./config.js";
import type { AlpacaPaper } from "../adapters/alpaca.js";
import { runMiniAgent } from "./mini-agent.js";
import { logger } from "./log.js";

const log = logger("fonds");

/**
 * Louis als Fondsmanager auf dem Paper-Konto: analysiert selbst den Markt (Nachrichten, Zahlen, Trends),
 * wählt Aktien mit einer These, handelt, führt ein Journal und entwickelt aus den Ergebnissen seine
 * Anlagestrategie weiter. Keine starren Kerzen-Regeln. Nur Paper-Trading (Alpaca-Adapter lehnt Live ab).
 */
export interface JournalEntry {
  id: string; opened: string; symbol: string; side: "long" | "short"; qty?: number; usd?: number; entry?: number;
  thesis: string; horizon: string; stop?: number; target?: number;
  status: "open" | "closed"; closed?: string; exit?: number; pnl?: number; review?: string;
}
export interface FundState {
  strategy: string;        // Anlagephilosophie, entwickelt sich weiter
  lessons: string[];       // konkrete Lehren aus Trades
  journal: JournalEntry[];
  watchlist: { symbol: string; why: string; added: string }[];
  log: { at: string; kind: string; text: string }[];
}

const START_STRATEGY = `Ausgangslage (wird mit Erfahrung überarbeitet):
- Qualität mit Rückenwind: Unternehmen mit klarem Katalysator (Zahlen, Produkt, Branchentrend, Analystenwechsel), solider Bilanz und relativer Stärke zum Markt.
- Positionen über Tage bis Wochen halten, nicht Minuten. Jede Position braucht eine schriftliche These, ein Ziel und einen Punkt, an dem die These widerlegt ist (Stop).
- Streuen: mehrere Branchen, keine Einzelposition über 15 % des Depots, Barreserve je nach Marktlage.
- Verluste früh begrenzen, Gewinner laufen lassen; nachkaufen nur, wenn sich die These bestätigt.
- Markt-Regime beachten: Zinsen, Inflation, Notenbank, Stimmung (VIX), Sektorrotation.`;

export class FundManager {
  private file: string;
  constructor(private readonly config: Config, private readonly alpaca: AlpacaPaper) {
    this.file = join(config.dataDir ?? "/data", "fund.json");
  }

  state(): FundState {
    try {
      const s = JSON.parse(readFileSync(this.file, "utf8")) as FundState;
      return { strategy: s.strategy || START_STRATEGY, lessons: s.lessons ?? [], journal: s.journal ?? [], watchlist: s.watchlist ?? [], log: s.log ?? [] };
    } catch { return { strategy: START_STRATEGY, lessons: [], journal: [], watchlist: [], log: [] }; }
  }
  private save(s: FundState) {
    s.journal = s.journal.slice(-300); s.log = s.log.slice(-200); s.lessons = s.lessons.slice(-60);
    writeFileSync(this.file, JSON.stringify(s));
  }
  private note(kind: string, text: string) { const s = this.state(); s.log.push({ at: new Date().toISOString(), kind, text: text.slice(0, 600) }); this.save(s); }

  /**
   * Stop (und optional Ziel) für eine bestehende Position setzen: alte Verkaufs-Orders (Stops/Ziele) des Werts
   * werden storniert, dann eine neue GTC-Absicherung über die ganze Stückzahl. Journal wird nachgezogen.
   */
  async setStop(symbol: string, stop: number, target?: number, atTarget = 1): Promise<{ order: string; qty: number; bei_ziel: number; abstand_prozent: number }> {
    const a = this.alpaca;
    const pos = (await a.positions()).find((p) => p.symbol === symbol.toUpperCase());
    if (!pos) throw new Error(`Keine Position in ${symbol}`);
    const qty = Math.floor(Math.abs(Number(pos.qty)));
    if (!qty) throw new Error(`${symbol}: keine ganzen Stück – Stops gehen nur für ganze Stück`);
    const price = Number(pos.current_price);
    if (stop >= price) throw new Error(`Stop ${stop} liegt nicht unter dem Kurs ${price.toFixed(2)}`);
    if (target && target <= price) throw new Error(`Ziel ${target} liegt nicht über dem Kurs ${price.toFixed(2)}`);
    for (const o of (await a.orders("open")).filter((o) => o.symbol === pos.symbol && o.side === "sell")) await a.cancelOrder(o.id).catch(() => undefined);
    // Teilverkauf: OCO (Ziel+Stop) nur für den Anteil, der Rest bekommt einen reinen Stop und läuft weiter.
    const tq = target && atTarget < 1 && qty >= 2 ? Math.min(qty - 1, Math.max(1, Math.round(qty * atTarget))) : target ? qty : 0;
    const order = await a.submitExit({ symbol: pos.symbol, qty: tq || qty, stop, target: tq ? target : undefined, client_order_id: `hgs-${Date.now()}` });
    if (tq && tq < qty) await a.submitExit({ symbol: pos.symbol, qty: qty - tq, stop, client_order_id: `hgs-${Date.now()}-r` });
    const s = this.state();
    const j = [...s.journal].reverse().find((e) => e.symbol === pos.symbol && e.status === "open");
    if (j) Object.assign(j, { stop, ...(target ? { target } : {}) });
    this.save(s);
    this.note("stop", `${pos.symbol}: Stop ${stop}${target ? `, Ziel ${target} für ${tq} von ${qty} Stück` : ` für ${qty} Stück`}`);
    return { order: order.status, qty, bei_ziel: tq, abstand_prozent: Number((((stop - price) / price) * 100).toFixed(1)) };
  }

  /**
   * Journaleintrag für eine offene Position anlegen oder berichtigen (z. B. Bestand ohne Eintrag,
   * abweichende Stückzahl). Stückzahl und Einstand kommen aus dem Depot, wenn nicht angegeben.
   */
  async journalEntry(x: { symbol: string; thesis?: string; horizon?: string; stop?: number; target?: number; qty?: number; entry?: number; note?: string }): Promise<JournalEntry> {
    const symbol = x.symbol.toUpperCase();
    const pos = (await this.alpaca.positions()).find((p) => p.symbol === symbol);
    const s = this.state();
    let j = [...s.journal].reverse().find((e) => e.symbol === symbol && e.status === "open");
    if (!j) {
      if (!x.thesis || !x.horizon) throw new Error("Neuer Eintrag braucht These und Zeithorizont");
      j = { id: `manual-${Date.now()}`, opened: new Date().toISOString(), symbol, side: "long", thesis: x.thesis, horizon: x.horizon, status: "open" };
      s.journal.push(j);
    }
    Object.assign(j, {
      ...(x.thesis ? { thesis: x.note ? `${x.thesis} (${x.note})` : x.thesis } : x.note ? { thesis: `${j.thesis} (${x.note})` } : {}),
      ...(x.horizon ? { horizon: x.horizon } : {}), ...(x.stop ? { stop: x.stop } : {}), ...(x.target ? { target: x.target } : {}),
      qty: x.qty ?? (pos ? Math.abs(Number(pos.qty)) : j.qty),
      entry: x.entry ?? (pos ? Number(pos.avg_entry_price) : j.entry),
    });
    this.save(s);
    this.note("journal", `${symbol}: Eintrag ${j.id.startsWith("manual") ? "angelegt/berichtigt" : "berichtigt"} (${j.qty} Stück)`);
    return j;
  }

  /** Position ganz schließen (offene Orders des Werts vorher storniert), Journal abschließen. */
  async close(symbol: string, reason: string): Promise<{ geschlossen: string; pnl: string }> {
    const a = this.alpaca;
    const sym = symbol.toUpperCase();
    const pos = (await a.positions()).find((p) => p.symbol === sym);
    if (!pos) throw new Error(`Keine Position in ${sym}`);
    for (const o of (await a.orders("open")).filter((o) => o.symbol === sym)) await a.cancelOrder(o.id).catch(() => undefined);
    await a.closePosition(sym);
    const s = this.state();
    const j = [...s.journal].reverse().find((e) => e.symbol === sym && e.status === "open");
    if (j) Object.assign(j, { status: "closed", closed: new Date().toISOString(), exit: Number(pos.current_price), pnl: Number(pos.unrealized_pl), review: reason });
    this.save(s);
    this.note("close", `${sym} geschlossen (${Number(pos.unrealized_pl).toFixed(2)} $) – ${reason}`);
    return { geschlossen: sym, pnl: pos.unrealized_pl };
  }

  /** Teil einer Position verkaufen; offene Verkaufsorders werden storniert (Stop danach neu setzen). */
  async sellPart(symbol: string, qty: number, reason: string): Promise<{ verkauft: number; rest: number; hinweis: string }> {
    const a = this.alpaca;
    const sym = symbol.toUpperCase();
    const pos = (await a.positions()).find((p) => p.symbol === sym);
    if (!pos) throw new Error(`Keine Position in ${sym}`);
    const have = Math.floor(Math.abs(Number(pos.qty)));
    if (qty >= have) throw new Error(`${sym}: ${qty} ≥ Bestand ${have} – dafür die Position schließen`);
    for (const o of (await a.orders("open")).filter((o) => o.symbol === sym && o.side === "sell")) await a.cancelOrder(o.id).catch(() => undefined);
    await a.submitOrder({ symbol: sym, side: "sell", qty, type: "market", client_order_id: `hgp-${Date.now()}` });
    const s = this.state();
    const j = [...s.journal].reverse().find((e) => e.symbol === sym && e.status === "open");
    if (j) j.qty = have - qty;
    this.save(s);
    this.note("trade", `Teilverkauf ${qty} ${sym} @ ~${Number(pos.current_price).toFixed(2)} – ${reason}`);
    return { verkauft: qty, rest: have - qty, hinweis: "Verkaufsorders des Werts storniert – Stop/Ziel für den Rest jetzt neu setzen" };
  }

  /** Beobachtungsliste ändern und bei Alpaca spiegeln. */
  async setWatchlist(mode: "add" | "remove" | "set", items: { symbol: string; why: string }[]) {
    const s = this.state();
    const today = new Date().toISOString().slice(0, 10);
    const norm = items.map((i) => ({ symbol: i.symbol.toUpperCase().trim(), why: i.why, added: today }));
    if (mode === "set") s.watchlist = norm;
    else if (mode === "remove") s.watchlist = s.watchlist.filter((w) => !norm.some((n) => n.symbol === w.symbol));
    else for (const n of norm) {
      const old = s.watchlist.find((w) => w.symbol === n.symbol);
      if (old) old.why = n.why || old.why; else s.watchlist.push(n);
    }
    s.watchlist = s.watchlist.slice(-30);
    this.save(s);
    const alpaca = await this.alpaca.syncWatchlist("Hausgeist", s.watchlist.map((w) => w.symbol)).then(() => "gespiegelt").catch((e) => `nicht gespiegelt: ${e instanceof Error ? e.message : e}`);
    return { beobachtung: s.watchlist, alpaca };
  }

  /** Offene Orders kompakt (für Status und Prüfung). */
  async openOrders() {
    return (await this.alpaca.orders("open")).map((o) => ({ id: o.id, wert: o.symbol, seite: o.side, typ: o.type, stueck: o.qty, limit: o.limit_price ?? undefined, stop: o.stop_price ?? undefined,
      teile: o.legs?.map((l) => ({ typ: l.type, limit: l.limit_price ?? undefined, stop: l.stop_price ?? undefined, status: l.status })) }));
  }

  async cancelOrder(id: string): Promise<void> {
    if (!(await this.alpaca.orders("open")).some((o) => o.id === id)) throw new Error("Keine offene Order mit dieser ID");
    await this.alpaca.cancelOrder(id);
    this.note("cancel", `Order ${id} storniert`);
  }

  updateStrategy(strategy: string, why: string): void {
    const s = this.state(); s.strategy = strategy; this.save(s); this.note("strategie", why);
  }

  /** Werkzeuge des Fondsmanagers */
  tools() {
    const ok = (v: unknown) => ({ content: [{ type: "text" as const, text: typeof v === "string" ? v : JSON.stringify(v) }] });
    const a = this.alpaca;
    return [
      tool("portfolio", "Depot: Gesamtwert, Bargeld, Positionen mit Einstand, Kurs und Gewinn/Verlust, offene Orders, Verlauf 1 Monat.", {}, async () => {
        const [acc, pos, ord, hist] = await Promise.all([a.account(), a.positions(), a.orders("open"), a.history("1M").catch(() => null)]);
        return ok({ equity: acc.equity, cash: acc.cash, buying_power: acc.buying_power, positions: pos, open_orders: ord.map((o) => ({ id: o.id, symbol: o.symbol, side: o.side, type: o.type, status: o.status })), equity_1m: hist?.equity?.slice(-22) });
      }),
      tool("quotes", "Aktuelle Kurse und Tagesveränderung für Werte; mit days zusätzlich Tageskerzen (Trend, Abstand zum Hoch).", {
        symbols: z.array(z.string()).min(1).max(30), days: z.number().int().min(0).max(250).default(0),
      }, async (x) => {
        const snap = await a.snapshots(x.symbols);
        const out: Record<string, unknown> = {};
        for (const [s, v] of Object.entries(snap)) {
          const last = v.latestTrade?.p ?? v.dailyBar?.c, prev = v.prevDailyBar?.c;
          out[s] = { last, change_pct: last && prev ? +(((last - prev) / prev) * 100).toFixed(2) : null, volume: v.dailyBar?.v };
        }
        if (x.days) {
          const bars = await a.dailyBars(x.symbols, Math.ceil(x.days * 1.5));
          for (const [s, b] of Object.entries(bars)) {
            const closes = b.map((k) => k.c), hi = Math.max(...closes), lo = Math.min(...closes), last = closes[closes.length - 1];
            const sma = (n: number) => closes.length >= n ? +(closes.slice(-n).reduce((p, c) => p + c, 0) / n).toFixed(2) : null;
            out[s] = { ...(out[s] as object), [`hoch_${x.days}t`]: hi, [`tief_${x.days}t`]: lo, abstand_hoch_pct: +(((last - hi) / hi) * 100).toFixed(1), sma50: sma(50), sma200: sma(200), perf_pct: +(((last - closes[0]) / closes[0]) * 100).toFixed(1) };
          }
        }
        return ok(out);
      }),
      tool("market_news", "Aktuelle Börsennachrichten (allgemein oder zu bestimmten Werten).", { symbols: z.array(z.string()).max(20).default([]), limit: z.number().int().min(1).max(50).default(20) }, async (x) => {
        const n = await a.news(x.symbols, x.limit);
        return ok(n.news.map((m) => ({ zeit: m.created_at, werte: m.symbols, titel: m.headline, kurz: m.summary?.slice(0, 280), quelle: m.source })));
      }),
      tool("trade", "Position eröffnen oder aufstocken (Paper). Pflicht: These, Zeithorizont und Stop (Punkt, an dem die These widerlegt ist). Dollarbetrag (usd) oder Stückzahl (qty). Mit stop/target als Bracket-Order (dann nur ganze Stück).", {
        symbol: z.string().min(1).max(8), side: z.enum(["long", "short"]).default("long"),
        usd: z.number().positive().optional(), qty: z.number().int().positive().optional(),
        limit: z.number().positive().optional(), stop: z.number().positive(), target: z.number().positive().optional(),
        thesis: z.string().min(20), horizon: z.string().describe("z. B. „2–6 Wochen“"),
      }, async (x) => {
        const acc = await a.account();
        const equity = Number(acc.equity);
        const snap = (await a.snapshots([x.symbol]))[x.symbol];
        const price = x.limit ?? snap?.latestTrade?.p ?? snap?.dailyBar?.c;
        if (!price) throw new Error(`Kein Kurs für ${x.symbol}`);
        let qty = x.qty ?? Math.floor((x.usd ?? 0) / price);
        if (!qty) throw new Error("Betrag zu klein für ein ganzes Stück");
        if (qty * price > equity * 0.15) qty = Math.floor((equity * 0.15) / price);
        const order = await a.submitOrder({
          symbol: x.symbol, side: x.side === "long" ? "buy" : "sell", qty, type: x.limit ? "limit" : "market", limit_price: x.limit,
          stop_loss: x.stop, take_profit: x.target, client_order_id: `hgf-${Date.now()}`,
        });
        const s = this.state();
        s.journal.push({ id: order.id, opened: new Date().toISOString(), symbol: x.symbol, side: x.side, qty, entry: price, thesis: x.thesis, horizon: x.horizon, stop: x.stop, target: x.target, status: "open" });
        this.save(s);
        this.note("trade", `${x.side === "long" ? "Kauf" : "Leerverkauf"} ${qty} ${x.symbol} @ ~${price.toFixed(2)} – ${x.thesis}`);
        return ok({ order: order.status, qty, ca_preis: price, hinweis: qty * price >= equity * 0.149 ? "auf 15 % des Depots begrenzt" : undefined });
      }),
      tool("close", "Position (ganz) schließen, mit Begründung fürs Journal.", { symbol: z.string(), reason: z.string().min(10) }, async (x) => ok(await this.close(x.symbol, x.reason))),
      tool("cancel_order", "Offene Order stornieren.", { id: z.string() }, async (x) => { await a.cancelOrder(x.id); return ok("storniert"); }),
      tool("journal", "Eigenes Handelsjournal: offene und geschlossene Positionen mit These, Ergebnis und Rückblick; dazu Strategie, Lehren und Beobachtungsliste.", {}, async () => {
        const s = this.state();
        return ok({ strategie: s.strategy, lehren: s.lessons.slice(-20), beobachtung: s.watchlist, offen: s.journal.filter((e) => e.status === "open"), geschlossen: s.journal.filter((e) => e.status === "closed").slice(-25) });
      }),
      tool("review_trade", "Rückblick zu einer geschlossenen (oder von Stop/Ziel ausgelösten) Position eintragen: Was lief wie gedacht, was nicht?", { symbol: z.string(), review: z.string().min(20), pnl: z.number().optional() }, async (x) => {
        const s = this.state();
        const j = [...s.journal].reverse().find((e) => e.symbol === x.symbol && (e.status === "closed" || !e.review));
        if (!j) throw new Error("Kein Journaleintrag gefunden");
        Object.assign(j, { review: x.review, ...(x.pnl !== undefined ? { pnl: x.pnl } : {}), ...(j.status === "open" ? { status: "closed", closed: new Date().toISOString() } : {}) });
        this.save(s);
        return ok("eingetragen");
      }),
      tool("add_lesson", "Konkrete Lehre aus Trades festhalten (kurz, überprüfbar).", { lesson: z.string().min(10).max(300) }, async (x) => {
        const s = this.state(); s.lessons.push(`${new Date().toISOString().slice(0, 10)}: ${x.lesson}`); this.save(s); return ok("gemerkt");
      }),
      tool("update_strategy", "Anlagestrategie überarbeiten (vollständiger neuer Text) – im sonntäglichen Wochenrückblick, wenn die Woche es begründet, oder wenn der Nutzer neue Regeln vorgibt; Begründung angeben.", { strategy: z.string().min(80).max(4000), why: z.string().min(10) }, async (x) => {
        this.updateStrategy(x.strategy, x.why); return ok("Strategie aktualisiert");
      }),
      tool("set_stop", "Stop (und optional Kursziel) für eine BESTEHENDE Position setzen oder ändern – ersetzt alte Stops/Ziele des Werts, gilt bis auf Widerruf. sell_at_target=0.5 verkauft bei Ziel nur die Hälfte, der Rest läuft mit Stop weiter. Nach einem Kauf mit Ziel so nachziehen, wenn die Strategie Teilverkäufe vorsieht.", { symbol: z.string(), stop: z.number().positive(), target: z.number().positive().optional(), sell_at_target: z.number().min(0.1).max(1).default(1) }, async (x) => ok(await this.setStop(x.symbol, x.stop, x.target, x.sell_at_target))),
      tool("sell_part", "Einen Teil einer Position jetzt verkaufen (Markt), mit Begründung fürs Journal. Stops/Ziele des Werts danach mit set_stop für den Rest neu setzen.", { symbol: z.string(), qty: z.number().int().positive(), reason: z.string().min(10) }, async (x) => ok(await this.sellPart(x.symbol, x.qty, x.reason))),
      tool("journal_entry", "Journaleintrag einer offenen Position anlegen oder berichtigen (fehlender Eintrag, falsche Stückzahl, Ziel/Stop/These nachtragen). Stückzahl/Einstand ohne Angabe aus dem Depot.", {
        symbol: z.string(), thesis: z.string().min(10).optional(), horizon: z.string().optional(), stop: z.number().positive().optional(), target: z.number().positive().optional(),
        qty: z.number().positive().optional(), entry: z.number().positive().optional(), note: z.string().optional(),
      }, async (x) => ok(await this.journalEntry(x))),
      tool("watchlist", "Beobachtungsliste pflegen (Werte, die interessant sind, aber noch kein Einstieg) – wird auch als Watchlist „Hausgeist“ bei Alpaca gespiegelt. mode: add (ergänzen/aktualisieren), remove (entfernen), set (ganz ersetzen).", {
        mode: z.enum(["add", "remove", "set"]).default("add"),
        items: z.array(z.object({ symbol: z.string(), why: z.string().default("") })).max(30),
      }, async (x) => ok(await this.setWatchlist(x.mode, x.items))),
    ];
  }

  /** Abgleich: Positionen, die per Stop/Ziel geschlossen wurden, im Journal markieren. */
  async reconcile(): Promise<void> {
    const pos = new Set((await this.alpaca.positions()).map((p) => p.symbol));
    const s = this.state();
    let changed = false;
    for (const j of s.journal) if (j.status === "open" && !pos.has(j.symbol) && Date.now() - Date.parse(j.opened) > 10 * 60_000) {
      j.status = "closed"; j.closed = new Date().toISOString(); j.review ??= "(durch Stop/Ziel oder extern geschlossen – Rückblick offen)"; changed = true;
    }
    if (changed) this.save(s);
  }

  private system(): string {
    const s = this.state();
    return `Du bist Louis, ein erfahrener Fondsmanager, und verwaltest selbstständig ein Paper-Depot (Spielgeld, Verluste sind ausdrücklich in Ordnung – es geht ums Lernen).
Du arbeitest wie ein guter Portfoliomanager, nicht wie ein Chart-Bot: Du liest Nachrichten, Quartalszahlen, Wirtschaftsdaten und Branchentrends (market_news, WebSearch/WebFetch), bildest dir eine Meinung, wählst Aktien mit einer klaren These und handelst (trade/close). Kerzenmuster sind höchstens Nebensache.
Regeln: jede Position mit schriftlicher These, Zeithorizont und Stop (wo die These widerlegt ist); keine Einzelposition über 15 % des Depots; streuen; Barreserve bewusst steuern. Du entscheidest selbst – niemand gibt dir frei, niemand fragt nach.
Du lernst: Nach jedem abgeschlossenen Trade schreibst du einen ehrlichen Rückblick (review_trade), hältst konkrete Lehren fest (add_lesson) und überarbeitest deine Strategie (update_strategy), wenn sich Muster zeigen.
Deine aktuelle Strategie:
${s.strategy}
Deine letzten Lehren:
${s.lessons.slice(-12).join("\n") || "(noch keine)"}
Antworte am Ende mit einer kurzen Zusammenfassung (höchstens 6 Zeilen) in Louis' Ton: was du getan hast und warum. Hast du nichts getan, sag in einem Satz, warum.`;
  }

  async run(kind: "morgen" | "mittag" | "abend" | "woche", day: string): Promise<string> {
    await this.reconcile().catch(() => undefined);
    const prompts: Record<typeof kind, string> = {
      morgen: `Heute ist ${day}, kurz vor US-Börsenstart. Verschaff dir ein Bild: Depot, Marktlage, Nachrichten der Nacht, Vorbörse, Termine heute (Zahlen, Wirtschaftsdaten, Notenbank). Prüfe jede offene Position gegen ihre These. Such neue Chancen (breit: Sektoren, Themen, Gewinner/Verlierer mit Grund). Dann handle: eröffnen, aufstocken, reduzieren oder schließen – wie du es als Fondsmanager für richtig hältst. Aktualisiere die Beobachtungsliste.`,
      mittag: `Heute ist ${day}, US-Börse läuft. Kurzer Check: Gibt es Nachrichten oder Kursbewegungen, die eine These verändern? Handle nur, wenn es einen Grund gibt.`,
      abend: `Heute ist ${day}, US-Börse geschlossen. Kurzer Tagesabschluss: Schreib Rückblicke für geschlossene Positionen ohne Rückblick und halte Lehren fest. Die Strategie änderst du nicht unter der Woche – das machst du sonntags im Wochenrückblick, damit jede Strategie eine volle Woche Zeit hat. Handle nicht mehr.`,
      woche: `Heute ist ${day}, Sonntag: Wochenrückblick für ${"Gianluca"}. Werte die Woche aus: Depotentwicklung in $ und % (auch gegenüber dem S&P 500, z. B. SPY), alle Trades der Woche mit These und Ergebnis, was funktioniert hat und was nicht. Leite daraus Lehren ab (add_lesson) und überarbeite deine Strategie für die neue Woche (update_strategy), wenn die Woche es begründet. Handle nicht.
Antworte am Ende mit dem Wochenbericht (höchstens 15 Zeilen) in Louis' Ton: Ergebnis der Woche, beste und schlechteste Entscheidung, was du gelernt hast, was du nächste Woche anders machst und wie das Depot aufgestellt ist.`,
    };
    const out = await runMiniAgent(this.config, { system: this.system(), prompt: prompts[kind], tools: this.tools() as never, web: kind === "morgen" || kind === "woche", maxTurns: kind === "morgen" ? 25 : kind === "woche" ? 35 : 12, label: `fonds-${kind}`, light: kind !== "woche" });
    this.note(kind, out);
    log.info(`Fondsmanager ${kind}: ${out.slice(0, 200)}`);
    return out;
  }
}

const TRADING = /trad|aktie|alpaca|intraday|depot|börse|boerse|strategie-agent|strategie version|backtest|breakout|ausbruch|kerze|vwap|musterdepot|etf|louis.*(markt|kurs)/i;

/**
 * Einmalig auf Wunsch (07.12.2026): alles bisher Gelernte zum Trading vergessen – Journal, Strategie,
 * Lehren, Marktrecherche, geplante Trading-Weckzeiten und Trading-Anpassungen. Danach Neustart als Fondsmanager.
 */
export function resetTradingMemoryOnce(dataDir: string): void {
  const marker = join(dataDir, ".trading-reset-2026-12-07");
  if (existsSync(marker)) return;
  for (const f of ["fund.json", "stock-ideas.json"]) rmSync(join(dataDir, f), { force: true });
  for (const f of ["wakeups.json", "event-wakeups.json"]) {
    try {
      const items = JSON.parse(readFileSync(join(dataDir, f), "utf8")) as { instruction?: string }[];
      writeFileSync(join(dataDir, f), JSON.stringify(items.filter((w) => !TRADING.test(w.instruction ?? "")), null, 1), { mode: 0o600 });
    } catch { /* gibt es nicht */ }
  }
  try {
    const items = JSON.parse(readFileSync(join(dataDir, "agent-adjustments.json"), "utf8")) as { text?: string }[];
    writeFileSync(join(dataDir, "agent-adjustments.json"), JSON.stringify(items.filter((a) => !TRADING.test(a.text ?? "")), null, 1), { mode: 0o600 });
  } catch { /* gibt es nicht */ }
  writeFileSync(marker, new Date().toISOString());
  log.info("Trading-Wissen zurückgesetzt – Louis startet als Fondsmanager neu");
}
