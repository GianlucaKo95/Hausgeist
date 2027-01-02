import { topicRouter } from "./topic-router.js";
import { addressedAgent } from "./agent-names.js";
import { publishAvatar } from "./avatar-hosting.js";
import { existsSync, mkdirSync, readFileSync, statSync, unlinkSync, writeFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { sender, displayCategory, AGENT_PERSONAS, DEFAULT_NAMES, setAgentName } from "./agent-names.js";
import type { BankSync } from "./banking-sync.js";
import type { ProactiveHub } from "./proactive.js";
import type { CalendarHub } from "../adapters/calendar.js";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { Config } from "./config.js";
import { canApprove, type AppUser } from "./checks.js";
import { db, listUsers, invalidateUsers } from "./db.js";
import type { MasterAgent, ChatAttachment } from "../agents/master.js";
import { saveUpload } from "./uploads.js";
import { isSupportedMime } from "../agents/extract.js";
import type { FinanceAgent } from "../agents/finance.js";
import type { ActionService } from "./actions.js";
import type { HomeAssistant } from "../adapters/homeassistant.js";
import type { SettingsStore } from "./settings.js";
import { handleAdmin } from "./admin-api.js";
import { ChatJobs } from "./chat-jobs.js";
import { Conversations } from "./conversations.js";
import { LongMemory } from "./long-memory.js";
import type { FinTSProvider } from "../adapters/payment.js";
import type { FritzBox } from "../adapters/fritzbox.js";
import type { WindowsPc } from "../adapters/pc.js";
import type { BringClient } from "../adapters/bring.js";
import { places, zoneAt, type Positions } from "./location.js";
import { logger } from "./log.js";
import { CHAT_PAGE } from "./chat-page.js";
import type { TvHub } from "./tv-hub.js";

const log = logger("server");

function json(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(body));
}

/** Welche Agenten ein Bild haben (mit Änderungszeit als Version, damit die App neu lädt). */
function teamAvatars(dataDir: string): Record<string, number> {
  const out: Record<string, number> = {};
  try {
    for (const f of readdirSync(join(dataDir, "avatars"))) {
      const m = f.match(/^([a-z]+)\.jpg$/);
      if (m) out[m[1]] = Math.round(statSync(join(dataDir, "avatars", f)).mtimeMs);
    }
  } catch { /* noch keine */ }
  return out;
}

async function readBody(req: IncomingMessage, limit = 64_000): Promise<Record<string, unknown>> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > limit) throw new Error("Anfrage zu groß");
    chunks.push(c as Buffer);
  }
  return chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};
}

class AuthUnavailable extends Error {}

/** Ablaufzeit (ms) aus dem JWT – nur für den Cache, die Echtheit prüft Supabase. */
function jwtExp(token: string): number {
  try {
    const payload = JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString("utf8")) as { exp?: number };
    return (payload.exp ?? 0) * 1000;
  } catch { return 0; }
}

/** Kurzer Cache, damit nicht jede Anfrage Supabase Auth fragt. */
const tokenCache = new Map<string, { userId: string; until: number }>();

/**
 * Meldet eine Person über ihr Supabase-Login an. Beim ersten Login wird das
 * Auth-Konto über die E-Mail-Adresse mit public.users verknüpft.
 */
async function userFromSupabaseToken(token: string): Promise<AppUser | null> {
  const cached = tokenCache.get(token);
  const users = await listUsers();
  if (cached && cached.until > Date.now()) return users.find((u) => u.id === cached.userId) ?? null;

  const { data, error } = await db().auth.getUser(token);
  if (error || !data.user) {
    // Supabase nicht erreichbar (Zeitüberschreitung, 5xx) ≠ ungültiges Login: dann 503 statt 401,
    // damit die App nicht abmeldet. Ein schon geprüftes Token gilt in dem Fall bis zu seinem Ablauf weiter.
    const status = (error as { status?: number } | null)?.status ?? 0;
    const unreachable = !!error && (status === 0 || status >= 500);
    if (unreachable) {
      if (cached && jwtExp(token) > Date.now()) return users.find((u) => u.id === cached.userId) ?? null;
      throw new AuthUnavailable();
    }
    return null;
  }
  const authId = data.user.id;
  const email = data.user.email?.toLowerCase() ?? null;

  let { data: row } = await db().from("users").select("id").eq("auth_user_id", authId).maybeSingle();
  if (!row && email) {
    const { data: linked } = await db()
      .from("users")
      .update({ auth_user_id: authId })
      .eq("email", email)
      .is("auth_user_id", null)
      .select("id")
      .maybeSingle();
    row = linked;
    if (linked) log.info(`Login verknüpft: ${email}`);
  }
  if (!row) return null;
  // Geprüftes Token bis kurz vor seinem Ablauf merken (höchstens 10 Minuten), statt jede Minute Supabase zu fragen
  tokenCache.set(token, { userId: row.id, until: Math.min(jwtExp(token) - 30_000, Date.now() + 600_000) });
  const fresh = await listUsers();
  return fresh.find((u) => u.id === row!.id) ?? null;
}

/**
 * API für die Hausgeist-App (und Chat in der HA-Seitenleiste).
 * - App: Authorization: Bearer <Supabase-Access-Token>
 * - Ingress: Home Assistant setzt X-Remote-User-Id.
 */
export function startServer(config: Config, master: MasterAgent, finance: FinanceAgent, actions: ActionService, ha: HomeAssistant, settings: SettingsStore, fints: FinTSProvider, it: { fritz: FritzBox; pc: WindowsPc; positions: Positions; bring: BringClient; tv: TvHub; calendar?: CalendarHub; proactive?: ProactiveHub; banking?: BankSync; vault?: import("./shop-vault.js").ShopVault; selfTest?: import("./self-test.js").SelfTest; spending?: import("./spending.js").Spending }): void {
  const proactiveHub = it.proactive;
  const resolveUser = async (req: IncomingMessage): Promise<AppUser | null> => {
    const auth = req.headers.authorization ?? "";
    if (auth.startsWith("Bearer ")) return userFromSupabaseToken(auth.slice(7));
    // Ingress-Anfragen kommen nur vom Supervisor (172.30.32.2) und tragen die HA-Benutzer-ID.
    const fromSupervisor = (req.socket.remoteAddress ?? "").endsWith("172.30.32.2");
    const haUser = req.headers["x-remote-user-id"];
    if (fromSupervisor && typeof haUser === "string") return (await listUsers()).find((u) => u.ha_user_id === haUser) ?? null;
    return null;
  };

  const conversations = new Conversations(config.dataDir);
  const overviewEvents = new Map<string, { at: number; events: unknown[] }>();
  // Alte Gespräche bekommen einmalig Themen-Titel (im Hintergrund)
  setTimeout(() => void conversations.backfillTitles(config).catch(() => undefined), 60_000);
  const memory = new LongMemory(config);
  listUsers().then((u) => memory.backfill(u)).catch(() => undefined);
  /** Gesprächspartner je Gespräch (Agent, der zuletzt allein geantwortet hat) */
  // Auf dem Pi gespeichert: nach einem Add-on-Update (Neustart) antwortete sonst wieder Harvey in der dritten Person
  const speakerFile = join(config.dataDir, "conversation-speakers.json");
  const convSpeaker = new Map<string, string>(Object.entries((() => { try { return JSON.parse(readFileSync(speakerFile, "utf8")) as Record<string, string>; } catch { return {}; } })()));
  const saveSpeakers = () => { try { writeFileSync(speakerFile, JSON.stringify(Object.fromEntries([...convSpeaker.entries()].slice(-500)))); } catch { /* egal */ } };
  const jobs = new ChatJobs(async (job) => {
    const target = (await listUsers()).find((u) => u.id === job.userId);
    if (!target?.notify_service) return;
    const text = job.status === "done" ? job.reply ?? "" : `Das hat nicht geklappt: ${job.error}`;
    // Antwort auf eine eigene Frage: direkt zustellen, nicht einsortieren
    await ha.notify(target.notify_service, sender("koordinator", "Antwort"), text.slice(0, 1500));
  });

  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", "http://localhost");
      const path = url.pathname.replace(/\/+$/, "") || "/";
      if (req.method === "GET" && path === "/") {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(CHAT_PAGE);
        return;
      }
      if (path.endsWith("/api/health")) return json(res, 200, { ok: true, version: process.env.HAUSGEIST_VERSION ?? "dev" });

      // Couchpotato-Fernseher: eigene Geräteschlüssel statt Benutzeranmeldung
      if (path.includes("/api/tv/")) {
        const tv = it.tv;
        const tvPath = path.slice(path.indexOf("/api/tv/") + 7);
        if (req.method === "POST" && tvPath === "/pair") {
          const b = await readBody(req);
          try { return json(res, 200, tv.startPairing(String(b.name ?? ""), String(b.model ?? ""))); }
          catch (e) { return json(res, (e as { status?: number }).status ?? 400, { error: (e as Error).message }); }
        }
        const pm = tvPath.match(/^\/pair\/([\w-]{36})$/);
        if (req.method === "GET" && pm) return json(res, 200, tv.pollPairing(pm[1]));
        const dev = tv.authenticate(req.headers.authorization);
        if (!dev) return json(res, 401, { error: "Fernseher nicht gekoppelt" });
        if (req.method === "GET" && tvPath === "/next") {
          const wait = Math.min(Math.max(Number(url.searchParams.get("wait") ?? 25), 1), 30) * 1000;
          let closed = false;
          req.on("close", () => { closed = true; });
          const cmd = await tv.next(dev, wait);
          if (closed && cmd) { tv.result(dev, cmd.id, undefined, "Verbindung zum Fernseher abgebrochen"); return; }
          return cmd ? json(res, 200, cmd) : json(res, 200, { id: null, name: dev.name });
        }
        // Sleep-Timer abgelaufen: das hinterlegte Gerät (Beamer, Steckdose …) ausschalten
        if (req.method === "POST" && tvPath === "/event") {
          const b = await readBody(req);
          if (b.type !== "sleep") return json(res, 200, { ok: false });
          if (!dev.offEntity) return json(res, 200, { ok: false, reason: "Kein Gerät zum Ausschalten hinterlegt" });
          try {
            await ha.callService(dev.offEntity.split(".")[0], "turn_off", { entity_id: dev.offEntity });
            return json(res, 200, { ok: true, off: dev.offEntity });
          } catch (e) {
            return json(res, 200, { ok: false, reason: (e as Error).message });
          }
        }
        if (req.method === "POST" && tvPath === "/result") {
          const b = await readBody(req, 200_000);
          tv.result(dev, String(b.id ?? ""), b.result, typeof b.error === "string" ? b.error : undefined);
          return json(res, 200, { ok: true });
        }
        return json(res, 404, { error: "Unbekannt" });
      }

      let user: AppUser | null;
      try {
        user = await resolveUser(req);
      } catch (e) {
        if (e instanceof AuthUnavailable) return json(res, 503, { error: "Anmeldung kann gerade nicht geprüft werden – gleich nochmal versuchen" });
        throw e;
      }
      if (!user) return json(res, 401, { error: "Nicht angemeldet oder nicht als Haushaltsmitglied eingetragen." });

      if (req.method === "GET" && path.endsWith("/api/me")) return json(res, 200, { id: user.id, name: user.name, role: user.role });

      // ── Bilder des Agenten-Teams (auf dem Pi unter /data/avatars) ─────────
      if (req.method === "GET" && path.endsWith("/api/team")) {
        return json(res, 200, { avatars: teamAvatars(config.dataDir), names: Object.fromEntries(Object.entries(AGENT_PERSONAS).map(([k, p]) => [k, p.name])), defaults: DEFAULT_NAMES });
      }
      // Shop-Zugänge (eigene, für den Shop-Browser). Passwörter gehen nur hinein, nie heraus.
      if (path.endsWith("/api/shop-logins") || path.includes("/api/shop-logins/")) {
        if (!it.vault) return json(res, 503, { error: "Shop-Browser nicht verfügbar" });
        if (user.role === "child") return json(res, 403, { error: "Nur für Erwachsene" });
        if (req.method === "GET") return json(res, 200, { logins: it.vault.list(user.id) });
        if (req.method === "PUT") {
          const b = await readBody(req, 4000);
          const domain = String(b.domain ?? "").trim().toLowerCase().replace(/^https?:\/\//, "").replace(/^www\./, "").replace(/\/.*$/, "");
          if (!/^[a-z0-9.-]+\.[a-z]{2,}$/.test(domain)) return json(res, 400, { error: "Adresse wie otto.de angeben" });
          if (/(^|\.)amazon\./.test(domain)) return json(res, 400, { error: "Amazon bedient der Browser nicht." });
          if (!b.username || !b.password) return json(res, 400, { error: "Benutzername und Passwort fehlen" });
          it.vault.set(user.id, domain, String(b.username), String(b.password));
          return json(res, 200, { ok: true });
        }
        const dm = path.match(/\/api\/shop-logins\/([a-z0-9.-]+)$/);
        if (req.method === "DELETE" && dm) return json(res, 200, { ok: it.vault.remove(user.id, dm[1]) });
        return json(res, 405, { error: "Methode nicht erlaubt" });
      }
      const nameMatch = path.match(/\/api\/team\/([a-z]{2,20})\/name$/);
      if (req.method === "PUT" && nameMatch && Object.hasOwn(AGENT_PERSONAS, nameMatch[1])) {
        if (user.role !== "admin") return json(res, 403, { error: "Nur der Admin kann Namen des Teams ändern." });
        const b = await readBody(req, 2000);
        try { return json(res, 200, { ok: true, name: setAgentName(nameMatch[1], String(b.name ?? "")) }); }
        catch (e) { return json(res, 400, { error: e instanceof Error ? e.message : String(e) }); }
      }
      const avatarMatch = path.match(/\/api\/team\/([a-z]{2,20})\/avatar$/);
      if (avatarMatch && Object.hasOwn(AGENT_PERSONAS, avatarMatch[1])) {
        const file = join(config.dataDir, "avatars", `${avatarMatch[1]}.jpg`);
        if (req.method === "GET") {
          if (!existsSync(file)) return json(res, 404, { error: "Kein Bild" });
          res.writeHead(200, { "Content-Type": "image/jpeg", "Cache-Control": "private, max-age=86400" });
          return res.end(readFileSync(file));
        }
        if (req.method === "PUT" || req.method === "DELETE") {
          if (user.role !== "admin") return json(res, 403, { error: "Nur der Admin kann Bilder des Teams ändern." });
          if (req.method === "DELETE") {
            try { unlinkSync(file); } catch { /* war keins */ }
            void publishAvatar(config.dataDir, avatarMatch[1], null);
            return json(res, 200, { ok: true });
          }
          const b = await readBody(req, 1_200_000);
          const data = Buffer.from(String(b.jpeg_base64 ?? ""), "base64");
          // Nur echte JPEGs (FF D8 FF) bis 800 KB
          if (data.length < 200 || data.length > 800_000 || data[0] !== 0xff || data[1] !== 0xd8 || data[2] !== 0xff) return json(res, 400, { error: "Bitte ein JPEG bis 800 KB schicken." });
          mkdirSync(join(config.dataDir, "avatars"), { recursive: true });
          writeFileSync(file, data);
          void publishAvatar(config.dataDir, avatarMatch[1], data);
          return json(res, 200, { ok: true, version: Date.now() });
        }
      }

      if (req.method === "POST" && path.endsWith("/api/reset")) {
        master.resetSession(user.id);
        conversations.startNew(user.id);
        return json(res, 200, { ok: true });
      }

      if (req.method === "POST" && path.endsWith("/api/chat")) {
        // Bis zu 5 Anhänge (Fotos, Scans, PDFs) à 10 MB, base64-kodiert.
        const body = await readBody(req, 75_000_000);
        const message = String(body.message ?? "").trim();
        const raw = Array.isArray(body.attachments) ? (body.attachments as { name?: string; mime?: string; data?: string }[]) : [];
        if (raw.length > 5) return json(res, 400, { error: "Höchstens 5 Anhänge" });
        const attachments: ChatAttachment[] = [];
        for (const a of raw) {
          const mime = String(a.mime ?? "");
          if (!isSupportedMime(mime)) return json(res, 400, { error: `Dateityp ${mime} wird nicht unterstützt (PDF, JPEG, PNG)` });
          const data = Buffer.from(String(a.data ?? ""), "base64");
          if (data.length === 0 || data.length > 10_000_000) return json(res, 400, { error: "Datei leer oder größer als 10 MB" });
          const name = String(a.name ?? "datei").replace(/[^\w.\- äöüÄÖÜß]+/g, "_").slice(0, 100);
          const up = saveUpload(data, name, mime, user.id);
          attachments.push({ uploadId: up.id, name, mime, data });
        }
        if (!message && attachments.length === 0) return json(res, 400, { error: "message fehlt" });
        // Gesprächsverlauf: Nachricht ins gewünschte bzw. aktuelle Gespräch, Antwort ebenso.
        let conv = await conversations.resolve(user.id, typeof body.conversation_id === "string" ? body.conversation_id : null,
          () => master.takeLegacySession(user.id));
        // Neuer Chat zu einem Thema, das es schon gibt (z. B. Aktien)? Dann im bestehenden Gespräch weiter.
        let merged = false;
        if (message) {
          const { count } = await db().from("conversation_messages").select("id", { count: "exact", head: true }).eq("conversation_id", conv.id);
          if (!count) {
            const hit = await topicRouter(config).match(user.id, addressedAgent(message) ?? "koordinator", "", message, { exclude: conv.id, strict: true }).catch(() => null);
            if (hit) {
              await conversations.remove(conv.id, user.id).catch(() => undefined);
              conv = hit;
              conversations.setCurrent(user.id, hit.id);
              merged = true;
            }
          }
        }
        const shown = [message, ...attachments.map((a) => `📎 ${a.name}`)].filter(Boolean).join("\n");
        await conversations.add(conv, "me", shown);
        // Ältere Gespräche nicht samt aller Werkzeug-Ausgaben fortsetzen (teuer), sondern mit kurzem Textverlauf neu beginnen
        const fresh = conv.updated_at && Date.now() - Date.parse(conv.updated_at) < 20 * 60_000;
        let streamJob: { id: string } | null = null;
        const agentsUsed: string[] = [];
        const streaming = body.stream === true && body.async === true;
        const work = master.chat(user, message.slice(0, 8000), attachments, {
          id: fresh ? conv.session_id : null,
          save: (sid) => conversations.setSession(conv, sid),
          history: () => conversations.historyText(conv.id),
        }, {
          voice: body.voice === true,
          speaker: convSpeaker.get(conv.id),
          onAgent: (a) => agentsUsed.push(a),
          onText: streaming ? (d) => { if (streamJob) jobs.pushText(streamJob.id, d); } : undefined,
        }).then(
          async (reply) => {
            await conversations.add(conv, "ghost", reply).catch(() => undefined);
            // Wer hat geantwortet? Genau ein Fachagent → er bleibt im Gespräch; sonst Harvey
            const spec = [...new Set(agentsUsed.filter((a) => a !== "koordinator"))];
            // Mehrere Agenten waren nur Helfer, wenn der bisherige Gesprächspartner dabei war – dann bleibt er
            const prev = convSpeaker.get(conv.id);
            if (spec.length === 1) convSpeaker.set(conv.id, spec[0]);
            else if (!(prev && spec.includes(prev))) convSpeaker.delete(conv.id);
            saveSpeakers();
            // Langzeitgedächtnis im Hintergrund – gilt danach in jedem Gespräch
            memory.learn(user.id, user.name, message, reply, conv.id);
            void conversations.autoTitle(conv, config, agentsUsed).catch(() => undefined);
            return reply;
          },
          async (e) => { await conversations.add(conv, "error", e instanceof Error ? e.message : String(e)).catch(() => undefined); throw e; },
        );

        // App: Anfrage als Auftrag – läuft weiter, auch wenn die App in den Hintergrund geht.
        if (body.async === true) {
          const job = jobs.start(user.id, work, agentsUsed);
          streamJob = job;
          // Sprachchat: sofort die Auftrags-ID, der Text kommt über /stream
          if (streaming) return json(res, 200, { pending: true, job_id: job.id, conversation_id: conv.id, merged });
          const done = await jobs.wait(job.id, user.id, 25_000);
          if (done && done.status === "done") return json(res, 200, { reply: done.reply, job_id: job.id, conversation_id: conv.id, merged, agents: agentsUsed });
          if (done && done.status === "error") return json(res, 500, { error: done.error, job_id: job.id, conversation_id: conv.id, merged });
          return json(res, 200, { pending: true, job_id: job.id, conversation_id: conv.id, merged });
        }

        // Siri & Co. können nicht lange warten: nach 20 s kommt die Antwort per Mitteilung.
        if (body.push_if_slow === true) {
          const timeout = new Promise<null>((r) => setTimeout(() => r(null), 20_000));
          const reply = await Promise.race([work, timeout]);
          if (reply !== null) return json(res, 200, { reply });
          work.then(async (r) => {
            if (user.notify_service) await ha.notify(user.notify_service, sender("koordinator", "Antwort"), r.slice(0, 1500));
          }).catch((e) => log.error("Späte Antwort fehlgeschlagen", e));
          return json(res, 200, { reply: "Das dauert etwas länger – ich schicke dir die Antwort als Mitteilung.", pending: true });
        }
        return json(res, 200, { reply: await work });
      }

      // ── Standort aus der App (auch ohne VPN) ─────────────────────────
      if (req.method === "GET" && path.endsWith("/api/places")) {
        return json(res, 200, { places: places(await ha.states()) });
      }
      if (req.method === "POST" && path.endsWith("/api/location")) {
        const b = await readBody(req);
        const lat = Number(b.lat), lon = Number(b.lon);
        if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) return json(res, 400, { error: "Ungültige Position" });
        const zone = zoneAt({ lat, lon }, places(await ha.states().catch(() => [])));
        it.positions.update(user.id, { lat, lon, accuracy: Number(b.accuracy) || undefined }, zone);
        // Ziele, für die die App mit Apple Karten die Fahrzeit rechnen soll
        return json(res, 200, { ok: true, zone, trips: it.positions.wanted(user.id) });
      }
      if (req.method === "POST" && path.endsWith("/api/location/etas")) {
        const b = await readBody(req);
        if (!Array.isArray(b.etas)) return json(res, 400, { error: "etas fehlt" });
        it.positions.setEtas(user.id, b.etas.slice(0, 10));
        return json(res, 200, { ok: true });
      }
      if (req.method === "POST" && path.endsWith("/api/location/zone")) {
        const b = await readBody(req);
        const event = b.event === "enter" ? "enter" : b.event === "leave" ? "leave" : null;
        if (!event || typeof b.zone !== "string") return json(res, 400, { error: "zone und event (enter/leave) angeben" });
        it.positions.zoneEvent(user.id, b.zone, event);
        return json(res, 200, { ok: true });
      }
      if (req.method === "DELETE" && path.endsWith("/api/location")) {
        it.positions.clear(user.id);
        return json(res, 200, { ok: true });
      }

      // ── Gedächtnis ansehen/löschen ───────────────────────────────────
      if (req.method === "GET" && path.endsWith("/api/memories")) {
        const { data } = await db().from("memories").select("id, text, updated_at").eq("user_id", user.id).order("updated_at", { ascending: false });
        return json(res, 200, { memories: data ?? [] });
      }
      const memMatch = path.match(/\/api\/memories\/([0-9a-f-]{36})$/);
      if (req.method === "DELETE" && memMatch) {
        await db().from("memories").delete().eq("id", memMatch[1]).eq("user_id", user.id);
        return json(res, 200, { ok: true });
      }
      if (req.method === "DELETE" && path.endsWith("/api/memories")) {
        await db().from("memories").delete().eq("user_id", user.id);
        return json(res, 200, { ok: true });
      }

      // ── Gesprächsverlauf ──────────────────────────────────────────────
      if (req.method === "GET" && path.endsWith("/api/conversations")) {
        return json(res, 200, { conversations: await conversations.list(user.id) });
      }
      const convMatch = path.match(/\/api\/conversations\/([0-9a-f-]{36})(\/open)?$/);
      if (convMatch && req.method === "GET") {
        const msgs = await conversations.messages(convMatch[1], user.id);
        const conv = msgs ? await conversations.get(convMatch[1], user.id) : null;
        return msgs ? json(res, 200, { messages: msgs, category: displayCategory(conv?.category) }) : json(res, 404, { error: "Gespräch nicht gefunden" });
      }
      if (convMatch && convMatch[2] && req.method === "POST") {
        const c = await conversations.get(convMatch[1], user.id);
        if (!c) return json(res, 404, { error: "Gespräch nicht gefunden" });
        await conversations.resolve(user.id, c.id);
        return json(res, 200, { ok: true });
      }
      if (convMatch && req.method === "DELETE") {
        return (await conversations.remove(convMatch[1], user.id)) ? json(res, 200, { ok: true }) : json(res, 404, { error: "Gespräch nicht gefunden" });
      }

      const jobMatch = path.match(/\/api\/chat\/jobs\/([0-9a-f-]{36})$/);
      if (req.method === "GET" && jobMatch) {
        const wait = Math.min(Number(new URL(req.url ?? "/", "http://x").searchParams.get("wait") ?? 0) || 0, 25) * 1000;
        const job = await jobs.wait(jobMatch[1], user.id, wait);
        if (!job) return json(res, 404, { error: "Auftrag unbekannt (Hausgeist wurde evtl. neu gestartet)" });
        return json(res, 200, { status: job.status, reply: job.reply ?? null, error: job.error ?? null, agents: job.agents ?? [], at: job.finished ? new Date(job.finished).toISOString() : null });
      }
      // Sprachchat: Antwort als Ereignisstrom (Server-Sent Events) – Text, sobald er entsteht
      const sm = path.match(/\/api\/chat\/jobs\/([\w-]{36})\/stream$/);
      if (req.method === "GET" && sm) {
        res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive", "X-Accel-Buffering": "no" });
        const send = (e: unknown) => res.write(`data: ${JSON.stringify(e)}\n\n`);
        const ping = setInterval(() => res.write(": ping\n\n"), 15_000);
        let unsub: (() => void) | undefined;
        const end = () => { clearInterval(ping); unsub?.(); res.end(); };
        unsub = jobs.subscribe(sm[1], user.id, (e) => { send(e); if (e.t !== "text") end(); });
        if (!unsub) { send({ t: "error", error: "Auftrag unbekannt" }); end(); }
        req.on("close", () => { clearInterval(ping); unsub?.(); });
        return;
      }
      if (req.method === "GET" && path.endsWith("/api/chat/jobs")) {
        return json(res, 200, { jobs: jobs.open(user.id).map((j) => ({ id: j.id, status: j.status })) });
      }

      // ── Startseite „Zuhause“: Freigaben, nächste Termine, Energie, letzte Gespräche ──
      if (req.method === "GET" && path.endsWith("/api/overview")) {
        const now = Date.now();
        const [approvals, events, energy, recent] = await Promise.all([
          (async () => {
            if (user.role === "child") return 0;
            const [{ count: p }, { count: a }] = await Promise.all([
              db().from("approvals").select("id", { count: "exact", head: true }).eq("status", "pending"),
              db().from("actions").select("id", { count: "exact", head: true }).eq("status", "pending"),
            ]);
            return (p ?? 0) + (a ?? 0);
          })().catch(() => 0),
          (async () => {
            const cal = it.calendar;
            if (!cal?.enabled) return null;
            const hit = overviewEvents.get(user.id);
            if (hit && now - hit.at < 120_000) return hit.events;
            const evs = await cal.events(new Date(now - 3_600_000).toISOString(), new Date(now + 48 * 3_600_000).toISOString());
            const list = evs
              .filter((e) => !e.private_to || e.private_to === user.id)
              .filter((e) => (e.allDay ? new Date(e.start).getTime() + 86_400_000 : new Date(e.end ?? e.start).getTime()) > now)
              .sort((x, y) => x.start.localeCompare(y.start))
              .slice(0, 5)
              .map((e) => ({ title: e.title, start: e.start, end: e.end, all_day: e.allDay, location: e.location, calendar: e.calendar, color: cal.colorOf(e.calendar) ?? null }));
            overviewEvents.set(user.id, { at: now, events: list });
            return list;
          })().catch(() => null),
          (async () => {
            const out: Record<string, { value: number; unit: string | null }> = {};
            const wanted = Object.entries(config.energy ?? {}).filter(([, id]) => id);
            if (!wanted.length) return null;
            // Ein Abruf für alle Sensoren statt einer Anfrage pro Sensor
            const all = new Map((await ha.states()).map((s) => [s.entity_id, s]));
            for (const [key, id] of wanted) {
              const st = all.get(id as string) ?? null;
              const v = st ? Number(st.state) : NaN;
              if (Number.isFinite(v)) out[key] = { value: v, unit: (st?.attributes.unit_of_measurement as string | undefined) ?? null };
            }
            return Object.keys(out).length ? out : null;
          })().catch(() => null),
          conversations.list(user.id, 3).catch(() => []),
        ]);
        return json(res, 200, {
          approvals, events, energy,
          recent: recent.map((c) => ({ id: c.id, title: c.title, category: c.category, updated_at: c.updated_at })),
        });
      }

      if (req.method === "GET" && path.endsWith("/api/approvals")) {
        if (user.role === "child") return json(res, 200, { payments: [], actions: [] });
        const [{ data: pays }, { data: acts }] = await Promise.all([
          db().from("approvals")
            .select("id, amount_cents, iban, reference, payee_status, created_at, accounts(label, holder_id), invoices(issuer, due_date, recipient_name, review_note)")
            .eq("status", "pending").order("created_at"),
          db().from("actions").select("id, kind, summary, amount_cents, payload, created_at").eq("status", "pending").order("created_at"),
        ]);
        const payments = (pays ?? []).filter((p) => {
          // Zahlungen von persönlichen Konten anderer bleiben unsichtbar
          const acc = p.accounts as unknown as { holder_id: string | null } | null;
          return !acc?.holder_id || acc.holder_id === user.id;
        }).map((p) => {
          const inv = p.invoices as unknown as { issuer: string; due_date: string | null; recipient_name: string | null; review_note: string | null } | null;
          const acc = p.accounts as unknown as { label: string; holder_id: string | null } | null;
          return {
            id: p.id, issuer: inv?.issuer ?? "?", amount_cents: p.amount_cents, iban: p.iban, reference: p.reference,
            payee_status: p.payee_status, due_date: inv?.due_date ?? null, recipient_name: inv?.recipient_name ?? null,
            note: inv?.review_note ?? null, account: acc?.label ?? null, created_at: p.created_at,
            can_decide: canApprove(user, { amount_cents: p.amount_cents, payee_status: p.payee_status, account_holder_id: acc?.holder_id ?? null }).allowed,
          };
        });
        const actionList = [];
        for (const a of acts ?? []) {
          actionList.push({
            id: a.id, kind: a.kind, summary: a.summary, amount_cents: a.amount_cents, created_at: a.created_at,
            can_decide: await actions.canDecide(user, a),
          });
        }
        return json(res, 200, { payments, actions: actionList });
      }

      // ── Geräte für Push-Nachrichten ──
      if (path.endsWith("/api/devices") && (req.method === "POST" || req.method === "DELETE")) {
        const body = await readBody(req);
        const token = String(body.token ?? "");
        if (!/^[0-9a-f]{64,200}$/i.test(token)) return json(res, 400, { error: "Ungültiges Geräte-Token" });
        if (req.method === "DELETE") {
          await db().from("push_devices").delete().eq("token", token).eq("user_id", user.id);
          invalidateUsers();
          return json(res, 200, { ok: true });
        }
        const environment = body.environment === "sandbox" ? "sandbox" : "production";
        const { error } = await db().from("push_devices").upsert(
          { token, environment, user_id: user.id, platform: "ios", updated_at: new Date().toISOString() },
          { onConflict: "token" },
        );
        if (error) throw error;
        invalidateUsers();
        return json(res, 200, { ok: true });
      }

      // ── Knopf direkt in der Mitteilung (Freigeben/Ablehnen) ──
      if (req.method === "POST" && path.endsWith("/api/push-action")) {
        const body = await readBody(req);
        const action = String(body.action ?? "");
        const fb = action.match(/^HG_FB_(YES|NO):([0-9a-f-]{36})$/);
        if (fb) {
          const h = proactiveHub?.feedback(user.id, fb[2], fb[1] === "YES");
          return json(res, h ? 200 : 404, { ok: Boolean(h), message: h ? (fb[1] === "YES" ? "Danke – solche Hinweise bekommst du weiter." : "Verstanden – solche Hinweise gibt es seltener.") : "Hinweis nicht gefunden" });
        }
        const pm = action.match(/^(HG_APPROVE|HG_REJECT|HG_ACT_OK|HG_ACT_NO):([0-9a-f-]{36})$/);
        if (!pm) return json(res, 400, { error: "Unbekannte Aktion" });
        const approve = pm[1] === "HG_APPROVE" || pm[1] === "HG_ACT_OK";
        const r = pm[1].startsWith("HG_ACT") ? await actions.decide(user, pm[2], approve) : await finance.decide(user, pm[2], approve);
        return json(res, r.ok ? 200 : 409, r);
      }

      const m = path.match(/\/api\/approvals\/(payment|action)\/([0-9a-f-]{36})$/);
      if (req.method === "POST" && m) {
        const body = await readBody(req);
        if (typeof body.approve !== "boolean") return json(res, 400, { error: "approve (true/false) fehlt" });
        const r = m[1] === "payment" ? await finance.decide(user, m[2], body.approve) : await actions.decide(user, m[2], body.approve);
        return json(res, r.ok ? 200 : 409, r);
      }

      // Fernseher verwalten (Admin)
      if (path.includes("/api/admin/tvs")) {
        if (user.role !== "admin") return json(res, 403, { error: "Nur für den Admin." });
        const rest = path.slice(path.indexOf("/api/admin/tvs") + 14);
        try {
          if (req.method === "GET" && rest === "") return json(res, 200, { tvs: it.tv.list() });
          if (req.method === "POST" && rest === "/confirm") {
            const b = await readBody(req);
            const d = it.tv.confirm(String(b.code ?? ""), typeof b.name === "string" ? b.name : undefined);
            return json(res, 200, { id: d.id, name: d.name });
          }
          const m = rest.match(/^\/([\w-]{36})$/);
          if (m && req.method === "DELETE") { it.tv.remove(m[1]); return json(res, 200, { ok: true }); }
          if (m && req.method === "PUT") {
            const b = await readBody(req);
            if (typeof b.name === "string") it.tv.rename(m[1], b.name);
            if ("off_entity" in b) it.tv.setOffEntity(m[1], typeof b.off_entity === "string" ? b.off_entity : null);
            return json(res, 200, { ok: true });
          }
        } catch (e) { return json(res, 400, { error: (e as Error).message }); }
        return json(res, 404, { error: "Unbekannt" });
      }

      if (await handleAdmin(req, res, path, user, { config, settings, ha, fints, fritz: it.fritz, pc: it.pc, bring: it.bring, banking: it.banking, calendar: it.calendar, selfTest: it.selfTest, spending: it.spending, json, readBody: (r) => readBody(r) })) return;

      json(res, 404, { error: "Nicht gefunden" });
    } catch (e) {
      log.error("Anfrage fehlgeschlagen", e);
      json(res, 500, { error: e instanceof Error ? e.message : "Fehler" });
    }
  });
  server.requestTimeout = 12 * 60_000; // Freigabe in der Banking-App darf bis zu 10 Minuten dauern
  server.listen(8099, () => log.info("API auf Port 8099"));
}
