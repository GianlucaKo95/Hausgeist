import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Conversations } from "./conversations.js";
import { AGENT_PERSONAS, agentLabel } from "./agent-names.js";
import { db } from "./db.js";
import { isoDay } from "./time.js";
import { logger } from "./log.js";
import type { TopicRouter } from "./topic-router.js";

const log = logger("mitteilungen");

/**
 * Jede Mitteilung landet auch in einem Gespräch, damit ein Tippen darauf den Inhalt zeigt (und man direkt
 * antworten kann). Pro Person, Agent und Tag ein Gespräch – „Louis · heute“ sammelt alle Hinweise von Louis.
 */
/** Art einer Mitteilung für Rückmeldungen: „Louis · Zahlung prüfen: Stadtwerke“ → „louis: zahlung prüfen“. */
export function pushKind(title: string): string {
  const [head, ...rest] = title.split(" · ");
  const topic = (rest.join(" · ") || "").split(/[:–-]/)[0].trim().toLowerCase();
  return `${head.trim().toLowerCase()}${topic ? `: ${topic}` : ""}`.slice(0, 60);
}

/** Mitteilungen, die immer durchgehen (zeitkritisch oder ausdrücklich bestellt) – ohne Bewerten/Stummschalten. */
export const isCritical = (title: string) => /banking-app|erinnerung|zeit loszufahren|wecker|freigabe|notbremse/i.test(title);

export class PushInbox {
  private readonly convs: Conversations;
  private readonly file: string;
  private map: Record<string, string>;
  private recent = new Map<string, number>();

  /** Gleicher Inhalt an dieselbe Person innerhalb von 12 Stunden? Dann nicht noch einmal schicken. */
  isDuplicate(userId: string, title: string, message: string, windowMs = 12 * 3_600_000): boolean {
    const now = Date.now();
    for (const [k, t] of this.recent) if (now - t > 12 * 3_600_000) this.recent.delete(k);
    const sig = `${userId}|${title}|${message.replace(/\s+/g, " ").trim()}`;
    const seen = this.recent.get(sig);
    if (seen !== undefined && now - seen < windowMs) return true;
    this.recent.set(sig, now);
    try { writeFileSync(join(this.dir, "push-recent.json"), JSON.stringify([...this.recent])); } catch { /* egal */ }
    return false;
  }

  constructor(private readonly dir: string) {
    const dataDir = dir;
    try { this.recent = new Map(JSON.parse(readFileSync(join(dataDir, "push-recent.json"), "utf8"))); } catch { /* neu */ }
    this.convs = new Conversations(dataDir);
    this.file = join(dataDir, "push-convs.json");
    try { this.map = JSON.parse(readFileSync(this.file, "utf8")); } catch { this.map = {}; }
  }

  router?: TopicRouter;

  /** Liefert die Gesprächs-ID, in der die Mitteilung jetzt steht – im Gespräch zum selben Thema. */
  async file_(userId: string, title: string, message: string): Promise<string | null> {
    try {
      // „Louis · Zahlung: Stadtwerke“ → Agent Louis, Anlass „Zahlung: Stadtwerke“
      const [head, ...rest] = title.split(" · ");
      const key = Object.entries(AGENT_PERSONAS).find(([, p]) => p.name === head)?.[0] ?? "koordinator";
      const topic = rest.join(" · ") || (key === "koordinator" && head !== AGENT_PERSONAS.koordinator.name ? head : "");
      let conv;
      if (this.router) conv = await this.router.route(userId, key, topic, message);
      else {
        const day = isoDay(new Date());
        const slot = `${userId}|${key}|${day}`;
        conv = this.map[slot] ? await this.convs.get(this.map[slot], userId) : null;
        if (!conv) {
          conv = await this.convs.createFor(userId);
          await db().from("conversations").update({ title: `${AGENT_PERSONAS[key]?.name ?? "Harvey"} · Mitteilungen`, titled: true, category: agentLabel(key) }).eq("id", conv.id);
          this.map[slot] = conv.id;
          writeFileSync(this.file, JSON.stringify(this.map));
        }
      }
      await this.convs.add(conv, "ghost", topic && !/^(für dich zu tun|wichtige mail)$/i.test(topic) ? `**${topic}**\n${message}` : message);
      return conv.id;
    } catch (e) {
      log.warn("Mitteilung nicht im Verlauf abgelegt", e);
      return null;
    }
  }
}
