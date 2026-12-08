import type { HomeAssistant } from "../adapters/homeassistant.js";
import type { MasterAgent } from "../agents/master.js";
import type { AppUser } from "./checks.js";
import { listUsers } from "./db.js";
import { sender } from "./agent-names.js";
import { backgroundSlot } from "./agent-slots.js";
import { addDays, type LifeKnowledge } from "./life-knowledge.js";
import { isoDay } from "./time.js";
import { logger } from "./log.js";

const log = logger("lebenswissen");
const de = (d: string) => `${d.slice(8, 10)}.${d.slice(5, 7)}.${d.slice(0, 4)}`;

/**
 * Einmal am Vormittag: Was aus dem Lebenswissen bald ansteht und wo der Nutzer handeln muss.
 * Geburtstage → Scottie sucht vorab Geschenkideen; Garantie-Ende, TÜV & Co. → kurzer Hinweis.
 * Alles andere bleibt still.
 */
export function startLifeWatch(life: LifeKnowledge, ha: HomeAssistant, master: () => MasterAgent | undefined): void {
  const tick = async () => {
    const hour = Number(new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Berlin", hour: "2-digit", hourCycle: "h23" }).format(new Date()));
    if (hour < 10 || hour >= 20) return;
    const today = isoDay(new Date());
    const users = await listUsers();
    const adults = users.filter((u) => u.role !== "child" && u.notify_service);

    // Geburtstage in 14 Tagen: Ideen recherchieren und vorlegen (kaufen muss der Mensch)
    for (const p of life.birthdaysIn(14, today)) {
      const year = today.slice(0, 4);
      if (!life.once(`geburtstag:${p.id}:${year}`)) continue;
      const to = adults.filter((u) => u.id !== p.user_id);
      const runner = to.find((u) => u.role === "admin") ?? to[0];
      const m = master();
      if (!runner || !m) continue;
      const day = addDays(today, 14);
      const prompt = `Scottie, ${p.name}${p.relation ? ` (${p.relation})` : ""} hat in 14 Tagen Geburtstag (${de(day)}). `
        + `Schau mit people nach Interessen, Notizen, vorhandenen Ideen und was schon verschenkt wurde. Recherchiere drei konkrete, passende Geschenkideen `
        + `(mit ungefährem Preis und Link, nichts schon Verschenktes), speichere sie mit gift (occasion Geburtstag) und antworte in höchstens vier Sätzen: `
        + `Anlass mit Datum, deine klare Empfehlung, die zwei Alternativen. Keine Rückfragen, nichts bestellen.`;
      try {
        const text = (await backgroundSlot(`Geburtstag ${p.name}`, () => m.chat(runner, prompt, [], { id: null, save: async () => undefined }, { origin: "routine" }))).trim();
        if (!text) continue;
        for (const u of to) await ha.notify(u.notify_service!, sender("family", `Für dich zu tun · Geburtstag ${p.name}`), text.slice(0, 900));
      } catch (e) {
        log.warn(`Geschenkideen für ${p.name} fehlgeschlagen: ${e instanceof Error ? e.message : e}`);
      }
    }

    // Garantie endet in 30 Tagen; TÜV, Inspektion & Co. in 28 und 7 Tagen
    const due = [
      ...life.duesIn(30, today).filter((d) => d.label.startsWith("Garantie")),
      ...[28, 7].flatMap((n) => life.duesIn(n, today).filter((d) => !d.label.startsWith("Garantie"))),
    ];
    for (const d of due) {
      const days = Math.round((Date.parse(d.date) - Date.parse(today)) / 86_400_000);
      if (!life.once(`frist:${d.asset.id}:${d.label}:${d.date}:${days}`)) continue;
      const a = d.asset;
      const text = d.label.startsWith("Garantie")
        ? `Die Gewährleistung für ${a.name}${a.shop ? ` (gekauft bei ${a.shop}${a.bought ? ` am ${de(a.bought)}` : ""})` : ""} endet am ${de(d.date)}. Falls daran etwas nicht richtig funktioniert, jetzt melden – dann reklamiere ich das.`
        : `${d.label} für ${a.name} ist am ${de(d.date)} fällig. Sag Bescheid, wenn ich einen Termin suchen soll.`;
      const to: AppUser[] = a.owner_id ? users.filter((u) => u.id === a.owner_id && u.notify_service) : adults.filter((u) => u.role === "admin");
      for (const u of to) await ha.notify(u.notify_service!, sender("household", `Für dich zu tun · ${d.label.startsWith("Garantie") ? "Garantie" : d.label}`), text);
    }
  };
  setInterval(() => void tick().catch((e) => log.warn(`Prüfung fehlgeschlagen: ${e instanceof Error ? e.message : e}`)), 60 * 60_000);
  setTimeout(() => void tick().catch(() => undefined), 5 * 60_000);
}
