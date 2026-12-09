import type { HomeAssistant } from "../adapters/homeassistant.js";
import { formatEuro } from "./checks.js";
import { listUsers } from "./db.js";
import { sender } from "./agent-names.js";
import { isoDay } from "./time.js";
import { readOffers, type PriceWatch } from "./price-service.js";
import { logger } from "./log.js";

const log = logger("preise");

/**
 * Einmal am Morgen: beobachtete Produkte bei allen hinterlegten Shops lesen, Verlauf speichern und
 * nur melden, wenn es sich lohnt – Zielpreis erreicht oder echter Tiefpreis (≥ 5 % unter dem Tiefstwert
 * der letzten 90 Tage, nach mindestens einer Woche Verlauf).
 */
export function startPriceWatch(pw: PriceWatch, ha: HomeAssistant): void {
  let lastDay = "";
  const run = async () => {
    const hour = Number(new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Berlin", hour: "2-digit", hourCycle: "h23" }).format(new Date()));
    const today = isoDay(new Date());
    if (hour < 7 || hour > 21 || lastDay === today || !pw.all().length) return;
    lastDay = today;
    const users = new Map((await listUsers()).map((u) => [u.id, u]));
    for (const w of pw.all()) {
      try {
        const low = pw.lowBefore(w);
        const days = new Set(w.history.map((h) => h.date)).size;
        const offers = await readOffers(w.urls);
        pw.record(w, offers);
        const ok = offers.filter((o) => o.price_cents != null && o.available !== false)
          .map((o) => ({ ...o, total: o.price_cents! + (o.shipping_cents ?? 0) })).sort((a, b) => a.total - b.total);
        const best = ok[0];
        if (!best) continue;
        const already = w.last_alert && best.total >= w.last_alert.cents;
        const hitTarget = w.target_cents != null && best.total <= w.target_cents;
        const realLow = low != null && days >= 7 && best.total <= low * 0.95;
        if ((!hitTarget && !realLow) || already) continue;
        const u = users.get(w.user_id);
        if (!u?.notify_service) continue;
        const why = hitTarget ? `Zielpreis ${formatEuro(w.target_cents!)} erreicht` : `Tiefpreis – bisher mindestens ${formatEuro(low!)} in den letzten 90 Tagen`;
        const others = ok.slice(1, 3).map((o) => `${o.shop} ${formatEuro(o.total)}`).join(", ");
        await ha.notify(u.notify_service, sender("shopping", `Für dich zu tun · Preis ${w.name}`),
          `${w.name}: jetzt ${formatEuro(best.total)} bei ${best.shop} (${why}).${others ? ` Sonst: ${others}.` : ""} Soll ich bestellen oder dir den Link schicken?`);
        pw.setAlert(w, best.total);
      } catch (e) {
        log.warn(`Preisprüfung ${w.name}: ${e instanceof Error ? e.message : e}`);
      }
    }
  };
  setInterval(() => void run(), 30 * 60_000);
  setTimeout(() => void run(), 8 * 60_000);
}
