import { statfsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { db, listUsers } from "./db.js";
import { activity, logger } from "./log.js";
import { sender } from "./agent-names.js";
import type { HomeAssistant } from "../adapters/homeassistant.js";
import type { ApnsClient } from "../adapters/apns.js";
import type { BankSync } from "./banking-sync.js";
import { autoSyncEnabled } from "./hidden-accounts.js";

const log = logger("selbsttest");

/** Lesbare Namen der Bereiche (wie im Systemstatus) */
const AREA_NAMES: Record<string, string> = {
  communication: "Mail-Postfächer", "mail-sofort": "Mail-Bearbeitung", intake: "Belege und Rechnungen", finance: "Rechnungen",
  push: "Mitteilungen", routinen: "Routinen", "topic-router": "Chat-Themen", ha: "Home Assistant", "db-wache": "Datenbank",
  banking: "Banken", fints: "Banken", master: "Chat", "shop-browser": "Browser",
};

export interface CheckResult { key: string; label: string; ok: boolean; detail: string; at: string; failing_since?: string }

interface State { results: Record<string, CheckResult>; alerted: Record<string, number>; push_probe_at?: number }

/**
 * Selbsttest: prüft alle 15 Minuten, ob die wichtigen Teile laufen – Datenbank, Home Assistant, Planer,
 * Push an Apple, Bankabrufe, Speicherplatz, gehäufte Fehler. Fällt etwas zweimal hintereinander aus,
 * meldet sich der Hausgeist von selbst beim Admin – per Push und, falls gerade Push das Problem ist,
 * zusätzlich als Mitteilung in Home Assistant. So fällt nichts mehr still aus.
 */
export class SelfTest {
  private readonly file: string;
  private state: State;
  private running = false;

  constructor(
    dataDir: string,
    private readonly ha: HomeAssistant,
    private readonly deps: { apns?: ApnsClient; banking?: BankSync; schedulerTick?: () => number },
  ) {
    this.file = join(dataDir, "self-test.json");
    try { this.state = JSON.parse(readFileSync(this.file, "utf8")) as State; } catch { this.state = { results: {}, alerted: {} }; }
    this.state.results ??= {}; this.state.alerted ??= {};
  }

  start(): void {
    setTimeout(() => void this.run(), 2 * 60_000);
    setInterval(() => void this.run(), 15 * 60_000);
  }

  results(): CheckResult[] { return Object.values(this.state.results); }

  async run(): Promise<CheckResult[]> {
    if (this.running) return this.results();
    this.running = true;
    try {
      const users = await listUsers().catch(() => []);
      const admins = users.filter((u) => u.role === "admin");
      const checks: [string, string, () => Promise<string>][] = [
        ["db", "Datenbank", async () => {
          const { error } = await db().from("users").select("id").limit(1);
          if (error) throw new Error(error.message);
          return "erreichbar";
        }],
        ["ha", "Home Assistant", async () => {
          const s = await withTimeout(this.ha.states(), 15_000);
          if (!s.length) throw new Error("keine Geräte gemeldet");
          return `${s.length} Entitäten`;
        }],
        ["planer", "Routinen-Planer", async () => {
          const t = this.deps.schedulerTick?.();
          if (t && Date.now() - t > 5 * 60_000) throw new Error(`seit ${Math.round((Date.now() - t) / 60_000)} Min. still`);
          return "läuft";
        }],
        ["push", "Push an die App", async () => {
          if (!this.deps.apns || !admins.length) return "nicht eingerichtet";
          // Höchstens alle 3 Stunden eine stille Probe-Mitteilung (Apple drosselt Hintergrund-Pushes)
          if (this.state.push_probe_at && Date.now() - this.state.push_probe_at < 3 * 3_600_000 && this.state.results.push?.ok) return this.state.results.push.detail;
          this.state.push_probe_at = Date.now();
          const r = await this.deps.apns.probe(admins[0].id);
          if (!r.ok) throw new Error(r.detail);
          return r.detail;
        }],
        ["banken", "Bankabrufe", async () => {
          if (!this.deps.banking?.enabled) return "aus";
          const accs = (await this.deps.banking.accounts()).filter((a) => autoSyncEnabled(a.id));
          const stale = accs.filter((a) => {
            const s = this.deps.banking!.data.get(a.id);
            if (!s || s.status === "freigabe") return false; // Freigabe in der Banking-App ist kein Ausfall
            const age = s.fetched_at ? Date.now() - new Date(s.fetched_at).getTime() : Infinity;
            return s.status === "fehler" && age > 36 * 3_600_000;
          });
          if (stale.length) throw new Error(`${stale.map((a) => a.label).join(", ")}: seit über 36 Std. kein Abruf`);
          return `${accs.length} Konten aktuell`;
        }],
        ["ki", "KI-Zugang (Anthropic)", async () => {
          // Kostenlos: in den Fehlern der letzten 30 Min. nach Guthaben-/Schlüsselproblemen suchen (kein eigener API-Aufruf)
          const since = Date.now() - 30 * 60_000;
          const errs = [...activity.values()].flatMap((a) => a.errors.filter((e) => e.at > since).map((e) => e.msg));
          if (errs.some((m) => /credit balance is too low/i.test(m))) throw new Error("Guthaben aufgebraucht – in der Anthropic Console unter Billing aufladen. Liegengebliebene Mails werden danach automatisch nachgeholt.");
          if (errs.some((m) => /invalid x-api-key|authentication_error/i.test(m))) throw new Error("API-Schlüssel ungültig – in den Add-on-Optionen prüfen.");
          return "ok";
        }],
        ["speicher", "Speicherplatz", async () => {
          const st = statfsSync("/data");
          const freeMb = Math.round((st.bavail * st.bsize) / 1_048_576);
          if (freeMb < 300) throw new Error(`nur noch ${freeMb} MB frei`);
          return `${freeMb >= 1024 ? `${(freeMb / 1024).toFixed(1)} GB` : `${freeMb} MB`} frei`;
        }],
        ["fehler", "Fehlerhäufung", async () => {
          const hour = Date.now() - 3_600_000;
          const hot = [...activity.entries()].map(([k, a]) => { const e = a.errors.filter((x) => x.at > hour); return [k, e.length, e.at(-1)?.msg ?? ""] as const; }).filter(([, n]) => n >= 5);
          if (hot.length) throw new Error(hot.map(([k, n, last]) => `${AREA_NAMES[k] ?? k}: ${n} Fehler in 1 Std., zuletzt „${last.slice(0, 90)}“`).join("; "));
          return "unauffällig";
        }],
      ];

      for (const [key, label, fn] of checks) {
        let ok = true, detail = "";
        try { detail = await withTimeout(fn(), 30_000); } catch (e) { ok = false; detail = e instanceof Error ? e.message : String(e); }
        const prev = this.state.results[key];
        const now = new Date().toISOString();
        const failingSince = ok ? undefined : prev && !prev.ok ? (prev.failing_since ?? prev.at) : now;
        this.state.results[key] = { key, label, ok, detail: detail.slice(0, 200), at: now, failing_since: failingSince };
        if (!ok) log.warn(`${label}: ${detail}`);
        // Zweimal hintereinander kaputt → melden (je Prüfung höchstens alle 12 Std.)
        // KI-Guthaben sofort melden (sonst bleibt alles liegen), alles andere erst beim zweiten Fehlschlag
        if (!ok && (key === "ki" || (prev && !prev.ok)) && Date.now() - (this.state.alerted[key] ?? 0) > 12 * 3_600_000) {
          this.state.alerted[key] = Date.now();
          await this.alert(admins.map((a) => a.notify_service ?? ""), key, `${label}: ${detail}`);
        }
        if (ok && prev && !prev.ok && this.state.alerted[key]) {
          delete this.state.alerted[key];
          await this.alert(admins.map((a) => a.notify_service ?? ""), key, `${label} läuft wieder.`, true);
        }
      }
      this.save();
      return this.results();
    } finally {
      this.running = false;
    }
  }

  private async alert(services: string[], key: string, text: string, recovered = false) {
    const title = recovered ? sender("it", "Wieder in Ordnung") : sender("it", "Für dich zu tun · Systemproblem");
    const body = recovered ? text : `${text}\nDetails im Systemstatus.`;
    // Push (wenn das geht) …
    for (const s of services.filter(Boolean)) await this.ha.notify(s, title, body).catch(() => undefined);
    // … und bei Push-Problemen zusätzlich sichtbar in Home Assistant
    if (key === "push" || !services.some(Boolean)) {
      await this.ha.callService("persistent_notification", recovered ? "dismiss" : "create",
        recovered ? { notification_id: `hausgeist_${key}` } : { notification_id: `hausgeist_${key}`, title: "Hausgeist: Systemproblem", message: body }).catch(() => undefined);
    }
  }

  private save() { try { writeFileSync(this.file, JSON.stringify(this.state)); } catch { /* egal */ } }
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return Promise.race([p, new Promise<T>((_, rej) => setTimeout(() => rej(new Error(`keine Antwort nach ${ms / 1000} s`)), ms))]);
}
