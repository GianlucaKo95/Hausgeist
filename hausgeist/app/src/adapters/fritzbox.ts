import { createHash, randomBytes } from "node:crypto";
import type { Config } from "../core/config.js";

/** Wert eines XML-Elements (einfaches Auslesen der TR-064-Antworten). */
export function xmlValue(xml: string, tag: string): string | undefined {
  const m = xml.match(new RegExp(`<(?:\\w+:)?${tag}>([\\s\\S]*?)</(?:\\w+:)?${tag}>`));
  return m ? decodeXml(m[1].trim()) : undefined;
}

function xmlItems(xml: string, tag: string): string[] {
  return [...xml.matchAll(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`, "g"))].map((m) => m[1]);
}

function decodeXml(s: string): string {
  return s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&");
}

const md5 = (s: string) => createHash("md5").update(s).digest("hex");

/** Antwort für HTTP-Digest-Authentifizierung (RFC 2617, qop=auth). */
export function digestHeader(opts: { user: string; password: string; method: string; uri: string; challenge: string; nc?: string; cnonce?: string }): string {
  const get = (k: string) => opts.challenge.match(new RegExp(`${k}="?([^",]+)"?`, "i"))?.[1] ?? "";
  const realm = get("realm");
  const nonce = get("nonce");
  const qop = get("qop") ? "auth" : "";
  const nc = opts.nc ?? "00000001";
  const cnonce = opts.cnonce ?? randomBytes(8).toString("hex");
  const ha1 = md5(`${opts.user}:${realm}:${opts.password}`);
  const ha2 = md5(`${opts.method}:${opts.uri}`);
  const response = qop ? md5(`${ha1}:${nonce}:${nc}:${cnonce}:${qop}:${ha2}`) : md5(`${ha1}:${nonce}:${ha2}`);
  return `Digest username="${opts.user}", realm="${realm}", nonce="${nonce}", uri="${opts.uri}", response="${response}"`
    + (qop ? `, qop=${qop}, nc=${nc}, cnonce="${cnonce}"` : "");
}

export interface FritzHost { name: string; ip: string; mac: string; active: boolean; connection: string }
export interface FritzCall { type: string; name: string; number: string; date: string; duration: string }

const CALL_TYPES: Record<string, string> = { "1": "eingehend", "2": "verpasst", "3": "ausgehend", "9": "eingehend (aktiv)", "10": "abgewiesen", "11": "ausgehend (aktiv)" };

/**
 * FRITZ!Box über TR-064 (offizielle AVM-Schnittstelle, Port 49000 im Heimnetz).
 * Benötigt einen FRITZ!Box-Benutzer mit dem Recht „FRITZ!Box Einstellungen“.
 */
export class FritzBox {
  private services: Map<string, string> | null = null;

  constructor(private readonly config: Config) {}

  get enabled(): boolean {
    return Boolean(this.config.fritzbox.user && this.config.fritzbox.password);
  }

  private get base(): string {
    return `http://${this.config.fritzbox.host || "fritz.box"}:49000`;
  }

  reset(): void {
    this.services = null;
  }

  /** Dienste und Steuer-URLs aus der Gerätebeschreibung. */
  private async serviceMap(): Promise<Map<string, string>> {
    if (this.services) return this.services;
    const res = await fetch(`${this.base}/tr64desc.xml`, { signal: AbortSignal.timeout(8000) });
    if (!res.ok) throw new Error(`FRITZ!Box nicht erreichbar (${res.status})`);
    const xml = await res.text();
    const map = new Map<string, string>();
    for (const s of xmlItems(xml, "service")) {
      const type = xmlValue(s, "serviceType");
      const url = xmlValue(s, "controlURL");
      if (type && url) map.set(type, url);
    }
    this.services = map;
    return map;
  }

  private async findService(prefix: string): Promise<{ type: string; url: string }> {
    const map = await this.serviceMap();
    for (const [type, url] of map) if (type.startsWith(prefix)) return { type, url };
    throw new Error(`Die FRITZ!Box bietet ${prefix} nicht an`);
  }

  /** Gast-WLAN = WLANConfiguration mit der höchsten Nummer. */
  private async guestWlan(): Promise<{ type: string; url: string }> {
    const map = await this.serviceMap();
    const wlans = [...map].filter(([t]) => t.startsWith("urn:dslforum-org:service:WLANConfiguration:"))
      .sort(([a], [b]) => Number(a.split(":").pop()) - Number(b.split(":").pop()));
    if (wlans.length < 2) throw new Error("Kein Gast-WLAN gefunden");
    const [type, url] = wlans[wlans.length - 1];
    return { type, url };
  }

  async soap(service: { type: string; url: string }, action: string, args: Record<string, string> = {}): Promise<string> {
    if (!this.enabled) throw new Error("FRITZ!Box ist nicht eingerichtet – in der App unter Verwaltung → Netzwerk & PC eintragen.");
    const body = `<?xml version="1.0" encoding="utf-8"?>
<s:Envelope s:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/" xmlns:s="http://schemas.xmlsoap.org/soap/envelope/">
<s:Body><u:${action} xmlns:u="${service.type}">${Object.entries(args).map(([k, v]) => `<${k}>${v}</${k}>`).join("")}</u:${action}></s:Body></s:Envelope>`;
    const headers: Record<string, string> = {
      "Content-Type": 'text/xml; charset="utf-8"',
      SOAPAction: `${service.type}#${action}`,
    };
    const send = (auth?: string) => fetch(`${this.base}${service.url}`, {
      method: "POST", body, headers: auth ? { ...headers, Authorization: auth } : headers, signal: AbortSignal.timeout(15000),
    });
    let res = await send();
    if (res.status === 401) {
      const challenge = res.headers.get("www-authenticate") ?? "";
      res = await send(digestHeader({
        user: this.config.fritzbox.user, password: this.config.fritzbox.password, method: "POST", uri: service.url, challenge,
      }));
    }
    const text = await res.text();
    if (res.status === 401) throw new Error("Die FRITZ!Box lehnt Benutzer oder Kennwort ab.");
    if (!res.ok) throw new Error(`FRITZ!Box: ${xmlValue(text, "errorDescription") ?? res.status}`);
    return text;
  }

  async info() {
    const xml = await this.soap(await this.findService("urn:dslforum-org:service:DeviceInfo:"), "GetInfo");
    return {
      model: xmlValue(xml, "NewModelName"),
      firmware: xmlValue(xml, "NewSoftwareVersion"),
      uptime_hours: Math.round(Number(xmlValue(xml, "NewUpTime") ?? 0) / 3600),
    };
  }

  async status() {
    const info = await this.info();
    const wan = await this.findService("urn:dslforum-org:service:WANCommonInterfaceConfig:");
    const link = await this.soap(wan, "GetCommonLinkProperties");
    let rates: { down_kbit?: number; up_kbit?: number } = {};
    try {
      const addon = await this.soap(wan, "X_AVM-DE_GetOnlineMonitor", { NewSyncGroupIndex: "0" });
      const last = (v?: string) => Number((v ?? "0").split(",")[0]) * 8 / 1000;
      rates = { down_kbit: Math.round(last(xmlValue(addon, "Newds_current_bps"))), up_kbit: Math.round(last(xmlValue(addon, "Newus_current_bps"))) };
    } catch { /* ältere Firmware */ }
    let ip: string | undefined;
    for (const p of ["urn:dslforum-org:service:WANPPPConnection:", "urn:dslforum-org:service:WANIPConnection:"]) {
      try { ip = xmlValue(await this.soap(await this.findService(p), "GetExternalIPAddress"), "NewExternalIPAddress"); if (ip) break; } catch { /* nächster */ }
    }
    return {
      ...info,
      internet: xmlValue(link, "NewPhysicalLinkStatus"),
      max_down_mbit: Math.round(Number(xmlValue(link, "NewLayer1DownstreamMaxBitRate") ?? 0) / 1e6),
      max_up_mbit: Math.round(Number(xmlValue(link, "NewLayer1UpstreamMaxBitRate") ?? 0) / 1e6),
      current: rates,
      external_ip: ip,
    };
  }

  async hosts(onlyActive = true): Promise<FritzHost[]> {
    const xml = await this.soap(await this.findService("urn:dslforum-org:service:Hosts:"), "X_AVM-DE_GetHostListPath");
    const path = xmlValue(xml, "NewX_AVM-DE_HostListPath");
    if (!path) throw new Error("Geräteliste nicht verfügbar");
    const list = await (await fetch(`${this.base}${path}`, { signal: AbortSignal.timeout(10000) })).text();
    return xmlItems(list, "Item").map((i) => ({
      name: xmlValue(i, "HostName") ?? "?",
      ip: xmlValue(i, "IPAddress") ?? "",
      mac: xmlValue(i, "MACAddress") ?? "",
      active: xmlValue(i, "Active") === "1",
      connection: xmlValue(i, "InterfaceType") ?? "",
    })).filter((h) => !onlyActive || h.active);
  }

  async wake(mac: string): Promise<void> {
    if (!/^([0-9A-F]{2}:){5}[0-9A-F]{2}$/i.test(mac)) throw new Error("MAC-Adresse ungültig (Format AA:BB:CC:DD:EE:FF)");
    await this.soap(await this.findService("urn:dslforum-org:service:Hosts:"), "X_AVM-DE_WakeOnLANByMACAddress", { NewMACAddress: mac.toUpperCase() });
  }

  async guestWifi() {
    const svc = await this.guestWlan();
    const info = await this.soap(svc, "GetInfo");
    const keys = await this.soap(svc, "GetSecurityKeys");
    const ssid = xmlValue(info, "NewSSID") ?? "";
    const password = xmlValue(keys, "NewKeyPassphrase") ?? "";
    return {
      enabled: xmlValue(info, "NewEnable") === "1",
      ssid,
      password,
      // Für QR-Codes (Kamera-App erkennt das Format)
      qr_text: `WIFI:T:WPA;S:${ssid};P:${password};;`,
    };
  }

  async setGuestWifi(enable: boolean): Promise<void> {
    await this.soap(await this.guestWlan(), "SetEnable", { NewEnable: enable ? "1" : "0" });
  }

  async calls(days: number): Promise<FritzCall[]> {
    const xml = await this.soap(await this.findService("urn:dslforum-org:service:X_AVM-DE_OnTel:"), "GetCallList");
    const url = xmlValue(xml, "NewCallListURL");
    if (!url) throw new Error("Anrufliste nicht verfügbar");
    const list = await (await fetch(`${url}&days=${days}`, { signal: AbortSignal.timeout(10000) })).text();
    return xmlItems(list, "Call").map((c) => {
      const type = xmlValue(c, "Type") ?? "";
      const incoming = ["1", "2", "9", "10"].includes(type);
      return {
        type: CALL_TYPES[type] ?? type,
        name: xmlValue(c, "Name") ?? "",
        number: (incoming ? xmlValue(c, "Caller") : xmlValue(c, "Called")) ?? "",
        date: xmlValue(c, "Date") ?? "",
        duration: xmlValue(c, "Duration") ?? "",
      };
    });
  }

  // ── Vollzugriff ─────────────────────────────────────────────────────────

  /** Alle TR-064-Dienste mit ihren Aktionen (aus den SCPD-Beschreibungen). */
  async listServices(filter?: string): Promise<{ service: string; actions: string[] }[]> {
    const res = await fetch(`${this.base}/tr64desc.xml`, { signal: AbortSignal.timeout(8000) });
    const xml = await res.text();
    const out: { service: string; actions: string[] }[] = [];
    for (const sv of xmlItems(xml, "service")) {
      const type = xmlValue(sv, "serviceType"), scpd = xmlValue(sv, "SCPDURL");
      if (!type || (filter && !type.toLowerCase().includes(filter.toLowerCase()))) continue;
      let actions: string[] = [];
      if (scpd) {
        try {
          const d = await (await fetch(`${this.base}${scpd}`, { signal: AbortSignal.timeout(8000) })).text();
          actions = xmlItems(d, "action").map((a) => {
            const name = xmlValue(a, "name") ?? "?";
            const ins = xmlItems(a, "argument").filter((x) => xmlValue(x, "direction") === "in").map((x) => xmlValue(x, "name"));
            return ins.length ? `${name}(${ins.join(", ")})` : name;
          });
        } catch { /* egal */ }
      }
      out.push({ service: type, actions });
    }
    return out;
  }

  /** Beliebige TR-064-Aktion; Antwortfelder als Objekt. */
  async call(servicePrefix: string, action: string, args: Record<string, string> = {}): Promise<Record<string, string>> {
    const xml = await this.soap(await this.findService(servicePrefix), action, args);
    const body = xml.match(/<u:\w+Response[^>]*>([\s\S]*?)<\/u:\w+Response>/)?.[1] ?? "";
    const out: Record<string, string> = {};
    for (const m of body.matchAll(/<(\w+)>([\s\S]*?)<\/\1>/g)) out[m[1]] = m[2].slice(0, 4000);
    return out;
  }

  private sid: { id: string; at: number } | null = null;

  /** Anmeldung an der Weboberfläche (für Dinge, die TR-064 nicht kann). */
  private async webSid(): Promise<string> {
    if (this.sid && Date.now() - this.sid.at < 10 * 60_000) return this.sid.id;
    const host = `http://${this.config.fritzbox.host || "fritz.box"}`;
    const ch = await (await fetch(`${host}/login_sid.lua?version=2`, { signal: AbortSignal.timeout(8000) })).text();
    const challenge = xmlValue(ch, "Challenge") ?? "";
    const { createHash, pbkdf2Sync } = await import("node:crypto");
    let response: string;
    if (challenge.startsWith("2$")) {
      const [, i1, s1, i2, s2] = challenge.split("$");
      const h1 = pbkdf2Sync(this.config.fritzbox.password, Buffer.from(s1, "hex"), Number(i1), 32, "sha256");
      const h2 = pbkdf2Sync(h1, Buffer.from(s2, "hex"), Number(i2), 32, "sha256");
      response = `${s2}$${h2.toString("hex")}`;
    } else {
      const md5 = createHash("md5").update(Buffer.from(`${challenge}-${this.config.fritzbox.password}`, "utf16le")).digest("hex");
      response = `${challenge}-${md5}`;
    }
    const body = new URLSearchParams({ username: this.config.fritzbox.user, response });
    const r = await (await fetch(`${host}/login_sid.lua?version=2`, { method: "POST", body, signal: AbortSignal.timeout(8000) })).text();
    const id = xmlValue(r, "SID") ?? "";
    if (!id || /^0+$/.test(id)) throw new Error("Anmeldung an der FRITZ!Box-Oberfläche abgelehnt (Benutzer braucht das Recht „FRITZ!Box Einstellungen“).");
    this.sid = { id, at: Date.now() };
    return id;
  }

  /** Anfrage an die Weboberfläche (data.php), wie sie der Browser stellt. Antwort meist JSON. */
  async web(page: string, params: Record<string, string> = {}): Promise<unknown> {
    const sid = await this.webSid();
    const host = `http://${this.config.fritzbox.host || "fritz.box"}`;
    const body = new URLSearchParams({ xhr: "1", sid, lang: "de", page, xhrId: "all", useajax: "1", no_sidrenew: "", ...params });
    const res = await fetch(`${host}/data.php`, { method: "POST", body, signal: AbortSignal.timeout(20000) });
    const text = await res.text();
    if (res.status === 403) { this.sid = null; throw new Error("FRITZ!Box: Sitzung abgelaufen – bitte erneut versuchen"); }
    try { return JSON.parse(text); } catch {
      if (/<html|<!doctype/i.test(text)) throw new Error(`FRITZ!Box-Oberfläche lieferte eine HTML-Seite statt Daten (Seite „${page}“ unbekannt oder Parameter falsch): ${text.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").slice(0, 200)}`);
      return text.slice(0, 6000);
    }
  }

  /**
   * REST-Schnittstelle der Oberfläche (FRITZ!OS 7.39+ / 8.x: /api/v0/generic/<modul>), wie sie die neue Weboberfläche nutzt.
   * Die alte data.php liefert auf neueren Boxen für manche Seiten nur noch die Startseite.
   */
  async rest(method: "GET" | "PUT" | "POST" | "DELETE", path: string, body?: unknown): Promise<{ status: number; data: unknown }> {
    const sid = await this.webSid();
    const host = `http://${this.config.fritzbox.host || "fritz.box"}`;
    const url = `${host}${path.startsWith("/") ? path : `/api/v0/${path}`}`;
    const res = await fetch(url, {
      method, signal: AbortSignal.timeout(20000),
      headers: { AUTHORIZATION: `AVM-SID ${sid}`, ...(body !== undefined ? { "Content-Type": "application/json" } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    if (res.status === 401 || res.status === 403) this.sid = null;
    let data: unknown = text.slice(0, 6000);
    try { data = text ? JSON.parse(text) : null; } catch { /* Text */ }
    return { status: res.status, data };
  }

  /** Geräteliste über REST – probiert die bekannten Pfade. */
  private async restDevices(): Promise<{ path: string; list: Record<string, unknown>[] } | null> {
    for (const path of ["/api/v0/generic/landevice/landevice", "/api/v0/generic/landevice", "/api/v0/landevice/landevice"]) {
      try {
        const r = await this.rest("GET", path);
        if (r.status !== 200) continue;
        const d = r.data as unknown;
        const list = Array.isArray(d) ? d : (d as { landevice?: unknown })?.landevice;
        if (Array.isArray(list) && list.length) return { path, list: list as Record<string, unknown>[] };
      } catch { /* nächster Pfad */ }
    }
    return null;
  }

  /** Netzwerkgeräte aus der Weboberfläche – inkl. „zuletzt verbunden“ (Unix-Sekunden). */
  async webDevices(): Promise<{ uid: string; name: string; mac?: string; ip?: string; active: boolean; lastUsed?: string }[]> {
    const day = (v: unknown) => { const ts = Number(v ?? 0); return ts > 1e9 ? new Date(ts * 1000).toISOString().slice(0, 10) : undefined; };
    const rest = await this.restDevices();
    if (rest) {
      return rest.list.map((x) => ({
        uid: String(x.UID ?? x.uid ?? x._node ?? ""), name: String(x.name ?? x.friendly_name ?? ""),
        mac: x.mac ? String(x.mac) : undefined, ip: x.ipv4 && typeof x.ipv4 === "string" ? x.ipv4 : (x.ip ? String(x.ip) : undefined),
        active: String(x.active ?? "0") === "1" || x.active === true,
        lastUsed: day(x.lastused ?? x.last_used ?? (x.ipv4 as { lastused?: unknown } | undefined)?.lastused),
      })).filter((x) => x.uid);
    }
    const d = await this.web("netDev", { initial: "" }) as { data?: { active?: unknown[]; passive?: unknown[] } };
    const pick = (x: Record<string, unknown>, active: boolean) => {
      const ip = (x.ipv4 ?? {}) as { lastused?: number | string; ip?: string };
      return { uid: String(x.UID ?? x.uid ?? ""), name: String(x.name ?? ""), mac: x.mac ? String(x.mac) : undefined, ip: ip.ip, active, lastUsed: day(ip.lastused ?? x.lastused) };
    };
    const act = (d.data?.active ?? []) as Record<string, unknown>[];
    const pas = (d.data?.passive ?? []) as Record<string, unknown>[];
    if (!act.length && !pas.length) throw new Error(`Geräteliste unerwartet: ${JSON.stringify(d).slice(0, 300)}`);
    return [...act.map((x) => pick(x, true)), ...pas.map((x) => pick(x, false))].filter((x) => x.uid);
  }

  /** Inaktives Gerät löschen – erst über REST, sonst die bekannten data.php-Varianten; prüft danach. */
  async webDeleteDevice(uid: string): Promise<{ deleted: boolean; tried: string[] }> {
    const tried: string[] = [];
    const gone = async () => !(await this.webDevices()).some((x) => x.uid === uid);
    const target = (await this.webDevices()).find((x) => x.uid === uid);
    if (!target) return { deleted: true, tried: ["war nicht (mehr) in der Liste"] };
    if (target.active) throw new Error("Gerät ist gerade verbunden – aktive Geräte lösche ich nicht.");
    for (const path of [`/api/v0/generic/landevice/landevice/${uid}`, `/api/v0/landevice/landevice/${uid}`]) {
      try {
        const r = await this.rest("DELETE", path);
        tried.push(`DELETE ${path}: ${r.status}`);
        if (r.status < 300 && await gone()) return { deleted: true, tried };
      } catch (e) { tried.push(`DELETE ${path}: ${e instanceof Error ? e.message.slice(0, 100) : e}`); }
    }
    const variants: [string, Record<string, string>][] = [
      ["edit_device", { dev: uid, delete: "" }],
      ["netDev", { delete: uid }],
      ["edit_device2", { dev: uid, delete: "" }],
    ];
    for (const [page, params] of variants) {
      try { await this.web(page, params); tried.push(`${page}: gesendet`); } catch (e) { tried.push(`${page}: ${e instanceof Error ? e.message.slice(0, 120) : e}`); continue; }
      if (await gone()) return { deleted: true, tried };
    }
    return { deleted: false, tried };
  }

  async reboot(): Promise<void> {
    await this.soap(await this.findService("urn:dslforum-org:service:DeviceConfig:"), "Reboot");
  }
}
