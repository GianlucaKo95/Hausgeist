import { AGENT_PERSONAS } from "../core/agent-names.js";
import { avatarUrl } from "../core/avatar-hosting.js";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { connect, type ClientHttp2Session } from "node:http2";
import { createPrivateKey, sign, type KeyObject } from "node:crypto";
import type { Config } from "../core/config.js";
import { db, invalidateUsers, audit } from "../core/db.js";
import { logger } from "../core/log.js";

const log = logger("push");

export interface PushAction {
  action: string;
  title: string;
  destructive?: boolean;
}

/** Den .p8-Schlüssel aus der Add-on-Konfiguration lesen – mit oder ohne Zeilenumbrüche, auch als \n. */
export function normalizeP8(raw: string): string {
  const body = raw
    .replace(/\\n/g, "\n")
    .replace(/-----(BEGIN|END) PRIVATE KEY-----/g, "")
    .replace(/\s+/g, "");
  const lines = body.match(/.{1,64}/g) ?? [];
  return `-----BEGIN PRIVATE KEY-----\n${lines.join("\n")}\n-----END PRIVATE KEY-----\n`;
}

function b64url(data: Buffer | string): string {
  return Buffer.from(data).toString("base64").replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_");
}

/**
 * Push-Nachrichten direkt an die Hausgeist-App (Apple Push Notification service),
 * mit Token-Authentifizierung (.p8-Schlüssel aus dem Apple-Developer-Konto).
 */
export class ApnsClient {
  private key: KeyObject | null = null;
  private jwt: { token: string; at: number } | null = null;
  private sessions = new Map<string, ClientHttp2Session>();

  private tokenCache = new Map<string, { token: string; environment: string }[]>();
  private cacheFile: string;

  constructor(private readonly config: Config) {
    this.cacheFile = join(config.dataDir ?? "/data", "push-devices-cache.json");
    try { if (existsSync(this.cacheFile)) this.tokenCache = new Map(Object.entries(JSON.parse(readFileSync(this.cacheFile, "utf8")))); } catch { /* egal */ }
    if (this.enabled) this.key = createPrivateKey(normalizeP8(config.apns_key));
  }

  get enabled(): boolean {
    return Boolean(this.config.apns_key_id && this.config.apns_team_id && this.config.apns_key);
  }

  private token(): string {
    // Apple erlaubt einen neuen Token höchstens alle 20 Minuten und nimmt ihn bis 60 Minuten an.
    if (this.jwt && Date.now() - this.jwt.at < 45 * 60_000) return this.jwt.token;
    const header = b64url(JSON.stringify({ alg: "ES256", kid: this.config.apns_key_id }));
    const claims = b64url(JSON.stringify({ iss: this.config.apns_team_id, iat: Math.floor(Date.now() / 1000) }));
    const sig = sign("sha256", Buffer.from(`${header}.${claims}`), { key: this.key!, dsaEncoding: "ieee-p1363" });
    this.jwt = { token: `${header}.${claims}.${b64url(sig)}`, at: Date.now() };
    return this.jwt.token;
  }

  private session(env: string): ClientHttp2Session {
    const host = env === "sandbox" ? "https://api.sandbox.push.apple.com" : "https://api.push.apple.com";
    const existing = this.sessions.get(host);
    if (existing && !existing.closed && !existing.destroyed) return existing;
    const s = connect(host);
    s.on("error", (e) => { log.warn("APNs-Verbindung", e); this.drop(host, s); });
    s.on("goaway", () => this.drop(host, s));
    s.on("close", () => { if (this.sessions.get(host) === s) this.sessions.delete(host); });
    // Unbenutzte Verbindung nach 10 Min. schließen – nach einer Zwangstrennung (FRITZ!Box nachts) hängt sie sonst tot herum
    s.setTimeout(10 * 60_000, () => this.drop(host, s));
    this.sessions.set(host, s);
    return s;
  }

  private drop(host: string, s: ClientHttp2Session) {
    if (this.sessions.get(host) === s) this.sessions.delete(host);
    if (!s.destroyed) s.destroy();
  }

  /** Senden; bei Verbindungsfehler/Zeitüberschreitung einmal mit frischer Verbindung wiederholen. */
  private async send(deviceToken: string, env: string, payload: unknown, collapseId?: string, background = false): Promise<{ status: number; reason?: string }> {
    const r = await this.sendOnce(deviceToken, env, payload, collapseId, background);
    if (r.status !== 0) return r;
    log.warn(`APNs: ${r.reason ?? "keine Antwort"} – neue Verbindung, zweiter Versuch`);
    return this.sendOnce(deviceToken, env, payload, collapseId, background);
  }

  private sendOnce(deviceToken: string, env: string, payload: unknown, collapseId?: string, background = false): Promise<{ status: number; reason?: string }> {
    const host = env === "sandbox" ? "https://api.sandbox.push.apple.com" : "https://api.push.apple.com";
    let sess: ClientHttp2Session;
    try { sess = this.session(env); } catch (e) { return Promise.resolve({ status: 0, reason: e instanceof Error ? e.message : String(e) }); }
    return new Promise((resolve) => {
      const fail = (reason: string) => { this.drop(host, sess); resolve({ status: 0, reason }); };
      const req = sess.request({
        ":method": "POST",
        ":path": `/3/device/${deviceToken}`,
        authorization: `bearer ${this.token()}`,
        "apns-topic": this.config.apns_bundle_id,
        "apns-push-type": background ? "background" : "alert",
        "apns-priority": background ? "5" : "10",
        ...(collapseId ? { "apns-collapse-id": collapseId.slice(0, 64) } : {}),
      });
      let status = 0;
      let body = "";
      req.on("response", (h) => { status = Number(h[":status"]); });
      req.on("data", (c) => { body += c; });
      req.on("end", () => {
        let reason: string | undefined;
        try { reason = body ? (JSON.parse(body) as { reason?: string }).reason : undefined; } catch { /* leer */ }
        resolve({ status, reason });
      });
      req.on("error", (e) => fail(e.message));
      req.setTimeout(10_000, () => { req.close(); fail("timeout"); });
      req.end(JSON.stringify(payload));
    });
  }

  /**
   * An alle Geräte einer Person. Bei zwei Aktionen (Freigeben/Ablehnen) wird die
   * Kategorie HG_DECISION gesetzt; die App zeigt dann die Knöpfe direkt in der Mitteilung.
   * Gibt true zurück, wenn mindestens ein Gerät erreicht wurde.
   */
  /** Welcher Agent schreibt? Erkannt am Namen vorn im Titel („Louis · Abo erhöht“). */
  private senderInfo(title: string, tag?: string): { hg_sender?: { key: string; name: string; role: string; avatar?: string; conversation?: string } } {
    const name = title.split(" · ")[0].trim();
    const entry = Object.entries(AGENT_PERSONAS).find(([, p]) => p.name === name);
    const [key, p] = entry ?? ["koordinator", AGENT_PERSONAS.koordinator];
    return { hg_sender: { key, name: p.name, role: p.role, avatar: avatarUrl(this.config.dataDir ?? "/data", key), conversation: tag } };
  }

  /**
   * Selbsttest: stille Hintergrund-Mitteilung an die Geräte dieser Person (erscheint nicht auf dem Bildschirm).
   * Prüft Schlüssel, Verbindung zu Apple und Gerätekennung – ohne den Nutzer zu stören.
   */
  async probe(userId: string): Promise<{ ok: boolean; detail: string }> {
    if (!this.enabled) return { ok: true, detail: "App-Push nicht eingerichtet" };
    const { data } = await db().from("push_devices").select("token, environment").eq("user_id", userId);
    if (!data?.length) return { ok: false, detail: "kein Gerät registriert – App einmal öffnen" };
    const res = await Promise.all(data.map((d) => this.send(d.token as string, d.environment as string, { aps: { "content-available": 1 }, hg_probe: 1 }, undefined, true)));
    const bad = res.filter((r) => r.status !== 200);
    return bad.length === res.length
      ? { ok: false, detail: `Apple antwortet ${bad.map((r) => `${r.status} ${r.reason ?? ""}`.trim()).join(", ")}` }
      : { ok: true, detail: `${res.length - bad.length}/${res.length} Geräte erreichbar` };
  }

  async notifyUser(userId: string, title: string, message: string, actions: PushAction[] = [], tag?: string, url?: string): Promise<boolean> {
    if (!this.enabled) return false;
    let devices: { token: string; environment: string }[] | null = null;
    try {
      const { data, error } = await db().from("push_devices").select("token, environment").eq("user_id", userId).abortSignal(AbortSignal.timeout(8_000));
      if (error) throw error;
      devices = data as { token: string; environment: string }[];
      this.tokenCache.set(userId, devices);
      try { writeFileSync(this.cacheFile, JSON.stringify(Object.fromEntries(this.tokenCache)), { mode: 0o600 }); } catch { /* egal */ }
    } catch {
      // Datenbank hängt: mit den zuletzt bekannten Geräten zustellen
      devices = this.tokenCache.get(userId) ?? null;
    }
    if (!devices?.length) return false;
    // Proaktiver Hinweis: Knöpfe „Hilfreich“ / „Nicht nötig“ statt Freigeben/Ablehnen
    const feedback = actions[0]?.action.startsWith("HG_FB_") ?? false;
    const payload = {
      aps: {
        alert: { title, body: message },
        sound: "default",
        "mutable-content": 1,
        "interruption-level": actions.length && !feedback ? "time-sensitive" : "active",
        ...(actions.length === 2 ? { category: feedback ? "HG_FEEDBACK" : "HG_DECISION" } : {}),
        ...(tag ? { "thread-id": tag } : {}),
      },
      hg_actions: actions.map((a) => a.action),
      // Absender (Agent) mit Bild – die App zeigt die Mitteilung wie eine Nachricht von ihm
      ...this.senderInfo(title, tag),
      // Gespräch, das der Hausgeist selbst begonnen hat – Antippen öffnet es direkt
      ...(tag?.startsWith("conv:") ? { hg_conversation: tag.slice(5) } : {}),
      // Antippen öffnet diesen Link (Warenkorb/Produktseite nach Bestellfreigabe)
      ...(url ? { hg_url: url } : {}),
    };
    let delivered = false;
    for (const d of devices) {
      const r = await this.send(d.token, d.environment, payload, tag);
      if (r.status === 200) delivered = true;
      else if (r.status === 410 || r.reason === "BadDeviceToken" || r.reason === "Unregistered") {
        await db().from("push_devices").delete().eq("token", d.token);
        invalidateUsers();
        log.info("Abgemeldetes Gerät entfernt");
      } else {
        log.warn(`Push fehlgeschlagen (${r.status} ${r.reason ?? ""})`);
        // Sichtbar machen (Systemstatus): sonst merkt niemand, dass Mitteilungen nicht ankommen
        void audit({ agent: "push", action: "push_failed", level: 1, user_id: userId, result: `${r.status} ${r.reason ?? ""}`.trim(), detail: { title: title.slice(0, 80) } }).catch(() => undefined);
      }
    }
    return delivered;
  }

  /**
   * Stille Mitteilung: weckt die App kurz im Hintergrund, damit sie ihren aktuellen Standort schickt
   * (z. B. kurz bevor ein Losfahr-Hinweis fällig wird). iOS stellt solche Mitteilungen gedrosselt zu.
   */
  async requestLocation(userId: string): Promise<boolean> {
    if (!this.enabled) return false;
    const devices = this.tokenCache.get(userId)
      ?? ((await db().from("push_devices").select("token, environment").eq("user_id", userId)).data as { token: string; environment: string }[] | null);
    if (!devices?.length) return false;
    let ok = false;
    for (const d of devices) {
      const r = await this.send(d.token, d.environment, { aps: { "content-available": 1 }, hg: "location" }, undefined, true);
      if (r.status === 200) ok = true;
    }
    return ok;
  }
}
