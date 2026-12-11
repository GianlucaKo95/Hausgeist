import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isoDay } from "./time.js";

/**
 * Bestellungen, Rücksendungen und Erstattungen (Katrina). Gefüllt aus Mails (Bestell-, Retouren-,
 * Erstattungsbestätigungen) und aus dem Chat. Ziel: keine Rückgabefrist verpassen, kein Geld vergessen.
 */
export type OrderStatus = "freigegeben" | "bestellt" | "rueckgabe_geplant" | "zurueckgeschickt" | "erstattet" | "behalten";

export interface Order {
  id: string;
  user_id: string;
  shop: string;
  items: string;
  amount_cents: number | null;
  order_date: string;          // JJJJ-MM-TT
  return_by: string | null;    // Ende der Rückgabefrist
  status: OrderStatus;
  returned_at?: string | null;
  refund_cents?: number | null;
  refunded_at?: string | null;
  note?: string;
  updated: number;
}

const id = () => Math.random().toString(36).slice(2, 10);
const key = (s: string) => s.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]/g, "");
const addDays = (d: string, n: number) => { const x = new Date(`${d}T12:00:00Z`); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); };

/** Übliche Rückgabefristen, sonst 14 Tage Widerruf. */
export function defaultReturnDays(shop: string): number {
  const s = key(shop);
  if (/amazon|zalando|aboutyou|ikea/.test(s)) return 30;
  if (/otto|mediamarkt|saturn|hm|zara/.test(s)) return 30;
  return 14;
}

export class Orders {
  private file: string;
  private list: Order[];

  constructor(dataDir: string) {
    this.file = join(dataDir, "orders.json");
    try { this.list = JSON.parse(readFileSync(this.file, "utf8")); } catch { this.list = []; }
  }

  private save() {
    // Abgeschlossenes nach einem Jahr vergessen
    const cut = Date.now() - 365 * 86_400_000;
    this.list = this.list.filter((o) => o.updated > cut || !["erstattet", "behalten"].includes(o.status));
    try { writeFileSync(this.file, JSON.stringify(this.list, null, 1)); } catch { /* egal */ }
  }

  all(userId?: string): Order[] { return userId ? this.list.filter((o) => o.user_id === userId) : this.list; }

  find(userId: string, q: { id?: string; shop?: string; amount_cents?: number | null; items?: string }): Order | undefined {
    const mine = this.list.filter((o) => o.user_id === userId);
    if (q.id) return mine.find((o) => o.id === q.id);
    const shop = q.shop ? key(q.shop) : "";
    const cand = mine.filter((o) => !shop || key(o.shop).includes(shop) || shop.includes(key(o.shop)))
      .filter((o) => !q.items || key(o.items).includes(key(q.items).slice(0, 12)) || key(q.items).includes(key(o.items).slice(0, 12)));
    const byAmount = q.amount_cents ? cand.filter((o) => o.amount_cents === q.amount_cents) : [];
    return (byAmount.length ? byAmount : cand).sort((a, b) => b.order_date.localeCompare(a.order_date))[0];
  }

  /** Freigegebener Warenkorb – im Shop noch abzuschließen. Wird zur Bestellung, sobald die Bestätigung kommt. */
  approve(userId: string, a: { shop: string; items: string; amount_cents: number }): Order {
    const today = isoDay(new Date());
    const o: Order = { id: id(), user_id: userId, shop: a.shop.trim(), items: a.items.slice(0, 200), amount_cents: a.amount_cents, order_date: today, return_by: null, status: "freigegeben", updated: Date.now() };
    this.list.push(o);
    this.save();
    return o;
  }

  /** Freigegebene Warenkörbe, die seit `days` Tagen ohne Bestellbestätigung sind. */
  approvedWithoutConfirmation(days: number, today = isoDay(new Date())): Order[] {
    return this.list.filter((o) => o.status === "freigegeben" && addDays(o.order_date, days) === today);
  }

  addOrder(userId: string, a: { shop: string; items: string; amount_cents?: number | null; order_date?: string | null; return_days?: number | null }): { order: Order; isNew: boolean } {
    const date = a.order_date || isoDay(new Date());
    // Bestätigung zu einem freigegebenen Warenkorb (gleicher Shop, letzte 14 Tage) → daraus wird die Bestellung
    const approved = this.list.filter((o) => o.user_id === userId && o.status === "freigegeben" && addDays(o.order_date, 14) >= date
      && (key(o.shop).includes(key(a.shop)) || key(a.shop).includes(key(o.shop))))
      .sort((x, y) => Math.abs((x.amount_cents ?? 0) - (a.amount_cents ?? 0)) - Math.abs((y.amount_cents ?? 0) - (a.amount_cents ?? 0)))[0];
    if (approved) {
      Object.assign(approved, {
        status: "bestellt", order_date: date, amount_cents: a.amount_cents ?? approved.amount_cents, items: a.items.trim() ? a.items.trim().slice(0, 200) : approved.items,
        return_by: addDays(date, 3 + (a.return_days ?? defaultReturnDays(a.shop))), updated: Date.now(),
      });
      this.save();
      return { order: approved, isNew: false };
    }
    const dup = this.list.find((o) => o.user_id === userId && key(o.shop) === key(a.shop) && o.order_date === date
      && (o.amount_cents === (a.amount_cents ?? null) || key(o.items) === key(a.items)));
    if (dup) return { order: dup, isNew: false };
    // Frist ab Lieferung – die kennen wir selten, daher Bestelldatum + 3 Tage Versand
    const o: Order = {
      id: id(), user_id: userId, shop: a.shop.trim(), items: a.items.trim().slice(0, 200), amount_cents: a.amount_cents ?? null,
      order_date: date, return_by: addDays(date, 3 + (a.return_days ?? defaultReturnDays(a.shop))), status: "bestellt", updated: Date.now(),
    };
    this.list.push(o);
    this.save();
    return { order: o, isNew: true };
  }

  update(o: Order, patch: Partial<Order>): Order {
    Object.assign(o, patch, { updated: Date.now() });
    this.save();
    return o;
  }

  /** Bestellung entfernen (falsch erkannt oder doppelt). */
  remove(userId: string, id: string): Order | undefined {
    const o = this.list.find((x) => x.user_id === userId && x.id === id);
    if (!o) return undefined;
    this.list = this.list.filter((x) => x !== o);
    this.save();
    return o;
  }

  /** Rücksendung eingetragen (Mail mit Retourenlabel/-bestätigung oder Nutzer sagt es). */
  markReturned(userId: string, a: { shop: string; items?: string; amount_cents?: number | null; date?: string | null }): Order {
    const o = this.find(userId, { shop: a.shop, items: a.items, amount_cents: a.amount_cents });
    const date = a.date || isoDay(new Date());
    if (o) return this.update(o, { status: "zurueckgeschickt", returned_at: date, refund_cents: a.amount_cents ?? o.refund_cents ?? o.amount_cents });
    const { order } = this.addOrder(userId, { shop: a.shop, items: a.items ?? "Rücksendung", amount_cents: a.amount_cents, order_date: date });
    return this.update(order, { status: "zurueckgeschickt", returned_at: date, refund_cents: a.amount_cents ?? null });
  }

  markRefunded(userId: string, a: { shop: string; amount_cents?: number | null; date?: string | null }): Order | undefined {
    const open = this.list.filter((o) => o.user_id === userId && o.status === "zurueckgeschickt"
      && (key(o.shop).includes(key(a.shop)) || key(a.shop).includes(key(o.shop))));
    const o = open.find((x) => a.amount_cents && x.refund_cents === a.amount_cents) ?? open[0];
    if (!o) return undefined;
    return this.update(o, { status: "erstattet", refunded_at: a.date || isoDay(new Date()), refund_cents: a.amount_cents ?? o.refund_cents });
  }

  /** Zurückgeschickt, aber seit `days` Tagen kein Geld. */
  awaitingRefund(days: number, today = isoDay(new Date())): Order[] {
    return this.list.filter((o) => o.status === "zurueckgeschickt" && o.returned_at && addDays(o.returned_at, days) <= today);
  }

  /** Rückgabe geplant, Frist endet in genau `days` Tagen. */
  returnDeadlineIn(days: number, today = isoDay(new Date())): Order[] {
    const t = addDays(today, days);
    return this.list.filter((o) => o.status === "rueckgabe_geplant" && o.return_by === t);
  }
}
