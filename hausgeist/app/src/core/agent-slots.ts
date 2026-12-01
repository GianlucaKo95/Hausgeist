import { logger } from "./log.js";

const log = logger("agenten");

/**
 * Jeder Agent-Lauf startet einen eigenen Claude-Prozess (gut 200 MB). Laufen im Hintergrund mehrere
 * gleichzeitig (Briefing, Mail-Überblick, Mitdenk-Runde, Wecker …), wird es auf dem Pi eng – bis der
 * Kernel den Hausgeist beendet („Killed“). Hintergrund-Läufe kommen deshalb nacheinander dran;
 * Gespräche in der App sind davon nicht betroffen.
 */
const MAX = 1;
let active = 0;
const queue: (() => void)[] = [];

export async function backgroundSlot<T>(label: string, fn: () => Promise<T>): Promise<T> {
  if (active >= MAX) {
    log.info(`${label} wartet auf einen freien Platz (${queue.length + 1} in der Schlange)`);
    await new Promise<void>((resolve) => queue.push(resolve));
  }
  active++;
  try {
    return await fn();
  } finally {
    active--;
    queue.shift()?.();
  }
}
