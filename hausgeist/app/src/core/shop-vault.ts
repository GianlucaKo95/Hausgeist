import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync, chmodSync } from "node:fs";
import { join } from "node:path";

/**
 * Tresor für Shop-Zugänge. Verschlüsselt (AES-256-GCM) unter /data, Schlüssel in eigener Datei.
 * Katrina sieht nur, für welche Shops ein Zugang hinterlegt ist – das Passwort füllt der Browser
 * direkt ein (siehe ShopBrowser.login), es taucht nie in einem Prompt oder Werkzeug-Ergebnis auf.
 * Zahlungsdaten werden hier bewusst nicht gespeichert: bezahlt wird mit dem, was im Shop-Konto hinterlegt ist.
 */
interface Entry { user_id: string; domain: string; username: string; secret: string; updated: number }

export class ShopVault {
  private readonly file: string;
  private readonly key: Buffer;

  constructor(dataDir: string) {
    this.file = join(dataDir, "shop-vault.json");
    const keyFile = join(dataDir, "shop-vault.key");
    if (!existsSync(keyFile)) { writeFileSync(keyFile, randomBytes(32)); chmodSync(keyFile, 0o600); }
    this.key = readFileSync(keyFile);
  }

  private load(): Entry[] {
    if (!existsSync(this.file)) return [];
    try { return JSON.parse(readFileSync(this.file, "utf8")) as Entry[]; } catch { return []; }
  }
  private save(list: Entry[]) { writeFileSync(this.file, JSON.stringify(list)); chmodSync(this.file, 0o600); }

  private enc(plain: string): string {
    const iv = randomBytes(12);
    const c = createCipheriv("aes-256-gcm", this.key, iv);
    const data = Buffer.concat([c.update(plain, "utf8"), c.final()]);
    return [iv, c.getAuthTag(), data].map((b) => b.toString("base64")).join(".");
  }
  private dec(s: string): string {
    const [iv, tag, data] = s.split(".").map((p) => Buffer.from(p, "base64"));
    const d = createDecipheriv("aes-256-gcm", this.key, iv);
    d.setAuthTag(tag);
    return Buffer.concat([d.update(data), d.final()]).toString("utf8");
  }

  set(userId: string, domain: string, username: string, password: string): void {
    const d = domain.toLowerCase().replace(/^www\./, "");
    const list = this.load().filter((e) => !(e.user_id === userId && e.domain === d));
    list.push({ user_id: userId, domain: d, username, secret: this.enc(password), updated: Date.now() });
    this.save(list);
  }

  remove(userId: string, domain: string): boolean {
    const list = this.load();
    const rest = list.filter((e) => !(e.user_id === userId && e.domain === domain.toLowerCase()));
    this.save(rest);
    return rest.length < list.length;
  }

  /** Für Anzeige und Katrina: nur Shop und maskierter Benutzername. */
  list(userId: string): { domain: string; username: string }[] {
    return this.load().filter((e) => e.user_id === userId)
      .map((e) => ({ domain: e.domain, username: e.username.replace(/^(.{2})[^@]*(@.*)?$/, (_, a: string, b?: string) => `${a}…${b ?? ""}`) }));
  }

  /** Nur für den Browser: vollständige Zugangsdaten. Niemals an ein Modell zurückgeben. */
  credentials(userId: string, domain: string): { username: string; password: string } | null {
    const e = this.load().find((x) => x.user_id === userId && (domain === x.domain || domain.endsWith(`.${x.domain}`)));
    return e ? { username: e.username, password: this.dec(e.secret) } : null;
  }
}
