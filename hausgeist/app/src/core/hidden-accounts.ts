import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Ausgeblendete Konten: existieren bei der Bank, werden vom Hausgeist aber nicht beachtet –
 * kein Zahlerkonto, keine Umsätze, kein Kontostand, keine Ausführung. Liegt als JSON unter /data.
 */
let file = "/data/hidden-accounts.json";
let cache: Set<string> | null = null;

export function initHiddenAccounts(dataDir: string): void { file = join(dataDir, "hidden-accounts.json"); cache = null; removedCache = null; manualCache = null; }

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

/**
 * Entfernte Konten: tauchen nirgends mehr auf und werden beim Bankabgleich nicht wieder übernommen.
 * Hängen noch alte Zahlungen an einem Konto, bleibt die Zeile in der Datenbank – unsichtbar und ignoriert.
 */
interface Removed { ids: string[]; ibans: string[] }
let removedCache: Removed | null = null;
const removedFile = () => file.replace(/hidden-accounts\.json$/, "removed-accounts.json");

function removed(): Removed {
  if (!removedCache) {
    try { removedCache = JSON.parse(readFileSync(removedFile(), "utf8")); } catch { removedCache = { ids: [], ibans: [] }; }
    removedCache!.ids ??= []; removedCache!.ibans ??= [];
  }
  return removedCache!;
}
const saveRemoved = () => { try { writeFileSync(removedFile(), JSON.stringify(removed())); } catch { /* egal */ } };

export function markRemoved(id: string, iban: string, keepRow: boolean): void {
  const r = removed();
  if (keepRow && !r.ids.includes(id)) r.ids.push(id);
  if (iban && !r.ibans.includes(iban)) r.ibans.push(iban);
  if (keepRow) setHiddenAccount(id, true);
  saveRemoved();
}

/** Wird ein Konto bewusst wieder angelegt, darf es auch wieder übernommen werden. */
export function unmarkRemoved(iban: string): void {
  const r = removed();
  r.ibans = r.ibans.filter((x) => x !== iban);
  saveRemoved();
}

export function isRemovedAccount(id: string): boolean { return removed().ids.includes(id); }
export function isRemovedIban(iban: string): boolean { return removed().ibans.includes(iban); }

/**
 * Konten ohne automatische Aktualisierung: werden im Hintergrund nicht abgerufen (z. B. weil die Bank jedes Mal
 * eine Freigabe in der Banking-App will). „Jetzt aktualisieren“ in der App und „Umsätze abrufen“ gehen weiterhin.
 */
let manualCache: Set<string> | null = null;
const manualFile = () => file.replace(/hidden-accounts\.json$/, "manual-sync-accounts.json");
function manual(): Set<string> {
  if (!manualCache) { try { manualCache = new Set(JSON.parse(readFileSync(manualFile(), "utf8"))); } catch { manualCache = new Set(); } }
  return manualCache;
}
export function autoSyncEnabled(id: string): boolean { return !manual().has(id); }
export function setAutoSync(id: string, on: boolean): void {
  const s = manual();
  if (on) s.delete(id); else s.add(id);
  try { writeFileSync(manualFile(), JSON.stringify([...s])); } catch { /* egal */ }
}
