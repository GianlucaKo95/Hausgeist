import { sender, agentForHint } from "./agent-names.js";
import Anthropic from "@anthropic-ai/sdk";
import { z } from "zod";
import type { Config } from "./config.js";
import type { HomeAssistant } from "../adapters/homeassistant.js";
import type { ToolContext } from "../tools/context.js";
import type { MasterAgent } from "../agents/master.js";
import type { CalendarEvent } from "../adapters/calendar.js";
import { Conversations } from "./conversations.js";
import { db, listUsers, audit } from "./db.js";
import type { AppUser } from "./checks.js";
import { fetchWeather, homeCoords, type Weather } from "./weather.js";
import { Travel, isOnlineLocation, distanceM } from "./location.js";
import { berlinDay, splitKind, type ProactiveHub } from "./proactive.js";
import { berlinIso, parseBerlin, clockTime } from "./time.js";
import { logger } from "./log.js";
import { backgroundSlot } from "./agent-slots.js";

const log = logger("mitdenken");

type HaState = { entity_id: string; state: string; attributes: Record<string, unknown> };

export const FEEDBACK_YES = "HG_FB_YES:";
export const FEEDBACK_NO = "HG_FB_NO:";

const berlinClock = (d: Date) => clockTime(d);
const dayName = (d: Date) => new Intl.DateTimeFormat("de-DE", { timeZone: "Europe/Berlin", weekday: "long" }).format(d);

/** Gehört der Termin dieser Person (eigener, gemeinsamer oder persönlicher iCloud-Kalender)? */
export function eventFor(u: AppUser, e: CalendarEvent, ownerOf: (cal: string) => string | null): boolean {
  if (e.private_to) return e.private_to === u.id;
  const owner = ownerOf(e.calendar);
  return !owner || owner === "shared" || owner.toLowerCase() === u.name.toLowerCase() || owner === u.id;
}

/** Ladestand und Reichweite des Autos aus Home Assistant (MG-Add-on und ähnliche). */
export function carStatus(states: HaState[]): { soc: number | null; rangeKm: number | null; defroster: boolean } {
  const num = (s?: HaState) => (s && Number.isFinite(Number(s.state)) ? Number(s.state) : null);
  const name = (s: HaState) => `${s.entity_id} ${String(s.attributes.friendly_name ?? "")}`.toLowerCase();
  const sensors = states.filter((s) => s.entity_id.startsWith("sensor."));
  const car = (s: HaState) => /\bmg|mg5|mg4|zs ev|auto|fahrzeug|vehicle|car\b/.test(name(s));
  const soc = sensors.find((s) => car(s) && /soc|state of charge|state_of_charge|ladestand|battery level|battery_level/.test(name(s)) && s.attributes.unit_of_measurement === "%");
  const range = sensors.find((s) => car(s) && /range|reichweite/.test(name(s)) && /km/i.test(String(s.attributes.unit_of_measurement ?? "")));
  const defroster = states.some((s) => /defroster|scheibenheizung/.test(name(s)));
  return { soc: num(soc), rangeKm: num(range), defroster };
}

/**
 * Proaktive Routinen: Mitdenk-Runden (Agent schaut über alles und meldet sich nur bei echtem Nutzen),
 * kombinierte Hinweise (Regen + Termin, Frost + Auto, Akku + lange Fahrt, Geburtstage) und
 * Nachhaken offener Punkte aus Gesprächen. Alles läuft durch dasselbe Budget und dieselbe Nachtruhe.
 */
export class ProactiveRoutines {
  private convs: Conversations;
  private travel: Travel;
  private weatherCache: { at: number; w: Weather } | null = null;

  constructor(
    private readonly config: Config,
    private readonly ha: HomeAssistant,
    private readonly base: Omit<ToolContext, "user">,
    private readonly hub: ProactiveHub,
    private readonly llm: Anthropic,
    private readonly master: () => MasterAgent | undefined,
  ) {
    this.convs = new Conversations(config.dataDir ?? "/data");
    this.travel = new Travel(config.dataDir ?? "/data");
  }

  private async adults(): Promise<AppUser[]> {
    return (await listUsers()).filter((u) => u.role !== "child");
  }

  private async weather(states: HaState[]): Promise<Weather | null> {
    if (this.weatherCache && Date.now() - this.weatherCache.at < 30 * 60_000) return this.weatherCache.w;
    const home = homeCoords(states as Parameters<typeof homeCoords>[0]);
    if (!home) return null;
    try {
      const w = await fetchWeather(home, 3);
      this.weatherCache = { at: Date.now(), w };
      return w;
    } catch (e) {
      log.warn("Wetter nicht abrufbar", e);
      return null;
    }
  }

  /** Hinweis als neues Gespräch zustellen – mit Knöpfen „Hilfreich“/„Nicht nötig“ in der Mitteilung. */
  async deliver(u: AppUser, kind: string, key: string, text: string, existingConv?: { id: string }): Promise<boolean> {
    if (!this.hub.allowed(u.id, kind, key)) {
      if (existingConv) await this.convs.remove(existingConv.id, u.id).catch(() => undefined);
      return false;
    }
    // Kein eigenes Gespräch mehr: Die Mitteilung wird – falls sie überhaupt rausgeht – im Gespräch zum selben Thema abgelegt.
    if (existingConv) await this.convs.remove(existingConv.id, u.id).catch(() => undefined);
    const convId: string | undefined = undefined;
    const hint = this.hub.record({ user_id: u.id, kind, key, text, conv_id: convId });
    const plain = text.replace(/[*_#`>]/g, "").replace(/\s+/g, " ");
    if (u.notify_service) {
      await this.ha.notify(u.notify_service, sender(agentForHint(kind)), plain.length > 220 ? `${plain.slice(0, 217)}…` : plain, [
        { action: `${FEEDBACK_YES}${hint.id}`, title: "Hilfreich" },
        { action: `${FEEDBACK_NO}${hint.id}`, title: "Nicht nötig" },
      ]).catch((e) => log.warn(`Mitteilung an ${u.name} fehlgeschlagen`, e));
    }
    await audit({ agent: "routine", action: "proactive", level: 0, result: kind, user_id: u.id, detail: { key: key.slice(0, 120) } });
    return true;
  }

  // ── Mitdenk-Runde ───────────────────────────────────────────────────────
  async thinkAlong(slot: string): Promise<void> {
    const master = this.master();
    if (!master || !this.hub.enabled) return;
    const now = new Date();
    for (const u of await this.adults()) {
      if (this.hub.budgetLeft(u.id, now) <= 0) continue;
      for (let i = 0; i < 30 && master.isBusy(u.id); i++) await new Promise((r) => setTimeout(r, 10_000));
      if (master.isBusy(u.id)) continue; // gerade im Gespräch – nicht dazwischenfunken
      const already = this.hub.today(u.id, now);
      const due = this.hub.dueFollowUps(u.id, now);
      const learning = this.hub.learning(u.id);
      const prompt = `[Mitdenk-Runde ${slot} – ${dayName(now)}, ${berlinIso(now)}. Niemand hat dich gefragt; du schaust von dir aus, wo du ${u.name} jetzt konkret helfen kannst.]
Prüfe kurz und gezielt (höchstens 6 Werkzeug-Aufrufe), was in den nächsten ~36 Stunden ansteht und wo du vorausdenken kannst:
- Termine (${u.name} und gemeinsam): Vorbereitung, Fahrt, Kollisionen, Dinge mitnehmen
- Wetter in Verbindung mit Plänen (Regen, Frost, Hitze, Sturm)
- Fristen, offene Rechnungen/Freigaben, wichtige ungelesene Mails
- Geld (über finance: bank_overview, bank_transactions): erwartete Eingänge, auf die man wartet, Rückerstattungen, Ausgaben, die aus dem Rahmen fallen – Kontostand-Warnungen, doppelte Abbuchungen und Preiserhöhungen meldet ein eigener Abgleich, die nicht wiederholen
- Haus und Auto (Ladestand vor Fahrten, Geräte, Energie), Einkaufsliste
${due.length ? `\nNachhaken – das ist offen geblieben, prüf den Stand und greif es auf, wenn es noch aktuell ist:\n${due.map((f) => `- ${f.about}`).join("\n")}\n` : ""}
${already.length ? `Heute schon von dir aus gemeldet (nicht wiederholen):\n${already.map((h) => `- [${h.kind}] ${h.text.slice(0, 140)}`).join("\n")}\n` : ""}${learning ? `Rückmeldungen von ${u.name} zu früheren Hinweisen – richte dich danach:\n${learning}\n` : ""}
Du bist ${u.name}s persönlicher Assistent: Halte Arbeit fern. Was du ohne Freigabe darfst (nachsehen, Erinnerungen und Termine im eigenen/gemeinsamen Kalender, Einkaufsliste, Notizen, Entwürfe, Nachhaken planen, Geräte-Zeitpläne für unkritische Geräte), ERLEDIGST du jetzt direkt mit deinen Agenten, statt es anzubieten.
Die Begrenzung auf wenige Hinweise pro Tag gilt nur für Mitteilungen – Erledigen ist davon nie betroffen, also nie „Budget aufgebraucht“ als Grund nennen.
Für Termine mit Ort brauchst du keine Losfahr-Erinnerung anzulegen und keine Fahrzeit zu nennen: der Hausgeist meldet sich vor jedem Termin automatisch zur richtigen Zeit, mit der Fahrzeit vom dann aktuellen Standort (iPhone, Apple Karten mit Verkehr).
Was eine Freigabe braucht (Mail senden, bestellen, zahlen, Termine anderer), bereitest du vollständig vor und legst es zur Freigabe vor – dann reicht ${u.name} ein Tippen.
Melde dich nur, wenn du etwas erledigt oder vorbereitet hast oder ${u.name} etwas wissen/entscheiden muss, das neu und relevant ist – keine Zusammenfassungen, kein Small Talk.
Dann: eine kurze, direkte Nachricht (2–4 Sätze): zuerst was du erledigt hast („Erledigt: …“), dann was auf ${u.name} wartet (Freigabe oder eine einzige klare Frage mit Empfehlung).
Nur EIN Thema pro Mitteilung – nie Aktien und Kalender (o. Ä.) in einer Nachricht mischen; das Wichtigste gewinnt, der Rest kommt in einer späteren Runde.
Letzte Zeile: [art: stichwort] – ein Wort für die Art des Hinweises (z. B. termin, wetter, frist, rechnung, mail, auto, einkauf, haus, nachhaken).
Gibt es nichts, das sich wirklich lohnt, antworte ausschließlich mit: NICHTS`;
      let conv: Awaited<ReturnType<Conversations["createFor"]>> | null = null;
      try {
        conv = await this.convs.createFor(u.id);
        const c = conv;
        const used: string[] = ["koordinator"];
        const reply = (await backgroundSlot(`Mitdenk-Runde ${u.name}`, () => master.chat(u, prompt, [], { id: null, save: (sid) => this.convs.setSession(c, sid) }, { onAgent: (a) => used.push(a), origin: "routine" }))).trim();
        if (due.length) this.hub.completeFollowUps(due.map((f) => f.id));
        if (!reply || /^nichts\.?$/i.test(reply)) {
          await this.convs.remove(c.id, u.id);
          log.info(`Mitdenk-Runde ${slot} für ${u.name}: nichts zu melden`);
          continue;
        }
        const { text, kind } = splitKind(reply);
        if (!text || /^nichts\.?$/i.test(text)) { await this.convs.remove(c.id, u.id); continue; }
        await this.convs.add(c, "ghost", text);
        void this.convs.autoTitle(c, this.config, used, true).catch(() => undefined);
        const sent = await this.deliver(u, kind, `mitdenken|${kind}|${berlinDay(now)}|${text.slice(0, 60)}`, text, c);
        log.info(`Mitdenk-Runde ${slot} für ${u.name}: ${sent ? `gemeldet (${kind})` : `unterdrückt (${kind})`}`);
      } catch (e) {
        log.warn(`Mitdenk-Runde für ${u.name} fehlgeschlagen`, e);
        if (conv) await this.convs.remove(conv.id, u.id).catch(() => undefined);
      }
    }
  }

  // ── Kombinierte Hinweise (feste Regeln, ohne KI) ───────────────────────
  async combinedHints(): Promise<void> {
    if (!this.hub.enabled) return;
    const now = new Date();
    const clock = berlinClock(now);
    const cal = this.base.calendar;
    if (!cal.enabled) return;
    const users = (await this.adults()).filter((u) => this.hub.budgetLeft(u.id, now) > 0);
    if (!users.length) return; // Nachtruhe oder Budget aufgebraucht – nichts abfragen
    const states = (await this.ha.states()) as HaState[];
    // Geburtstage brauchen eine Woche Vorlauf, alles andere nur die nächsten zwei Tage
    const span = clock >= "09:00" && clock <= "12:00" ? 7 : 2;
    const events = await cal.events(now.toISOString(), new Date(now.getTime() + span * 86_400_000).toISOString()).catch(() => [] as CalendarEvent[]);
    const weather = await this.weather(states);
    const car = carStatus(states);
    const home = homeCoords(states as Parameters<typeof homeCoords>[0]);
    const today = berlinDay(now);
    const tomorrow = berlinDay(new Date(now.getTime() + 86_400_000));
    const owner = (c: string) => cal.ownerOf(c);

    for (const u of users) {
      const mine = events.filter((e) => eventFor(u, e, owner));

      // 1. Regen + Termin mit Ort in 1–2½ Stunden
      if (weather) {
        for (const e of mine) {
          if (e.allDay || !e.location || isOnlineLocation(e.location)) continue;
          const min = (Date.parse(e.start) - now.getTime()) / 60_000;
          if (min < 60 || min > 150) continue;
          const hour = berlinClock(new Date(e.start)).slice(0, 2);
          const h = weather.naechste_stunden.find((x) => x.zeit.slice(0, 2) === hour);
          if (!h || h.regenwahrscheinlichkeit < 60) continue;
          const place = e.location.split("\n")[0];
          await this.deliver(u, "regen", `regen|${e.uid ?? e.title}|${e.start}`,
            `Für „${e.title}“ um ${berlinClock(new Date(e.start))} (${place}) sieht es nach Regen aus (${h.regenwahrscheinlichkeit} %, ${h.wetter}). Schirm oder Jacke einpacken.`);
        }
      }

      // 2. Frost morgen früh + Auto mit Scheibenheizung (abends)
      if (weather && car.defroster && clock >= "19:00" && clock <= "21:15") {
        const t = weather.tage.find((d) => d.datum === tomorrow);
        if (t && t.min <= 0) {
          const first = mine.filter((e) => !e.allDay && e.start.slice(0, 10) === tomorrow && e.location && !isOnlineLocation(e.location))
            .sort((a, b) => a.start.localeCompare(b.start))[0];
          const when = first && berlinClock(new Date(first.start)) < "11:00"
            ? `vor „${first.title}“ (${berlinClock(new Date(first.start))}) – also etwa um ${berlinClock(new Date(Date.parse(first.start) - 45 * 60_000))}`
            : "zum Beispiel um 7:00";
          await this.deliver(u, "frost", `frost|${tomorrow}`,
            `Morgen früh wird es frostig (bis ${t.min} °C). Soll ich die Scheibenheizung vom Auto ${when} einschalten? Sag einfach die Uhrzeit oder „ja“.`);
        }
      }

      // 3. Ladestand vs. lange Fahrt (abends für morgen, morgens für heute)
      if (home && car.rangeKm !== null && ((clock >= "18:00" && clock <= "21:00") || (clock >= "07:00" && clock <= "09:30"))) {
        const day = clock < "12:00" ? today : tomorrow;
        for (const e of mine.filter((x) => !x.allDay && x.start.slice(0, 10) === day && x.location && !isOnlineLocation(x.location))) {
          const dest = e.geo ?? (await this.travel.geocode(e.location!).catch(() => null));
          if (!dest) continue;
          const km = Math.round((distanceM(home, dest) / 1000) * 1.3 * 2); // hin und zurück, Straße ≈ 1,3 × Luftlinie
          if (km < 40 || km < car.rangeKm * 0.8) continue;
          await this.deliver(u, "auto-akku", `akku|${e.uid ?? e.title}|${e.start}`,
            `Für „${e.title}“ ${day === today ? "heute" : "morgen"} sind es hin und zurück rund ${km} km – das Auto hat gerade ${car.rangeKm} km Reichweite${car.soc !== null ? ` (${car.soc} %)` : ""}. ` +
            `${day === tomorrow ? "Über Nacht laden?" : "Unterwegs laden einplanen?"} Ich kann dir eine Ladestation auf der Strecke suchen.`);
        }
      }

      // 4. Geburtstage in 2–6 Tagen (vormittags)
      if (clock >= "09:00" && clock <= "12:00") {
        for (const e of mine) {
          if (!/geburtstag|\bgeb\.|birthday|🎂/i.test(e.title)) continue;
          const days = Math.round((Date.parse(`${e.start.slice(0, 10)}T12:00:00`) - Date.parse(`${today}T12:00:00`)) / 86_400_000);
          if (!Number.isFinite(days) || days < 2 || days > 6) continue;
          const key = `geb|${e.title}|${e.start.slice(0, 10)}`;
          if (!this.hub.allowed(u.id, "geburtstag", key)) continue;
          // Erinnerung am Tag selbst gleich anlegen (Stufe 1) – nicht erst fragen
          const at = parseBerlin(`${e.start.slice(0, 10)}T09:00`);
          let reminded = false;
          if (at.getTime() > Date.now()) {
            const { error } = await db().from("reminders").upsert(
              { user_id: u.id, message: `Heute: ${e.title} – gratulieren nicht vergessen`, due_at: at.toISOString(), repeat: "none", source_key: `geb-${u.id}-${e.start.slice(0, 10)}-${e.title}`.slice(0, 200) },
              { onConflict: "source_key", ignoreDuplicates: true },
            );
            reminded = !error;
          }
          await this.deliver(u, "geburtstag", key,
            `In ${days} Tagen: ${e.title}.${reminded ? " Ich erinnere dich am Tag um 9 Uhr ans Gratulieren." : ""} Soll ich Geschenkideen passend zu Person und Budget raussuchen?`);
        }
      }
    }
  }

  // ── Nachhaken: offene Punkte aus den Gesprächen der letzten Tage ────────
  async collectOpenLoops(): Promise<void> {
    if (!this.hub.enabled) return;
    const since = new Date(Date.now() - 30 * 3_600_000).toISOString();
    for (const u of await this.adults()) {
      try {
        const { data: convs } = await db().from("conversations").select("id, title, updated_at").eq("user_id", u.id).gte("updated_at", since).limit(15);
        if (!convs?.length) continue;
        const { data: msgs } = await db().from("conversation_messages").select("conversation_id, sender, text, created_at")
          .in("conversation_id", convs.map((c) => c.id)).gte("created_at", since).order("created_at").limit(300);
        if (!msgs?.length) continue;
        const text = convs.map((c) => {
          const lines = msgs.filter((m) => m.conversation_id === c.id).map((m) => `${m.sender === "me" ? u.name : "Hausgeist"}: ${String(m.text).slice(0, 500)}`);
          return lines.length ? `## Gespräch ${c.id} „${c.title ?? ""}“\n${lines.join("\n")}` : "";
        }).filter(Boolean).join("\n\n").slice(0, 24_000);
        if (!text) continue;
        const open = this.hub.openFollowUps(u.id).map((f) => f.about);
        const res = await this.llm.messages.create({
          model: this.config.light_model,
          max_tokens: 1200,
          system: `Du findest offene Punkte in Gesprächen zwischen ${u.name} und dem Hausgeist, bei denen es hilft, später von selbst nachzuhaken:
- ${u.name} wollte etwas später erledigen, entscheiden oder Bescheid geben („mach ich später“, „muss ich noch …“, „sag ich dir morgen“)
- eine Frage des Hausgeists blieb unbeantwortet, obwohl sie wichtig war
- man wartet auf etwas Externes (Antwort, Lieferung, Rückruf, Zahlung), das nachgeprüft werden kann
Nicht: Erledigtes, Smalltalk, reine Infos, Dinge mit bereits angelegter Erinnerung oder geplantem Wecker. Lieber nichts als Unwichtiges. Höchstens 3 Punkte.
due = sinnvoller Zeitpunkt zum Nachhaken (ISO mit Zeitzone Europe/Berlin, zwischen 9 und 19 Uhr, meist am nächsten Tag).`,
          tools: [{
            name: "open_loops",
            description: "Offene Punkte zum Nachhaken",
            input_schema: {
              type: "object",
              properties: {
                items: { type: "array", items: { type: "object", properties: { about: { type: "string", description: "kurz und vollständig, worum es geht und was der Stand war" }, due: { type: "string" }, conversation_id: { type: "string" } }, required: ["about", "due"] } },
              },
              required: ["items"],
            },
          }],
          tool_choice: { type: "tool", name: "open_loops" },
          messages: [{ role: "user", content: `Jetzt: ${berlinIso(new Date())}\nSchon vorgemerkt: ${open.join(" | ") || "nichts"}\n\n${text}` }],
        });
        const block = res.content.find((b) => b.type === "tool_use");
        if (!block || block.type !== "tool_use") continue;
        const parsed = z.object({ items: z.array(z.object({ about: z.string().min(5).max(400), due: z.string(), conversation_id: z.string().optional() })).max(3) }).safeParse(block.input);
        if (!parsed.success) continue;
        for (const it of parsed.data.items) {
          let due = parseBerlin(it.due);
          if (Number.isNaN(due.getTime()) || due.getTime() < Date.now()) due = new Date(Date.now() + 18 * 3_600_000);
          const f = this.hub.addFollowUp({ user_id: u.id, about: it.about, due: due.toISOString(), conv_id: it.conversation_id });
          if (f) log.info(`Nachhaken vorgemerkt für ${u.name}: ${it.about.slice(0, 80)}`);
        }
      } catch (e) {
        log.warn(`Offene Punkte für ${u.name} nicht ermittelt`, e);
      }
    }
  }
}
