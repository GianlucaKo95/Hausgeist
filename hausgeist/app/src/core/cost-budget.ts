import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { db } from "./db.js";

/**
 * Bei fortgesetzten Sitzungen (resume) meldet das SDK Kosten und Tokens KUMULIERT über die ganze Sitzung,
 * nicht nur für die neue Nachricht. Ohne Abzug wurde jede Antwort samt allen früheren gezählt
 * (8.12.: protokolliert 6,16 $, tatsächlich ~1,30 $). Hier der Stand je Sitzung, um nur den Zuwachs zu buchen.
 */
type ModelUsage = { in: number; out: number; cache_read: number; cache_write: number; usd: number };
let usageFile = "/data/session-usage.json";
let usage: Record<string, { at: number; usd: number; models: Record<string, ModelUsage> }> | null = null;

export function initCostBudget(dataDir: string): void { usageFile = join(dataDir, "session-usage.json"); usage = null; }

function loadUsage() {
  if (!usage) { try { usage = JSON.parse(readFileSync(usageFile, "utf8")); } catch { usage = {}; } }
  return usage!;
}

/** Nur den Zuwachs gegenüber dem letzten Stand dieser Sitzung (bei neuer Sitzung: alles). */
export function sessionDelta(sessionId: string | undefined, totalUsd: number, models: Record<string, ModelUsage>): { usd: number; models: Record<string, ModelUsage> } {
  if (!sessionId) return { usd: totalUsd, models };
  const u = loadUsage();
  const prev = u[sessionId];
  const minus = (a: number, b: number) => Math.max(0, (a || 0) - (b || 0));
  const growing = prev && totalUsd >= prev.usd;
  const delta = growing ? Object.fromEntries(Object.entries(models).map(([k, m]) => {
    const p = prev!.models[k];
    return [k, p ? { in: minus(m.in, p.in), out: minus(m.out, p.out), cache_read: minus(m.cache_read, p.cache_read), cache_write: minus(m.cache_write, p.cache_write), usd: minus(m.usd, p.usd) } : m];
  })) : models;
  u[sessionId] = { at: Date.now(), usd: totalUsd, models };
  // Alte Sitzungen nach 30 Tagen vergessen
  for (const [k, v] of Object.entries(u)) if (Date.now() - v.at > 30 * 86_400_000) delete u[k];
  try { writeFileSync(usageFile, JSON.stringify(u)); } catch { /* egal */ }
  return { usd: growing ? minus(totalUsd, prev!.usd) : totalUsd, models: delta };
}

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
