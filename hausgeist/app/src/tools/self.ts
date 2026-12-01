import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AGENT_PERSONAS, agentLabel } from "../core/agent-names.js";
import { isoDay } from "../core/time.js";
import { tool } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import { ok, safe, requireAdult, type ToolContext } from "./context.js";
import { tuningStores, describeTrigger, type Trigger } from "../core/agent-tuning.js";
import { entityAllowed } from "../core/checks.js";
import { parseBerlin, berlinText } from "../core/time.js";
import { fetchWeather, homeCoords } from "../core/weather.js";
import { Travel, whereIs } from "../core/location.js";

export const AGENT_KEYS = ["koordinator", "alle", "finance", "document", "shopping", "communication", "household", "tv", "family", "business", "it", "research"] as const;
const AGENT_NAMES: Record<string, string> = {
  ...Object.fromEntries(Object.keys(AGENT_PERSONAS).map((k) => [k, agentLabel(k)])),
  alle: "alle Agenten",
};

/**
 * Werkzeuge, die jeder Agent hat: sich selbst später wecken (proaktiv nachhaken, Gespräch beginnen)
 * und – wenn die Person es ausdrücklich sagt – das eigene Verhalten dauerhaft anpassen.
 */
export function selfTools(ctx: ToolContext) {
  const { wakeups, events, tuning } = tuningStores(ctx.config.dataDir ?? "/data");
  const isAdmin = ctx.user.role === "admin";

  return [
    tool("weather",
      "Aktuelles Wetter und Vorhersage (Stunden und bis zu 7 Tage, Regen, Wind, Frost) – zuhause, am aktuellen Standort der Person oder an einem Ort. " +
      "Immer nutzen, wenn das Wetter eine Rolle spielt (Kleidung, Ausflug, Wäsche, Garten, Auto enteisen, Fahrrad) – nie raten.",
      {
        ort: z.string().optional().describe("Stadt oder Adresse; leer = zuhause"),
        hier: z.boolean().optional().describe("true = am aktuellen Standort der Person"),
        tage: z.number().int().min(1).max(7).default(3),
      },
      safe(async (a) => {
        const states = await ctx.ha.states();
        let pos = homeCoords(states);
        let where = "zuhause";
        if (a.ort) {
          pos = await new Travel(ctx.config.dataDir ?? "/data").geocode(a.ort);
          where = a.ort;
          if (!pos) return ok(`Ort „${a.ort}“ nicht gefunden – bitte mit Stadt angeben.`);
        } else if (a.hier) {
          const w = whereIs(ctx.user, ctx.positions, states, 6 * 3_600_000);
          if (w?.pos) { pos = w.pos; where = "aktueller Standort"; }
        }
        if (!pos) return ok("Kein Ort bekannt – in Home Assistant ist kein Zuhause (zone.home) eingetragen. Bitte einen Ort nennen.");
        return ok({ ort: where, ...(await fetchWeather(pos, a.tage)) });
      })),

    tool("schedule_wakeup",
      "Dich selbst zu einem Zeitpunkt wecken, um dann selbstständig weiterzuarbeiten – z. B. nachsehen, ob eine Antwort/Zahlung/Lieferung kam, " +
      "einen Preis erneut prüfen, vor einer Frist handeln, am Morgen etwas vorbereiten. Zum Zeitpunkt läuft der Auftrag mit allen Agenten; gibt es etwas " +
      "zu sagen, beginnt der Hausgeist ein neues Gespräch mit der Person und schickt eine Mitteilung. Reine Erinnerungstexte → create_reminder.",
      {
        at: z.string().describe("ISO-Zeit mit Zeitzone, z. B. 2026-12-01T08:00:00+01:00"),
        instruction: z.string().min(5).max(1500).describe("Was du dann tun sollst – vollständig, mit allem Zusammenhang (du erinnerst dich sonst an nichts)"),
        bereich: z.enum(AGENT_KEYS).default("koordinator").describe("Welcher Bereich das plant"),
        repeat: z.enum(["none", "daily", "weekdays", "weekly"]).default("none"),
      },
      safe(async (a) => {
        const at = parseBerlin(a.at);
        if (Number.isNaN(at.getTime())) throw new Error("Zeitpunkt nicht lesbar");
        if (at.getTime() < Date.now() - 60_000) throw new Error("Zeitpunkt liegt in der Vergangenheit");
        const w = wakeups.add({ user_id: ctx.user.id, at: at.toISOString(), instruction: a.instruction, agent: a.bereich, repeat: a.repeat });
        return ok(`Geweckt wird am ${berlinText(at)}${a.repeat !== "none" ? ` (${a.repeat})` : ""} – id ${w.id}`);
      })),

    tool("wake_on_event",
      "Dich selbst wecken, sobald etwas passiert – statt zu einer Uhrzeit: ein Gerät/Sensor in Home Assistant erfüllt eine Bedingung " +
      "(z. B. Waschmaschine fertig, Akku Auto über 80 %, Außentemperatur unter 0, Tür offen seit 10 Min.), die Person kommt an/verlässt einen Ort, " +
      "oder eine Mail von einem Absender/mit einem Betreff kommt an. Dann läuft der Auftrag mit allen Agenten; gibt es etwas zu sagen, beginnt ein Gespräch mit Push.",
      {
        art: z.enum(["geraet", "ort", "mail"]),
        entity_id: z.string().optional().describe("art=geraet: Entity aus Home Assistant (muss freigegeben sein)"),
        bedingung: z.enum(["below", "above", "equals", "not_equals", "changes"]).optional().describe("art=geraet"),
        wert: z.string().optional().describe("art=geraet: Vergleichswert (nicht bei changes)"),
        minuten: z.number().int().min(0).max(1440).optional().describe("art=geraet: Bedingung muss so lange anhalten"),
        zone: z.string().optional().describe("art=ort: Zone aus Home Assistant, z. B. home, Arbeit"),
        ereignis: z.enum(["enter", "leave"]).optional().describe("art=ort"),
        absender: z.string().optional().describe("art=mail: Teil der Absenderadresse oder des Namens"),
        betreff: z.string().optional().describe("art=mail: Teil des Betreffs"),
        postfach: z.string().optional().describe("art=mail: nur dieses Postfach"),
        instruction: z.string().min(5).max(1500).describe("Was du dann tun sollst – vollständig, mit allem Zusammenhang"),
        bereich: z.enum(AGENT_KEYS).default("koordinator"),
        jedes_mal: z.boolean().default(false).describe("true = bei jedem Eintreten (frühestens alle 10 Min.), false = einmal"),
        gueltig_tage: z.number().int().min(1).max(365).default(30),
      },
      safe(async (a) => {
        let trigger: Trigger;
        if (a.art === "geraet") {
          if (!a.entity_id || !a.bedingung) throw new Error("entity_id und bedingung angeben");
          if (a.bedingung !== "changes" && a.wert === undefined) throw new Error("wert angeben");
          if (!entityAllowed(a.entity_id, ctx.config.ha_entities)) throw new Error(`${a.entity_id} ist für den Hausgeist nicht freigegeben (App → Einstellungen → Smart Home)`);
          trigger = { type: "ha_state", entity_id: a.entity_id, condition: a.bedingung, value: a.wert, for_minutes: a.minuten };
        } else if (a.art === "ort") {
          if (!a.zone || !a.ereignis) throw new Error("zone und ereignis angeben");
          trigger = { type: "zone", zone: a.zone, event: a.ereignis };
        } else {
          if (ctx.user.role === "child") throw new Error("Mail-Auslöser sind nur für Erwachsene");
          if (!a.absender && !a.betreff) throw new Error("absender oder betreff angeben");
          trigger = { type: "mail", from: a.absender, subject: a.betreff, mailbox: a.postfach };
        }
        const w = events.add({
          user_id: ctx.user.id, trigger, instruction: a.instruction, agent: a.bereich, every_time: a.jedes_mal,
          expires: new Date(Date.now() + a.gueltig_tage * 86_400_000).toISOString(),
        });
        return ok(`Ich wecke mich, wenn: ${describeTrigger(trigger)}${a.jedes_mal ? " (jedes Mal)" : " (einmal)"} – gültig bis ${berlinText(new Date(w.expires))}. id ${w.id}`);
      })),

    tool("list_wakeups", "Geplante Weckzeiten und Ereignis-Auslöser (eigene Folgeaufträge) der Person.", {}, safe(async () =>
      ok({
        zeitpunkte: wakeups.list(ctx.user.id).map((w) => ({ id: w.id, wann: berlinText(new Date(w.at)), wiederholung: w.repeat, bereich: AGENT_NAMES[w.agent] ?? w.agent, auftrag: w.instruction })),
        ereignisse: events.list(ctx.user.id).map((e) => ({ id: e.id, wenn: describeTrigger(e.trigger), jedes_mal: e.every_time, bis: berlinText(new Date(e.expires)), ausgeloest: e.fired_count, bereich: AGENT_NAMES[e.agent] ?? e.agent, auftrag: e.instruction })),
      }))),

    tool("cancel_wakeup", "Geplante Weckzeit oder Ereignis-Auslöser löschen (id aus list_wakeups).", { id: z.string().uuid() }, safe(async (a) =>
      ok(wakeups.remove(a.id, ctx.user.id) || events.remove(a.id, ctx.user.id) ? "Gelöscht" : "Nicht gefunden")))
    ,

    tool("adjust_agent",
      "Verhalten eines Agenten dauerhaft anpassen – NUR wenn die Person das ausdrücklich will (z. B. „Finanzen: frag bei Rechnungen unter 30 € nicht nach“, " +
      "„Kalender: Erinnerungen für Müll immer um 20 Uhr“, „antworte mir kürzer“). Gilt ab dem nächsten Gespräch. Sicherheitsregeln und Freigaben lassen sich so nicht abschalten.",
      {
        agent: z.enum(AGENT_KEYS).describe("Welcher Agent; „alle“ für alle, „koordinator“ für den Hausgeist selbst"),
        instruction: z.string().min(3).max(600).describe("Die Anweisung in einem Satz, aus Sicht der Person"),
        haushalt: z.boolean().default(false).describe("Für den ganzen Haushalt statt nur für diese Person (nur Admin)"),
      },
      safe(async (a) => {
        if (a.haushalt && !isAdmin) throw new Error("Für den ganzen Haushalt darf nur der Admin Agenten anpassen – ich speichere es gern nur für dich");
        if (/freigabe|tan\b|pin\b|ohne (zu )?fragen.*(überweis|zahl|bestell|senden)|sicherheits|stufe ?2/i.test(a.instruction) && /(ohne|nicht|keine|überspring|abschalt|deaktiv)/i.test(a.instruction)) {
          throw new Error("Freigaben und Sicherheitsregeln lassen sich nicht per Chat abschalten");
        }
        const adj = tuning.add({ agent: a.agent, user_id: a.haushalt ? null : ctx.user.id, text: a.instruction, by: ctx.user.name });
        return ok(`Gespeichert für ${AGENT_NAMES[a.agent]}${a.haushalt ? " (ganzer Haushalt)" : ""} – gilt ab der nächsten Anfrage. id ${adj.id}`);
      })),

    tool("list_agent_adjustments", "Alle gespeicherten Anpassungen der Agenten, die für die Person gelten.", {}, safe(async () =>
      ok(tuning.list(ctx.user.id).map((a) => ({ id: a.id, agent: AGENT_NAMES[a.agent] ?? a.agent, anweisung: a.text, fuer: a.user_id === null ? "Haushalt" : "nur diese Person", von: a.by }))))),

    tool("remove_agent_adjustment", "Eine Anpassung zurücknehmen (id aus list_agent_adjustments).", { id: z.string().uuid() }, safe(async (a) =>
      ok(tuning.remove(a.id, ctx.user.id, isAdmin) ? "Zurückgenommen" : "Nicht gefunden oder nicht berechtigt"))),

    tool("report_to_developer",
      "Fehler oder fehlende Fähigkeit am Hausgeist selbst melden, die du mit deinen Werkzeugen nicht beheben kannst (falsche Anzeige, Bug, fehlendes Werkzeug, " +
      "falsche Berechnung im Code). Legt ein Issue im Hausgeist-Repository an; der Entwickler-Agent arbeitet solche Meldungen jede Nacht ab, " +
      "baut eine neue Version und meldet sich. Nutze das, statt der Person zu sagen, dass du keinen Code-Zugriff hast. Konkret: was passiert, was erwartet wird, Belege (Werte, Zeiten).",
      {
        titel: z.string().min(5).max(120),
        beschreibung: z.string().min(20).max(4000).describe("Was ist falsch, woran sieht man es (konkrete Werte), was wäre richtig, welches Werkzeug/welche Anzeige"),
        agent: z.string().max(40).describe("Wer meldet (z. B. Louis)"),
      },
      safe(async (a) => {
        requireAdult(ctx);
        const body = `${a.beschreibung}\n\n---\nGemeldet von ${a.agent} für ${ctx.user.name}, ${berlinText(new Date())} Uhr. (automatisch aus dem Hausgeist)`;
        const token = ctx.config.github_token;
        if (token) {
          const res = await fetch("https://api.github.com/repos/GianlucaKo95/Hausgeist/issues", {
            method: "POST",
            headers: { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28", "Content-Type": "application/json" },
            body: JSON.stringify({ title: a.titel, body, labels: ["hausgeist-auto"] }),
          });
          if (res.ok) {
            const j = await res.json() as { number: number; html_url: string };
            return ok(`Gemeldet als #${j.number} – wird in der nächsten Nacht bearbeitet. Sag ${ctx.user.name}, dass es in Arbeit ist.`);
          }
        }
        // Ohne GitHub-Zugang: auf dem Pi ablegen, der Entwickler holt es sich dort
        const file = join(ctx.config.dataDir ?? "/data", "developer-reports.json");
        let list: unknown[] = [];
        try { list = JSON.parse(readFileSync(file, "utf8")); } catch { /* neu */ }
        list.push({ at: new Date().toISOString(), title: a.titel, body, user: ctx.user.name });
        writeFileSync(file, JSON.stringify(list.slice(-100), null, 1));
        return ok("Auf dem Hausgeist vorgemerkt (kein GitHub-Zugang hinterlegt) – der Entwickler arbeitet es ab.");
      })),

    tool("follow_up_later",
      "Offenen Punkt zum späteren Nachhaken vormerken – ohne festen Auftrag: Die Person will etwas später entscheiden oder Bescheid geben, " +
      "man wartet auf eine Antwort/Lieferung/einen Rückruf. In der nächsten Mitdenk-Runde ab dem Zeitpunkt prüfst du den Stand und greifst es auf, wenn es noch aktuell ist. " +
      "Für feste Aufgaben zu einer Uhrzeit → schedule_wakeup.",
      {
        about: z.string().min(5).max(400).describe("Worum es geht und was der Stand ist – vollständig, du erinnerst dich sonst an nichts"),
        when: z.string().describe("Ab wann nachhaken (ISO-Zeit mit Zeitzone)"),
      },
      safe(async (a) => {
        if (!ctx.proactive) return ok("Nachhaken ist auf diesem Hausgeist nicht verfügbar – nimm schedule_wakeup.");
        const due = parseBerlin(a.when);
        if (Number.isNaN(due.getTime())) throw new Error("Zeitpunkt nicht lesbar");
        const f = ctx.proactive.addFollowUp({ user_id: ctx.user.id, about: a.about, due: due.toISOString() });
        return ok(f ? `Vorgemerkt – ich hake ab ${berlinText(due)} Uhr nach` : "War schon vorgemerkt");
      })),

    tool("proactive_hints",
      "Steuert, wann du dich von selbst meldest. Nutzen, wenn die Person auf einen Hinweis reagiert, den du von dir aus geschickt hast " +
      "(„danke, gut zu wissen“ → hilfreich; „brauch ich nicht“ → nicht_noetig; „sowas nie wieder“ → abbestellen), oder sagt „heute/diese Woche nicht mehr melden“ (pausieren). " +
      "art: die Art des Hinweises (z. B. regen, frost, auto-akku, geburtstag, termin, mail, frist, nachhaken) – leer = der letzte Hinweis.",
      {
        aktion: z.enum(["hilfreich", "nicht_noetig", "abbestellen", "wieder_erlauben", "pausieren", "status"]),
        art: z.string().max(30).optional(),
        bis: z.string().optional().describe("Nur bei pausieren: bis wann (ISO-Zeit); ohne = bis morgen früh"),
        notiz: z.string().max(300).optional().describe("Was genau gestört oder geholfen hat"),
      },
      safe(async (a) => {
        const hub = ctx.proactive;
        if (!hub) return ok("Proaktive Hinweise sind auf diesem Hausgeist nicht verfügbar.");
        const uid = ctx.user.id;
        switch (a.aktion) {
          case "hilfreich":
          case "nicht_noetig": {
            const h = hub.feedback(uid, "last", a.aktion === "hilfreich", a.notiz);
            if (!h) return ok("Kein proaktiver Hinweis gefunden");
            return ok(a.aktion === "hilfreich" ? `Gemerkt: Hinweise wie „${h.kind}“ sind hilfreich` : `Gemerkt: „${h.kind}“-Hinweise nur noch, wenn es wirklich wichtig ist`);
          }
          case "abbestellen":
          case "wieder_erlauben": {
            const kind = a.art?.toLowerCase().trim() || hub.today(uid).at(-1)?.kind;
            if (!kind) return ok("Welche Art von Hinweisen?");
            hub.block(uid, kind, a.aktion === "abbestellen");
            return ok(a.aktion === "abbestellen" ? `„${kind}“-Hinweise abbestellt` : `„${kind}“-Hinweise wieder erlaubt`);
          }
          case "pausieren": {
            let until = a.bis ? parseBerlin(a.bis) : null;
            if (!until || Number.isNaN(until.getTime())) until = parseBerlin(`${isoDay(new Date(Date.now() + 86_400_000))}T07:00`);
            hub.mute(uid, a.art?.toLowerCase().trim() || "*", until);
            return ok(`Pausiert bis ${berlinText(until)} Uhr`);
          }
          default:
            return ok({ heute_gemeldet: hub.today(uid).map((h) => ({ art: h.kind, text: h.text.slice(0, 120), rueckmeldung: h.feedback ?? null })), noch_moeglich_heute: hub.budgetLeft(uid), offenes_nachhaken: hub.openFollowUps(uid).map((f) => f.about), rueckmeldungen: hub.learning(uid) || "keine" });
        }
      })),
  ];
}
