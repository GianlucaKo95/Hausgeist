import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Conversations } from "./conversations.js";
import { AGENT_PERSONAS, agentLabel } from "./agent-names.js";
import { db } from "./db.js";
import { isoDay } from "./time.js";
import { logger } from "./log.js";

const log = logger("mitteilungen");

/**
 * Jede Mitteilung landet auch in einem Gespräch, damit ein Tippen darauf den Inhalt zeigt (und man direkt
 * antworten kann). Pro Person, Agent und Tag ein Gespräch – „Louis · heute“ sammelt alle Hinweise von Louis.
 */
export class PushInbox {
  private readonly convs: Conversations;
  private readonly file: string;
  private map: Record<string, string>;

  constructor(dataDir: string) {
    this.convs = new Conversations(dataDir);
    this.file = join(dataDir, "push-convs.json");
    try { this.map = JSON.parse(readFileSync(this.file, "utf8")); } catch { this.map = {}; }
  }

  /** Liefert die Gesprächs-ID, in der die Mitteilung jetzt steht. */
  async file_(userId: string, title: string, message: string): Promise<string | null> {
    try {
      // „Louis · Zahlung: Stadtwerke“ → Agent Louis, Anlass „Zahlung: Stadtwerke“
      const [head, ...rest] = title.split(" · ");
      const key = Object.entries(AGENT_PERSONAS).find(([, p]) => p.name === head)?.[0] ?? "koordinator";
      const topic = rest.join(" · ") || (key === "koordinator" && head !== AGENT_PERSONAS.koordinator.name ? head : "");
      const day = isoDay(new Date());
      const slot = `${userId}|${key}|${day}`;
      let conv = this.map[slot] ? await this.convs.get(this.map[slot], userId) : null;
      if (!conv) {
        conv = await this.convs.createFor(userId);
        const name = AGENT_PERSONAS[key]?.name ?? "Harvey";
        await db().from("conversations").update({ title: `${name} · Mitteilungen`, titled: true, category: agentLabel(key) }).eq("id", conv.id);
        this.map = Object.fromEntries(Object.entries(this.map).filter(([k]) => k.endsWith(day))); // alte Tage vergessen
        this.map[slot] = conv.id;
        writeFileSync(this.file, JSON.stringify(this.map));
      }
      await this.convs.add(conv, "ghost", topic ? `**${topic}**\n${message}` : message);
      return conv.id;
    } catch (e) {
      log.warn("Mitteilung nicht im Verlauf abgelegt", e);
      return null;
    }
  }
}
