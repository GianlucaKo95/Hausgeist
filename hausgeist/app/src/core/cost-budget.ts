import { db } from "./db.js";

/**
 * Tagesbudget für Modellkosten. Ist es erreicht, läuft für den Rest des Tages alles auf dem kleinen Modell.
 * Zählt die protokollierten Kosten (Chats und Hintergrund-Agenten) seit Mitternacht (Berlin).
 */
let cache: { day: string; usd: number; at: number } | null = null;

function berlinDay(d = new Date()): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Berlin" }).format(d);
}

export async function spentToday(): Promise<number> {
  const day = berlinDay();
  if (cache && cache.day === day && Date.now() - cache.at < 5 * 60_000) return cache.usd;
  const since = new Date(`${day}T00:00:00+01:00`).toISOString();
  const { data } = await db().from("audit_log").select("detail").gte("at", since).in("agent", ["master", "routine"]).limit(2000);
  const usd = (data ?? []).reduce((s, r) => s + (Number((r.detail as { cost_usd?: number } | null)?.cost_usd) || 0), 0);
  cache = { day, usd, at: Date.now() };
  return usd;
}

export function addSpent(usd: number): void {
  if (cache && cache.day === berlinDay()) cache.usd += usd || 0;
}

/** true, solange das große Modell heute noch erlaubt ist */
export async function bigModelAllowed(limitUsd: number): Promise<boolean> {
  if (!limitUsd || limitUsd <= 0) return true;
  try { return (await spentToday()) < limitUsd; } catch { return true; }
}
