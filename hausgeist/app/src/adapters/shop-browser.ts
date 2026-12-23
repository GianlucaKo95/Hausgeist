import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import type { BrowserContext, Page } from "playwright-core";
import { audit } from "../core/db.js";
import { logger } from "../core/log.js";
import type { ShopVault } from "../core/shop-vault.js";
import {
  shopDomain, isBlockedShop, navigationAllowed, isBuyButton, isCommitButton, fieldBlocked, needsHuman, isPaymentProvider,
  checkoutTotal, totalWithinGrant,
} from "../core/sentinel.js";

const log = logger("shop-browser");
const CHROMIUM = [process.env.HG_CHROMIUM ?? "", "/usr/bin/chromium-browser", "/usr/bin/chromium"].filter(Boolean);

/** Stopp durch Sentinel: Katrina bekommt den Grund, der Nutzer übernimmt an dieser Stelle. */
export class SentinelStop extends Error {}

export interface PreparedCheckout {
  id: string; sid: string; user_id: string; domain: string; allowed: string[]; url: string; buy_text: string;
  /** Betrag auf der Seite (nur bei Käufen bzw. kostenpflichtigen Buchungen) */
  total_cents: number | null;
  purchase: boolean; created: number;
}

interface Session { sid: string; userId: string; domain: string; allowed: string[]; page: Page; refs: number; idle?: NodeJS.Timeout; blocked?: { url: string; why: string } }

/**
 * Echter Browser (Chromium, headless) auf dem Pi – je Nutzer ein eigenes, dauerhaftes Profil, damit Anmeldung
 * und Warenkorb erhalten bleiben. Er gibt sich als das aus, was er ist (kein Verschleiern), und jede Aktion
 * geht durch Sentinel. Mehrere Agenten arbeiten parallel in eigenen Tabs (höchstens MAX_TABS, Leistung des Pi).
 */
const MAX_TABS = 3;

export class ShopBrowser {
  /** Je Person ein dauerhaftes Browser-Profil (Anmeldungen), darin je Agent ein eigener Tab */
  private readonly contexts = new Map<string, Promise<BrowserContext>>();
  private readonly sessions = new Map<string, Session>();
  private readonly byPage = new WeakMap<Page, Session>();
  private readonly prepared = new Map<string, PreparedCheckout>();

  constructor(private readonly dataDir: string, private readonly vault: ShopVault, private readonly maxCents: number) {}

  static available(): boolean { return CHROMIUM.some((p) => existsSync(p)); }

  private async note(userId: string, action: string, result: string, detail: Record<string, unknown> = {}) {
    await audit({ agent: "sentinel", action, level: 2, user_id: userId, result, detail }).catch(() => undefined);
  }

  /** Shop öffnen – startet bzw. wechselt die Sitzung auf diese Shop-Domain. */
  /**
   * Website öffnen. `also` = weitere Domains, die für diese Aufgabe dazugehören (z. B. Login-Seite eines Anbieters
   * auf eigener Domain). Bezahlseiten (PayPal & Co.) und Amazon bleiben immer gesperrt.
   */
  async open(sid: string, userId: string, url: string, also: string[] = []): Promise<string> {
    if (isBlockedShop(url)) throw new SentinelStop("Amazon bedient der Browser nicht – dort öffnet sich nach der Freigabe der Warenkorb, und du schließt selbst ab.");
    if (!/^https:\/\//i.test(url)) throw new SentinelStop("Nur https-Seiten");
    const domain = shopDomain(url);
    const extra = also.map((d) => shopDomain(d.includes("://") ? d : `https://${d}`)).filter((d) => d && !isBlockedShop(`https://${d}`) && !isPaymentProvider(`https://${d}`));
    const s = this.sessions.get(sid);
    if (!s || s.userId !== userId || !s.allowed.includes(domain)) await this.start(sid, userId, domain, extra);
    else for (const d of extra) if (!s.allowed.includes(d)) s.allowed.push(d);
    await this.goto(sid, url);
    return this.view(sid);
  }

  private context(userId: string): Promise<BrowserContext> {
    let c = this.contexts.get(userId);
    if (!c) {
      c = this.launch(userId);
      this.contexts.set(userId, c);
      c.catch(() => this.contexts.delete(userId));
    }
    return c;
  }

  private async launch(userId: string): Promise<BrowserContext> {
    const exe = CHROMIUM.find((p) => existsSync(p));
    if (!exe) throw new Error("Chromium ist im Add-on nicht installiert");
    const { chromium } = await import("playwright-core");
    const dir = join(this.dataDir, "browser", userId.slice(0, 8));
    mkdirSync(dir, { recursive: true });
    const ctx = await chromium.launchPersistentContext(dir, {
      executablePath: exe, headless: true, locale: "de-DE", timezoneId: "Europe/Berlin",
      viewport: { width: 1280, height: 900 }, ignoreHTTPSErrors: process.env.HG_TEST === "1", args: ["--no-sandbox", "--disable-dev-shm-usage"],
    });
    // Sentinel: Hauptnavigation je Tab nur innerhalb der Domains seiner Aufgabe. Bilder, Skripte, CDNs dürfen laden.
    await ctx.route("**/*", async (route) => {
      const req = route.request();
      const frame = req.frame();
      const sess = this.byPage.get(frame.page());
      if (req.isNavigationRequest() && frame === frame.page().mainFrame() && !navigationAllowed(sess?.allowed ?? [], req.url())) {
        const why = isPaymentProvider(req.url()) ? "bezahlseite" : "fremde_domain";
        void this.note(userId, "blocked_navigation", why, { url: req.url().slice(0, 200) });
        if (sess) sess.blocked = { url: req.url(), why };
        return route.abort("blockedbyclient");
      }
      return route.continue();
    });
    ctx.on("close", () => this.contexts.delete(userId));
    // Leere Starttabs schließen – jeder Agent bekommt seinen eigenen
    for (const pg of ctx.pages()) if (!this.byPage.has(pg)) await pg.close().catch(() => undefined);
    return ctx;
  }

  private async start(sid: string, userId: string, domain: string, extra: string[] = []) {
    await this.closeTab(sid);
    // Zu viele Tabs: den am längsten unbenutzten schließen (wartende Formulare nur, wenn es nicht anders geht)
    if (this.sessions.size >= MAX_TABS) {
      const waiting = new Set([...this.prepared.values()].map((c) => c.sid));
      const victim = [...this.sessions.keys()].find((k) => !waiting.has(k)) ?? [...this.sessions.keys()][0];
      await this.closeTab(victim);
    }
    const ctx = await this.context(userId);
    const page = await ctx.newPage();
    page.setDefaultTimeout(20_000);
    const sess: Session = { sid, userId, domain, allowed: [domain, ...extra], page, refs: 0 };
    this.sessions.set(sid, sess);
    this.byPage.set(page, sess);
    page.on("close", () => { if (this.sessions.get(sid) === sess) this.sessions.delete(sid); });
    log.info(`Browser-Tab ${sid.split(":").pop()} für ${[domain, ...extra].join(", ")} (${this.sessions.size} offen)`);
  }

  private touch(s: Session) {
    if (s.idle) clearTimeout(s.idle);
    // Wartet ein vorbereitetes Formular auf Freigabe, bleibt der Tab länger offen (Eingaben gehen sonst verloren)
    const waiting = [...this.prepared.values()].some((c) => c.sid === s.sid && !c.purchase);
    s.idle = setTimeout(() => void this.closeTab(s.sid), (waiting ? 90 : 10) * 60_000);
  }

  private need(sid: string): Session {
    const s = this.sessions.get(sid);
    if (!s) throw new Error("Keine Seite geöffnet – erst web_open");
    this.touch(s);
    return s;
  }

  private async goto(sid: string, url: string) {
    const s = this.need(sid);
    if (!navigationAllowed(s.allowed, url)) throw new SentinelStop(`Sentinel: ${url} liegt außerhalb dieser Aufgabe (${s.allowed.join(", ")}). Gehört die Seite dazu, mit web_open und also öffnen.`);
    await s.page.goto(url, { waitUntil: "domcontentloaded" });
    await s.page.waitForLoadState("networkidle", { timeout: 8000 }).catch(() => undefined);
  }

  /** Seite für Katrina: Text (gekürzt) und bedienbare Elemente mit Kennung. Passwort- und Zahlungsfelder ohne Inhalt. */
  async view(sid: string): Promise<string> {
    const s = this.need(sid);
    const p = s.page;
    const human = needsHuman(await p.content(), await p.innerText("body").catch(() => ""));
    if (human) throw new SentinelStop(`Sentinel: ${human} – das muss ein Mensch erledigen. Übergib an den Nutzer mit dem Link: ${p.url()}`);
    const els = await p.evaluate((start) => {
      let n = start;
      const out: { ref: string; tag: string; type?: string; text: string; name?: string; id?: string; autocomplete?: string; label?: string; value?: string }[] = [];
      const sel = "a[href], button, input:not([type=hidden]), select, textarea, [role=button], [role=link], [role=checkbox], [role=radio]";
      for (const el of Array.from(document.querySelectorAll<HTMLElement>(sel))) {
        const r = el.getBoundingClientRect();
        if (r.width < 2 || r.height < 2 || getComputedStyle(el).visibility === "hidden") continue;
        if (out.length >= 150) break;
        const ref = el.getAttribute("data-hg") ?? `e${++n}`;
        el.setAttribute("data-hg", ref);
        const inp = el as HTMLInputElement;
        const label = el.getAttribute("aria-label") ?? (inp.labels?.[0]?.innerText ?? "") ?? "";
        const text = (el.innerText || inp.value || el.getAttribute("title") || el.getAttribute("placeholder") || "").replace(/\s+/g, " ").trim().slice(0, 80);
        out.push({ ref, tag: el.tagName.toLowerCase(), type: inp.type, text, name: inp.name, id: el.id, autocomplete: inp.autocomplete, label: label.slice(0, 60),
          value: el.tagName === "SELECT" ? (el as HTMLSelectElement).selectedOptions[0]?.text : undefined });
      }
      return { out, n };
    }, s.refs);
    s.refs = els.n;
    const text = (await p.innerText("body").catch(() => "")).replace(/\n{2,}/g, "\n").slice(0, 3500);
    const lines = els.out.map((e) => {
      const blocked = (e.tag === "input" || e.tag === "textarea") ? fieldBlocked(e) : null;
      const kind = e.tag === "a" ? "Link" : e.tag === "button" || e.type === "submit" ? "Knopf" : e.tag === "select" ? "Auswahl" : e.type === "checkbox" ? "Häkchen" : "Feld";
      const extra = blocked === "passwort" ? " [Passwort – nur web_login]" : blocked === "zahlung" ? " [Zahlungsfeld – gesperrt]" : isBuyButton(e.text) ? " [KAUF-KNOPF – nur nach Freigabe]" : isCommitButton(e.text) ? " [VERBINDLICH – nur nach Freigabe]" : "";
      return `${e.ref} ${kind}: ${e.text || e.label || e.name || e.id || "?"}${e.value ? ` (=${e.value})` : ""}${extra}`;
    });
    // Nie Zugangsdaten an Katrina: Adresse ohne Parameter, Passwort aus dem Tresor überall unkenntlich
    const pw = this.vault.credentials(s.userId, s.domain)?.password;
    const out = `Seite: ${await p.title()} – ${p.url().split(/[?#]/)[0]}\n\nText:\n${text}\n\nElemente:\n${lines.join("\n")}`;
    return pw && pw.length >= 4 ? out.split(pw).join("•••") : out;
  }

  private async el(sid: string, ref: string) {
    const s = this.need(sid);
    if (!/^e\d+$/.test(ref)) throw new Error("Ungültige Kennung");
    const loc = s.page.locator(`[data-hg="${ref}"]`).first();
    if (!(await loc.count())) throw new Error(`${ref} nicht mehr auf der Seite – web_view neu laden`);
    return loc;
  }

  async click(sid: string, ref: string): Promise<string> {
    const s = this.need(sid);
    const loc = await this.el(sid, ref);
    const text = (await loc.innerText().catch(() => "")) || (await loc.inputValue().catch(() => "")) || (await loc.getAttribute("value")) || "";
    if (isCommitButton(text)) {
      await this.note(s.userId, "blocked_commit", "ohne_freigabe", { text });
      throw new SentinelStop(`Sentinel: „${text}“ löst etwas Verbindliches aus. Den Knopf drückt nur die Freigabe – rufe web_ready mit dieser Kennung auf.`);
    }
    const before = s.page.url();
    s.blocked = undefined;
    await loc.click();
    await s.page.waitForLoadState("domcontentloaded").catch(() => undefined);
    await s.page.waitForLoadState("networkidle", { timeout: 6000 }).catch(() => undefined);
    const b = s.blocked as { url: string; why: string } | undefined;
    if (b) {
      // Sentinel hat die Navigation verhindert – zurück auf die Shop-Seite und Grund melden
      s.blocked = undefined;
      if (s.page.url() !== before) await s.page.goto(before, { waitUntil: "domcontentloaded" }).catch(() => undefined);
      throw new SentinelStop(b.why === "bezahlseite"
        ? `Sentinel: Weiterleitung zur Bezahlseite ${new URL(b.url).hostname} gesperrt – Zahlung dort macht der Nutzer selbst. Abbrechen und dem Nutzer den Link geben (bei Bestellungen request_order).`
        : `Sentinel: Link führt aus dem Shop heraus (${new URL(b.url).hostname}) – gesperrt.`);
    }
    return this.view(sid);
  }

  async type(sid: string, ref: string, value: string): Promise<string> {
    const loc = await this.el(sid, ref);
    const info = await loc.evaluate((e) => {
      const i = e as HTMLInputElement;
      return { type: i.type, name: i.name, id: i.id, autocomplete: i.autocomplete, label: i.labels?.[0]?.innerText ?? e.getAttribute("aria-label") ?? "" };
    });
    const b = fieldBlocked(info);
    if (b) throw new SentinelStop(b === "passwort" ? "Sentinel: Passwortfeld – dafür web_login." : "Sentinel: Zahlungsdaten gibt der Hausgeist nie ein. Zahlung im Shop-Konto hinterlegen oder an den Nutzer übergeben.");
    await loc.fill(value.slice(0, 2000));
    return "ok";
  }

  async select(sid: string, ref: string, option: string): Promise<string> {
    const loc = await this.el(sid, ref);
    await loc.selectOption({ label: option }).catch(() => loc.selectOption(option));
    return this.view(sid);
  }

  /** Anmeldung mit den Zugangsdaten aus dem Tresor – Katrina sieht sie nie. */
  async login(sid: string, userRef: string, passRef: string): Promise<string> {
    const s = this.need(sid);
    const host = new URL(s.page.url()).hostname;
    const cred = this.vault.credentials(s.userId, host) ?? this.vault.credentials(s.userId, s.domain);
    if (!cred) throw new SentinelStop(`Für ${s.domain} ist kein Zugang hinterlegt. Der Nutzer kann ihn in der App unter Einstellungen → Zugänge für Websites eintragen.`);
    const u = await this.el(sid, userRef);
    const p = await this.el(sid, passRef);
    if ((await p.getAttribute("type")) !== "password") throw new SentinelStop("Sentinel: Das zweite Feld ist kein Passwortfeld.");
    await u.fill(cred.username);
    await p.fill(cred.password);
    await p.press("Enter");
    await s.page.waitForLoadState("domcontentloaded").catch(() => undefined);
    await s.page.waitForLoadState("networkidle", { timeout: 8000 }).catch(() => undefined);
    await this.note(s.userId, "login", "ok", { domain: s.domain });
    return this.view(sid);
  }

  /**
   * Letzte Seite vor dem verbindlichen Schritt ist erreicht: Knopf (und bei Käufen den Betrag) prüfen, für die Freigabe festhalten.
   * expectedCents: Betrag, den der Agent auf der Seite sieht (Pflicht bei Käufen, sonst nur wenn etwas kostet).
   */
  async prepare(sid: string, buyRef: string, expectedCents: number | null): Promise<PreparedCheckout> {
    const s = this.need(sid);
    const loc = await this.el(sid, buyRef);
    const text = ((await loc.innerText().catch(() => "")) || (await loc.getAttribute("value")) || "").trim();
    if (!isCommitButton(text)) throw new SentinelStop(`Sentinel: „${text}“ ist kein Absende-/Kauf-Knopf – erst bis zur letzten Seite vor dem verbindlichen Schritt gehen.`);
    const page = await s.page.innerText("body");
    const purchase = isBuyButton(text) || /zahlungspflichtig|kostenpflichtig/i.test(page);
    let total: number | null = null;
    if (purchase || expectedCents) {
      total = checkoutTotal(page);
      if (!total) throw new SentinelStop("Sentinel: Kein Gesamtbetrag auf der Seite gefunden.");
      if (total > this.maxCents) throw new SentinelStop(`Sentinel: ${(total / 100).toFixed(2)} € liegt über der Grenze für Browser-Käufe (${(this.maxCents / 100).toFixed(0)} €).`);
      if (expectedCents == null || Math.abs(total - expectedCents) > Math.max(500, expectedCents * 0.15)) {
        throw new SentinelStop(`Sentinel: Gesamtbetrag auf der Seite ${(total / 100).toFixed(2)} €${expectedCents != null ? ` weicht deutlich von ${(expectedCents / 100).toFixed(2)} € ab` : " – Betrag fehlt in deiner Angabe"}. Prüfen und mit dem echten Betrag erneut.`);
      }
    }
    // Adresse merken – enthält sie (z. B. bei schlechten Shops) Zugangsdaten, ohne Parameter
    const pw = this.vault.credentials(s.userId, s.domain)?.password;
    const raw = s.page.url();
    const url = pw && (raw.includes(pw) || raw.includes(encodeURIComponent(pw))) ? raw.split("?")[0] : raw;
    const c: PreparedCheckout = { id: randomUUID(), sid, user_id: s.userId, domain: s.domain, allowed: [...s.allowed], url, buy_text: text, total_cents: total, purchase, created: Date.now() };
    this.prepared.set(c.id, c);
    this.touch(s);
    await this.note(s.userId, "ready", "ok", { domain: s.domain, total_cents: total, button: text });
    return c;
  }

  /**
   * Nach Freigabe: Bestellübersicht neu laden, Betrag gegen die Freigabe prüfen, Kauf-Knopf drücken.
   * Alles andere (Seite weg, Betrag höher, CAPTCHA) → kein Kauf, Übergabe.
   */
  async complete(checkoutId: string, grantedCents: number | null): Promise<{ ok: boolean; message: string; url?: string }> {
    const c = this.prepared.get(checkoutId);
    if (!c) return { ok: false, message: "Die vorbereitete Bestellung ist nicht mehr da (Add-on neu gestartet?)." };
    this.prepared.delete(checkoutId);
    if (Date.now() - c.created > 6 * 3_600_000) return { ok: false, message: "Die vorbereitete Bestellung ist älter als 6 Stunden.", url: c.url };
    try {
      // Noch offene Seite weiterverwenden (Formulareingaben bleiben erhalten). Nur Bestellübersichten lassen sich neu laden.
      const cur = this.sessions.get(c.sid);
      const live = cur && cur.userId === c.user_id && cur.domain === c.domain && cur.page.url() === c.url;
      if (!live) {
        if (!c.purchase) return { ok: false, message: "Das ausgefüllte Formular ist nicht mehr offen (Browser zwischendurch geschlossen) – bitte den Agenten erneut beauftragen.", url: c.url };
        if (!cur || cur.userId !== c.user_id || cur.domain !== c.domain) await this.start(c.sid, c.user_id, c.domain, c.allowed.filter((d) => d !== c.domain));
        await this.goto(c.sid, c.url);
      }
      const s = this.need(c.sid);
      const body = await s.page.innerText("body");
      const human = needsHuman(await s.page.content(), body);
      if (human) return { ok: false, message: `${human} auf der Bestellseite.`, url: c.url };
      const total = checkoutTotal(body);
      if (c.total_cents != null || /zahlungspflichtig|kostenpflichtig/i.test(body)) {
        const granted = grantedCents ?? 0;
        if (!total || !totalWithinGrant(total, granted)) {
          await this.note(c.user_id, "blocked_commit", "betrag", { page: total, granted });
          return { ok: false, message: `Betrag passt nicht: Seite ${total ? (total / 100).toFixed(2) : "?"} €, freigegeben ${(granted / 100).toFixed(2)} €.`, url: c.url };
        }
      }
      const btn = s.page.getByRole("button", { name: c.buy_text, exact: true }).or(s.page.locator(`input[type=submit][value="${c.buy_text.replace(/"/g, "")}"]`)).first();
      if (!(await btn.count())) return { ok: false, message: "Kauf-Knopf nicht mehr gefunden.", url: c.url };
      await btn.click();
      await s.page.waitForLoadState("domcontentloaded").catch(() => undefined);
      await s.page.waitForLoadState("networkidle", { timeout: 15000 }).catch(() => undefined);
      const after = await s.page.innerText("body").catch(() => "");
      const nr = /(bestell(?:nummer|nr\.?)|auftragsnummer|buchungsnummer|vorgangsnummer|reservierungsnummer|bestätigungsnummer|aktenzeichen|kundennummer|order (?:number|no\.?)|booking (?:reference|number))\s*:?\s*([A-Z0-9-]{4,})/i.exec(after)?.[2];
      const confirmed = Boolean(nr) || /(vielen dank|danke für|erfolgreich|ist eingegangen|haben wir erhalten|wurde (versendet|übermittelt|gebucht|reserviert|gekündigt|bestätigt)|bestellbestätigung|eingangsbestätigung|kündigungsbestätigung|thank you|successfully)/i.test(after);
      await this.note(c.user_id, c.purchase ? "buy" : "submit", confirmed ? "bestaetigt" : "unklar", { domain: c.domain, total_cents: total, nr: nr ?? null });
      if (!confirmed) return { ok: false, message: `„${c.buy_text}“ gedrückt, aber keine Bestätigung erkannt – bitte auf der Seite bzw. im Konto prüfen, bevor es nochmal versucht wird.`, url: s.page.url() };
      const euro = total ? ` für ${(total / 100).toFixed(2).replace(".", ",")} €` : "";
      const ref = nr ? ` (Nummer ${nr})` : "";
      // Bestätigungsseite für den Agenten (z. B. Kündigungsbestätigung festhalten)
      const proof = after.replace(/\s+/g, " ").slice(0, 400);
      return { ok: true, message: c.purchase ? `Bestellt bei ${c.domain}${euro}${ref}.` : `Erledigt auf ${c.domain}: „${c.buy_text}“${euro}${ref}. Bestätigung: ${proof}` };
    } catch (e) {
      log.warn(`Kauf abgebrochen: ${e instanceof Error ? e.message : e}`);
      return { ok: false, message: `Abgebrochen: ${e instanceof Error ? e.message : String(e)}`, url: c.url };
    }
  }

  /** Tab eines Agenten schließen. */
  async closeTab(sid: string): Promise<void> {
    const s = this.sessions.get(sid);
    if (!s) return;
    this.sessions.delete(sid);
    if (s.idle) clearTimeout(s.idle);
    await s.page.close().catch(() => undefined);
    // Kein Tab dieser Person mehr offen → Browser ganz schließen (spart Speicher auf dem Pi)
    if (![...this.sessions.values()].some((x) => x.userId === s.userId)) {
      const ctx = this.contexts.get(s.userId);
      this.contexts.delete(s.userId);
      await ctx?.then((c) => c.close()).catch(() => undefined);
    }
  }

  /** Alles schließen (Herunterfahren). */
  async close(): Promise<void> {
    for (const sid of [...this.sessions.keys()]) await this.closeTab(sid);
    for (const [k, c] of this.contexts) { this.contexts.delete(k); await c.then((x) => x.close()).catch(() => undefined); }
  }
}
