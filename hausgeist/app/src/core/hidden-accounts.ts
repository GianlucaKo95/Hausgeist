import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Ausgeblendete Konten: existieren bei der Bank, werden vom Hausgeist aber nicht beachtet –
 * kein Zahlerkonto, keine Umsätze, kein Kontostand, keine Ausführung. Liegt als JSON unter /data.
 */
let file = "/data/hidden-accounts.json";
let cache: Set<string> | null = null;

export function initHiddenAccounts(dataDir: string): void { file = join(dataDir, "hidden-accounts.json"); cache = null; }

export function hiddenAccounts(): Set<string> {
  if (!cache) { try { cache = new Set(JSON.parse(readFileSync(file, "utf8"))); } catch { cache = new Set(); } }
  return cache;
}

export function isHiddenAccount(id: string | null | undefined): boolean { return Boolean(id) && hiddenAccounts().has(id!); }

export function setHiddenAccount(id: string, hidden: boolean): void {
  const s = hiddenAccounts();
  if (hidden) s.add(id); else s.delete(id);
  try { writeFileSync(file, JSON.stringify([...s])); } catch { /* egal */ }
}

/** Nur die Konten, die der Hausgeist beachten darf. */
export function visibleAccounts<T extends { id?: string }>(rows: T[]): T[] {
  const h = hiddenAccounts();
  return rows.filter((r) => !r.id || !h.has(r.id));
}
