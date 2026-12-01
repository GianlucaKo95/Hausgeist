import { tool } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import { ok, safe, type ToolContext } from "./context.js";
import { tuningStores } from "../core/agent-tuning.js";
import { parseBerlin, berlinText } from "../core/time.js";
import { fetchWeather, homeCoords } from "../core/weather.js";
import { Travel, whereIs } from "../core/location.js";

export const AGENT_KEYS = ["koordinator", "alle", "finance", "document", "shopping", "communication", "household", "tv", "family", "business", "it", "research"] as const;
const AGENT_NAMES: Record<string, string> = {
  koordinator: "Koordinator", alle: "alle Agenten", finance: "Finanzen", document: "Dokumente", shopping: "Einkaufen",
  communication: "Post", household: "Haushalt/Smart Home", tv: "Fernsehen", family: "Familie/Kalender", business: "Projekte/KoeVen",
  it: "IT/Netzwerk", research: "Recherche/Reisen",
};

/**
 * Werkzeuge, die jeder Agent hat: sich selbst später wecken (proaktiv nachhaken, Gespräch beginnen)
 * und – wenn die Person es ausdrücklich sagt – das eigene Verhalten dauerhaft anpassen.
 */
export function selfTools(ctx: ToolContext) {
  const { wakeups, tuning } = tuningStores(ctx.config.dataDir ?? "/data");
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

    tool("list_wakeups", "Geplante Weckzeiten (eigene Folgeaufträge) der Person.", {}, safe(async () =>
      ok(wakeups.list(ctx.user.id).map((w) => ({ id: w.id, wann: berlinText(new Date(w.at)), wiederholung: w.repeat, bereich: AGENT_NAMES[w.agent] ?? w.agent, auftrag: w.instruction }))))),

    tool("cancel_wakeup", "Geplante Weckzeit löschen (id aus list_wakeups).", { id: z.string().uuid() }, safe(async (a) =>
      ok(wakeups.remove(a.id, ctx.user.id) ? "Gelöscht" : "Nicht gefunden")))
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
  ];
}
