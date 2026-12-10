/**
 * Alpaca – NUR Paper-Trading. Die Live-Adresse ist hier bewusst nicht vorhanden und
 * Live-Schlüssel (beginnen mit „AK“) werden abgelehnt: echte Orders sind ausgeschlossen.
 */
const PAPER = "https://paper-api.alpaca.markets";
const DATA = "https://data.alpaca.markets";

export interface Bar { t: string; o: number; h: number; l: number; c: number; v: number }
export interface AlpacaPosition { symbol: string; qty: string; avg_entry_price: string; current_price: string; unrealized_pl: string; market_value: string }

export class AlpacaPaper {
  constructor(private keys: () => { key_id: string; secret: string }) {}

  get enabled(): boolean { const k = this.keys(); return Boolean(k.key_id && k.secret); }

  private headers(): Record<string, string> {
    const k = this.keys();
    if (!k.key_id || !k.secret) throw new Error("Alpaca-Schlüssel fehlen – in der App unter Verwaltung → Trading eintragen");
    if (!k.key_id.startsWith("PK")) throw new Error("Nur Paper-Schlüssel (beginnen mit PK) sind erlaubt – Live-Handel ist im Hausgeist ausgeschlossen");
    return { "APCA-API-KEY-ID": k.key_id, "APCA-API-SECRET-KEY": k.secret, "Content-Type": "application/json" };
  }

  private async call<T>(base: string, path: string, init: RequestInit = {}): Promise<T> {
    const res = await fetch(`${base}${path}`, { ...init, headers: { ...this.headers(), ...(init.headers ?? {}) }, signal: AbortSignal.timeout(20_000) });
    const text = await res.text();
    if (res.status === 401 || res.status === 403) throw new Error("Alpaca lehnt die Schlüssel ab – Paper-Schlüssel prüfen");
    if (!res.ok) throw new Error(`Alpaca ${res.status}: ${text.slice(0, 200)}`);
    return (text ? JSON.parse(text) : {}) as T;
  }

  clock() { return this.call<{ timestamp: string; is_open: boolean; next_open: string; next_close: string }>(PAPER, "/v2/clock"); }
  account() { return this.call<{ equity: string; last_equity: string; cash: string; buying_power: string; status: string }>(PAPER, "/v2/account"); }
  positions() { return this.call<AlpacaPosition[]>(PAPER, "/v2/positions"); }

  /** Marktorder über einen Dollarbetrag (Bruchstücke erlaubt). */
  buyNotional(symbol: string, usd: number, clientId: string) {
    return this.call<{ id: string; status: string }>(PAPER, "/v2/orders", {
      method: "POST",
      body: JSON.stringify({ symbol, notional: usd.toFixed(2), side: "buy", type: "market", time_in_force: "day", client_order_id: clientId }),
    });
  }
  /** Order mit optionalem Stop-Loss/Gewinnziel (Bracket). Long und Short, ganze Stück. */
  submitOrder(o: { symbol: string; side: "buy" | "sell"; qty?: number; notional?: number; type: "market" | "limit"; limit_price?: number; time_in_force?: "day" | "gtc"; stop_loss?: number; take_profit?: number; client_order_id?: string }) {
    const body: Record<string, unknown> = { symbol: o.symbol, side: o.side, type: o.type, time_in_force: o.time_in_force ?? "day", client_order_id: o.client_order_id };
    if (o.qty) body.qty = String(o.qty); else if (o.notional) body.notional = o.notional.toFixed(2);
    if (o.type === "limit" && o.limit_price) body.limit_price = o.limit_price.toFixed(2);
    if (o.stop_loss || o.take_profit) {
      body.order_class = o.stop_loss && o.take_profit ? "bracket" : "oto";
      if (o.stop_loss) body.stop_loss = { stop_price: o.stop_loss.toFixed(2) };
      if (o.take_profit) body.take_profit = { limit_price: o.take_profit.toFixed(2) };
      body.time_in_force = "gtc";
    }
    return this.call<{ id: string; status: string; symbol: string }>(PAPER, "/v2/orders", { method: "POST", body: JSON.stringify(body) });
  }
  /** Absicherung einer bestehenden Long-Position: Stop (und optional Ziel als OCO), gültig bis auf Widerruf. */
  submitExit(o: { symbol: string; qty: number; stop: number; target?: number; client_order_id?: string }) {
    const body: Record<string, unknown> = o.target
      ? { symbol: o.symbol, side: "sell", qty: String(o.qty), type: "limit", time_in_force: "gtc", order_class: "oco",
          take_profit: { limit_price: o.target.toFixed(2) }, stop_loss: { stop_price: o.stop.toFixed(2) }, client_order_id: o.client_order_id }
      : { symbol: o.symbol, side: "sell", qty: String(o.qty), type: "stop", stop_price: o.stop.toFixed(2), time_in_force: "gtc", client_order_id: o.client_order_id };
    return this.call<{ id: string; status: string; symbol: string }>(PAPER, "/v2/orders", { method: "POST", body: JSON.stringify(body) });
  }
  orders(status: "open" | "closed" | "all" = "open", limit = 50) {
    return this.call<{ id: string; symbol: string; side: string; qty: string | null; notional: string | null; type: string; status: string; filled_avg_price: string | null; submitted_at: string; limit_price?: string | null; stop_price?: string | null; legs?: { id: string; type: string; limit_price?: string | null; stop_price?: string | null; status: string }[] }[]>(PAPER, `/v2/orders?status=${status}&limit=${limit}&nested=true`);
  }
  watchlists() { return this.call<{ id: string; name: string }[]>(PAPER, "/v2/watchlists"); }
  /** Watchlist mit diesem Namen anlegen oder ersetzen. */
  async syncWatchlist(name: string, symbols: string[]) {
    const w = (await this.watchlists()).find((l) => l.name === name);
    const body = JSON.stringify({ name, symbols });
    return w ? this.call<unknown>(PAPER, `/v2/watchlists/${w.id}`, { method: "PUT", body }) : this.call<unknown>(PAPER, "/v2/watchlists", { method: "POST", body });
  }
  cancelOrder(id: string) { return this.call<unknown>(PAPER, `/v2/orders/${encodeURIComponent(id)}`, { method: "DELETE" }); }
  /** Kursbild mehrerer Werte (letzter Kurs, Tagesveränderung, Vortag). */
  snapshots(symbols: string[]) {
    return this.call<Record<string, { latestTrade?: { p: number }; dailyBar?: Bar; prevDailyBar?: Bar }>>(DATA, `/v2/stocks/snapshots?symbols=${encodeURIComponent(symbols.join(","))}&feed=iex`);
  }
  /** Nachrichten (Benzinga über Alpaca) zu Werten oder allgemein. */
  news(symbols: string[] = [], limit = 20) {
    const q = new URLSearchParams({ limit: String(limit), sort: "desc" });
    if (symbols.length) q.set("symbols", symbols.join(","));
    return this.call<{ news: { headline: string; summary: string; symbols: string[]; created_at: string; source: string; url: string }[] }>(DATA, `/v1beta1/news?${q}`);
  }
  /** Tageskerzen der letzten Monate (für Trend, Abstand zu Hochs). */
  async dailyBars(symbols: string[], days = 120): Promise<Record<string, Bar[]>> {
    return this.bars(symbols, new Date(Date.now() - days * 86_400_000).toISOString(), "1Day");
  }
  /** Depotwert-Verlauf */
  history(period = "1M") {
    return this.call<{ timestamp: number[]; equity: number[]; profit_loss_pct: number[] }>(PAPER, `/v2/account/portfolio/history?period=${period}&timeframe=1D`);
  }

  closePosition(symbol: string) { return this.call<{ id: string }>(PAPER, `/v2/positions/${encodeURIComponent(symbol)}`, { method: "DELETE" }); }
  closeAll() { return this.call<unknown>(PAPER, "/v2/positions?cancel_orders=true", { method: "DELETE" }); }

  /** Ausführungen eines Tages (für die Abendauswertung). */
  fills(date: string) {
    return this.call<{ symbol: string; side: string; qty: string; price: string; transaction_time: string; order_id: string }[]>(PAPER, `/v2/account/activities/FILL?date=${date}&direction=asc&page_size=100`);
  }

  /** 1-Minuten-Kerzen (Börse IEX, im Gratis-Tarif in Echtzeit). */
  async bars(symbols: string[], startIso: string, timeframe = "1Min"): Promise<Record<string, Bar[]>> {
    const out: Record<string, Bar[]> = {};
    let token: string | undefined;
    for (let page = 0; page < 20; page++) {
      const q = new URLSearchParams({ symbols: symbols.join(","), timeframe, start: startIso, limit: "10000", feed: "iex", adjustment: "raw" });
      if (token) q.set("page_token", token);
      const r = await this.call<{ bars: Record<string, Bar[]> | null; next_page_token: string | null }>(DATA, `/v2/stocks/bars?${q}`);
      for (const [s, b] of Object.entries(r.bars ?? {})) (out[s] ??= []).push(...b);
      token = r.next_page_token ?? undefined;
      if (!token) break;
    }
    return out;
  }
}
