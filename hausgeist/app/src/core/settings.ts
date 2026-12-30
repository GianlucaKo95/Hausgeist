import { writeFileSync, renameSync, chmodSync, copyFileSync, existsSync, readdirSync, unlinkSync } from "node:fs";
import { AppSettings, readRawSettings, settingsPath, type Config } from "./config.js";
import { logger } from "./log.js";

const log = logger("einstellungen");

type Key = keyof AppSettings;
type Listener = (changed: Key[]) => void | Promise<void>;

/**
 * Einstellungen aus der App. Sie werden direkt in das gemeinsame Config-Objekt
 * übernommen (alle Teile lesen live daraus) und auf dem Pi gespeichert –
 * Passwörter verlassen den Pi nicht.
 */
export class SettingsStore {
  private listeners: Listener[] = [];

  constructor(private readonly config: Config) {}

  onChange(l: Listener): void {
    this.listeners.push(l);
  }

  async update(patch: AppSettings): Promise<void> {
    const parsed = AppSettings.parse(patch);
    // Nur übernehmen, was wirklich gesendet wurde.
    const valid = Object.fromEntries(Object.entries(parsed).filter(([k]) => k in patch)) as AppSettings;
    const changed = Object.keys(valid) as Key[];
    if (changed.length === 0) return;
    Object.assign(this.config, valid);

    // Auf dem ROHEN Dateiinhalt aufsetzen: Einträge, die gerade nicht ins Schema passen, bleiben erhalten
    const current = readRawSettings(this.config.dataDir);
    const next = { ...current, ...valid };
    const path = settingsPath(this.config.dataDir);
    // Sicherung vor jedem Schreiben (+ eine je Tag, 14 Tage), falls doch einmal etwas schiefgeht
    if (existsSync(path)) {
      try {
        copyFileSync(path, `${path}.bak`);
        const day = new Date().toISOString().slice(0, 10);
        if (!existsSync(`${path}.${day}`)) copyFileSync(path, `${path}.${day}`);
        const dir = path.replace(/\/[^/]+$/, "");
        const olds = readdirSync(dir).filter((f) => /^settings\.json\.\d{4}-\d{2}-\d{2}$/.test(f)).sort();
        for (const f of olds.slice(0, Math.max(0, olds.length - 14))) unlinkSync(`${dir}/${f}`);
      } catch (e) { log.warn("Sicherung der Einstellungen fehlgeschlagen", e); }
    }
    writeFileSync(`${path}.tmp`, JSON.stringify(next, null, 2), { mode: 0o600 });
    renameSync(`${path}.tmp`, path);
    try { chmodSync(path, 0o600); } catch { /* nicht kritisch */ }
    log.info(`Gespeichert: ${changed.join(", ")}`);

    for (const l of this.listeners) {
      try {
        await l(changed);
      } catch (e) {
        log.error("Neuladen nach Änderung fehlgeschlagen", e);
      }
    }
  }
}
