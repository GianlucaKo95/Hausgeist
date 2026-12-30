import { mailText } from "../adapters/mail.js";
import { ImapFlow } from "imapflow";
import { simpleParser } from "mailparser";
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import type { Config, MailboxConfig } from "../core/config.js";
import { logger } from "../core/log.js";

const log = logger("communication");

export interface IncomingPdf {
  filename: string;
  content: Buffer;
}

export interface IncomingMail {
  mailbox: string;
  messageId: string | null;
  from: string;
  subject: string;
  date: Date | null;
  text: string;
  pdfs: IncomingPdf[];
  /** Kalendereinladungen (.ics) */
  invites: IncomingPdf[];
  folder?: string;
  uid?: number;
}

type State = Record<string, { uidValidity: string; lastUid: number }>;

/**
 * Communication-Agent, Phase 1: überwacht IMAP-Postfächer per IDLE und meldet
 * neue Mails mit PDF-Anhang oder Kalendereinladung. Er liest nur – Antworten und Senden kommen später
 * und laufen dann über eine Freigabe (Stufe 2).
 */
export class CommunicationAgent {
  private readonly statePath: string;

  constructor(
    private readonly config: Config,
    private readonly onMail: (mail: IncomingMail) => Promise<void>,
  ) {
    this.statePath = join(config.dataDir, "imap-state.json");
  }

  private generation = 0;
  private clients = new Set<ImapFlow>();

  start(): void {
    if (this.config.mailboxes.length === 0) log.warn("Keine Postfächer konfiguriert");
    const gen = this.generation;
    for (const mb of this.config.mailboxes) {
      // Ausgewählte Ordner einzeln überwachen; ohne Auswahl wie bisher den Posteingang
      const folders = mb.watch_folders ?? [mb.folder || "INBOX"];
      for (const folder of folders) void this.watch(mb, folder, 1000, gen);
    }
  }

  /** Nach Änderungen in der App: alle Verbindungen schließen und neu aufbauen. */
  async restart(): Promise<void> {
    this.generation++;
    const old = [...this.clients];
    this.clients.clear();
    await Promise.all(old.map((c) => c.logout().catch(() => c.close())));
    log.info("Postfächer neu geladen");
    this.start();
  }

  private readState(): State {
    return existsSync(this.statePath) ? JSON.parse(readFileSync(this.statePath, "utf8")) : {};
  }

  private writeState(state: State): void {
    writeFileSync(this.statePath, JSON.stringify(state, null, 2));
  }

  private async watch(mb: MailboxConfig, folder: string, retryMs: number, gen: number): Promise<void> {
    if (gen !== this.generation) return;
    const client = new ImapFlow({
      host: mb.host,
      port: mb.port,
      secure: mb.tls,
      auth: { user: mb.user, pass: mb.password },
      logger: false,
    });
    let busy = false;
    let pending = false;

    const poll = async () => {
      if (busy) {
        pending = true;
        return;
      }
      busy = true;
      try {
        do {
          pending = false;
          await this.fetchNew(client, mb, folder);
        } while (pending);
      } catch (e) {
        log.error(`${mb.name}: Abruf fehlgeschlagen`, e);
      } finally {
        busy = false;
      }
    };

    this.clients.add(client);
    let connectedAt = 0;
    client.on("exists", () => void poll());
    client.on("close", () => {
      this.clients.delete(client);
      if (gen !== this.generation) return; // bewusst beendet (Neuladen)
      // Mailserver beenden IDLE-Verbindungen regelmäßig (z. B. alle 30 Min.) – das ist normal und kein Fehler.
      // Nur wenn die Verbindung gar nicht erst stand oder sofort wieder abbricht, wird es eine Warnung.
      const healthy = connectedAt > 0 && Date.now() - connectedAt > 60_000;
      const next = healthy ? 2000 : Math.min(retryMs * 2, 300_000);
      if (healthy) log.info(`${mb.name}: Verbindung vom Server beendet, verbinde neu`);
      else log.warn(`${mb.name}: Verbindung beendet, neuer Versuch in ${next / 1000}s`);
      setTimeout(() => void this.watch(mb, folder, next, gen), next);
    });
    client.on("error", (e: Error) => {
      // Abbrüche einer stehenden Verbindung (ECONNRESET, Timeout) meldet „close“ – hier nur echte Fehler warnen
      if (connectedAt > 0 && /ECONNRESET|ETIMEDOUT|EPIPE|socket|timeout|closed/i.test(e.message)) log.info(`${mb.name}: Verbindung unterbrochen (${e.message})`);
      else log.warn(`${mb.name}: IMAP-Fehler`, e);
    });

    try {
      await client.connect();
      await client.mailboxOpen(folder);
      connectedAt = Date.now();
      log.info(`${mb.name}: überwache ${folder}`);
      await poll();
    } catch (e) {
      log.error(`${mb.name}: Verbindung fehlgeschlagen`, e);
      // "close" plant den nächsten Versuch
    }
  }

  private async fetchNew(client: ImapFlow, mb: MailboxConfig, folder: string): Promise<void> {
    const box = client.mailbox;
    if (!box) return;
    const state = this.readState();
    const validity = String(box.uidValidity);
    // Posteingang behält den alten Schlüssel (kein erneutes Einlesen nach dem Update)
    const key = folder === (mb.folder || "INBOX") ? mb.name : `${mb.name}|${folder}`;
    const entry = state[key];

    // Erster Start oder Postfach neu aufgebaut: alte Mails nicht nachverarbeiten.
    if (!entry || entry.uidValidity !== validity) {
      state[key] = { uidValidity: validity, lastUid: Number(box.uidNext) - 1 };
      this.writeState(state);
      log.info(`${mb.name} › ${folder}: Startpunkt gesetzt, bestehende Mails werden übersprungen`);
      return;
    }

    let lastUid = entry.lastUid;
    for await (const msg of client.fetch({ uid: `${lastUid + 1}:*` }, { uid: true, source: true, flags: true }, { uid: true })) {
      if (msg.uid <= lastUid || !msg.source) continue;
      // Nur ungelesene: schon gelesene (z. B. am Handy geöffnet und dann verschoben) überspringen
      if (msg.flags?.has("\\Seen")) { lastUid = msg.uid; state[key] = { uidValidity: validity, lastUid }; this.writeState(state); continue; }
      try {
        const parsed = await simpleParser(msg.source);
        const pdfs = parsed.attachments
          .filter((a) => a.contentType === "application/pdf" || a.filename?.toLowerCase().endsWith(".pdf"))
          .map((a) => ({ filename: a.filename ?? "dokument.pdf", content: a.content }));
        const invites = parsed.attachments
          .filter((a) => a.contentType === "text/calendar" || a.filename?.toLowerCase().endsWith(".ics"))
          .map((a) => ({ filename: a.filename ?? "einladung.ics", content: a.content }));
        // Jede neue ungelesene Mail weitergeben (sofort prüfen); Dokumente/Einladungen verarbeitet die Ablage
        {
          await this.onMail({
            folder,
            uid: msg.uid,
            mailbox: mb.name,
            messageId: parsed.messageId ?? null,
            from: parsed.from?.text ?? "",
            subject: parsed.subject ?? "",
            date: parsed.date ?? null,
            text: mailText(parsed).slice(0, 4000),
            pdfs,
            invites,
          });
        }
      } catch (e) {
        log.error(`${mb.name}: Mail ${msg.uid} konnte nicht verarbeitet werden`, e);
      }
      lastUid = msg.uid;
      state[key] = { uidValidity: validity, lastUid };
      this.writeState(state);
    }
  }
}
