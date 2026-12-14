import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import type { BrowserContext, Page } from "playwright-core";
import { audit } from "../core/db.js";
import { logger } from "../core/log.js";
import type { ShopVault } from "../core/shop-vault.js";
import {
  shopDomain, isBlockedShop, navigationAllowed, isBuyButton, fieldBlocked, needsHuman, isPaymentProvider,
  checkoutTotal, totalWithinGrant,
} from "../core/sentinel.js";

const log = logger("shop-browser");
const CHROMIUM = [process.env.HG_CHROMIUM ?? "", "/usr/bin/chromium-browser", "/usr/bin/chromium"].filter(Boolean);

/** Stopp durch Sentinel: Katrina bekommt den Grund, der Nutzer übernimmt an dieser Stelle. */
export class SentinelStop extends Error {}

export interface PreparedCheckout {
  id: string; user_id: string; domain: string; url: string; buy_text: string; total_cents: number; created: number;
}

interface Session { userId: string; domain: string; ctx: BrowserContext; page: Page; refs: number; idle?: NodeJS.Timeout; blocked?: { url: string; why: string } }

/**
 * Echter Browser (Chromium, headless) auf dem Pi – je Nutzer ein eigenes, dauerhaftes Profil, damit Anmeldung
 * und Warenkorb erhalten bleiben. Er gibt sich als das aus, was er ist (kein Verschleiern), und jede Aktion
 * geht durch Sentinel. Immer nur eine Sitzung gleichzeitig (Leistung des Pi).
 */
export class ShopBrowser {
  private session?: Session;
  private readonly prepared = new Map<string, PreparedCheckout>();

  constructor(private readonly dataDir: string, private readonly vault: ShopVault, private readonly maxCents: number) {}

  static available(): boolean { return CHROMIUM.some((p) => existsSync(p)); }

  private async note(userId: string, action: string, result: string, detail: Record<string, unknown> = {}) {
    await audit({ agent: "sentinel", action, level: 2, user_id: userId, result, detail }).catch(() => undefined);
  }

  /** Shop öffnen – startet bzw. wechselt die Sitzung auf diese Shop-Domain. */
  async open(userId: string, url: string): Promise<string> {
    if (isBlockedShop(url)) throw new SentinelStop("Amazon bedient der Browser nicht – dort öffnet sich nach der Freigabe der Warenkorb, und du schließt selbst ab.");
    if (!/^https:\/\//i.test(url)) throw new SentinelStop("Nur https-Seiten");
    const domain = shopDomain(url);
    if (!this.session || this.session.userId !== userId || this.session.domain !== domain) await this.start(userId, domain);
    await this.goto(url);
    return this.view();
  }

  private async start(userId: string, domain: string) {
    await this.close();
    const exe = CHROMIUM.find((p) => existsSync(p));
    if (!exe) throw new Error("Chromium ist im Add-on nicht installiert");
    const { chromium } = await import("playwright-core");
    const dir = join(this.dataDir, "browser", userId.slice(0, 8));
    mkdirSync(dir, { recursive: true });
    const ctx = await chromium.launchPersistentContext(dir, {
      executablePath: exe, headless: true, locale: "de-DE", timezoneId: "Europe/Berlin",
      viewport: { width: 1280, height: 900 }, ignoreHTTPSErrors: process.env.HG_TEST === "1", args: ["--no-sandbox", "--disable-dev-shm-usage"],
    });
    // Sentinel: Hauptnavigation nur innerhalb der Shop-Domain. Bilder, Skripte, CDNs dürfen laden.
    await ctx.route("**/*", async (route) => {
      const req = route.request();
      if (req.isNavigationRequest() && req.frame() === req.frame().page().mainFrame() && !navigationAllowed(domain, req.url())) {
        const why = isPaymentProvider(req.url()) ? "bezahlseite" : "fremde_domain";
        void this.note(userId, "blocked_navigation", why, { url: req.url().slice(0, 200) });
        if (this.session) this.session.blocked = { url: req.url(), why };
        return route.abort("blockedbyclient");
      }
      return route.continue();
    });
    const page = ctx.pages()[0] ?? await ctx.newPage();
    page.setDefaultTimeout(20_000);
    this.session = { userId, domain, ctx, page, refs: 0 };
    log.info(`Shop-Browser gestartet für ${domain}`);
  }

  private touch() {
    const s = this.session;
    if (!s) return;
    if (s.idle) clearTimeout(s.idle);
    s.idle = setTimeout(() => void this.close(), 10 * 60_000);
  }

  private need(): Session {
    if (!this.session) throw new Error("Kein Shop geöffnet – erst shop_open");
    this.touch();
    return this.session;
  }

  private async goto(url: string) {
    const s = this.need();
    if (!navigationAllowed(s.domain, url)) throw new SentinelStop(`Sentinel: ${url} liegt außerhalb von ${s.domain}`);
    await s.page.goto(url, { waitUntil: "domcontentloaded" });
    await s.page.waitForLoadState("networkidle", { timeout: 8000 }).catch(() => undefined);
  }

  /** Seite für Katrina: Text (gekürzt) und bedienbare Elemente mit Kennung. Passwort- und Zahlungsfelder ohne Inhalt. */
  async view(): Promise<string> {
    const s = this.need();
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
      const extra = blocked === "passwort" ? " [Passwort – nur shop_login]" : blocked === "zahlung" ? " [Zahlungsfeld – gesperrt]" : isBuyButton(e.text) ? " [KAUF-KNOPF – nur nach Freigabe]" : "";
      return `${e.ref} ${kind}: ${e.text || e.label || e.name || e.id || "?"}${e.value ? ` (=${e.value})` : ""}${extra}`;
    });
    // Nie Zugangsdaten an Katrina: Adresse ohne Parameter, Passwort aus dem Tresor überall unkenntlich
    const pw = this.vault.credentials(s.userId, s.domain)?.password;
    const out = `Seite: ${await p.title()} – ${p.url().split(/[?#]/)[0]}\n\nText:\n${text}\n\nElemente:\n${lines.join("\n")}`;
    return pw && pw.length >= 4 ? out.split(pw).join("•••") : out;
  }

  private async el(ref: string) {
    const s = this.need();
    if (!/^e\d+$/.test(ref)) throw new Error("Ungültige Kennung");
    const loc = s.page.locator(`[data-hg="${ref}"]`).first();
    if (!(await loc.count())) throw new Error(`${ref} nicht mehr auf der Seite – shop_view neu laden`);
    return loc;
  }

  async click(ref: string): Promise<string> {
    const s = this.need();
    const loc = await this.el(ref);
    const text = (await loc.innerText().catch(() => "")) || (await loc.inputValue().catch(() => "")) || (await loc.getAttribute("value")) || "";
    if (isBuyButton(text)) {
      await this.note(s.userId, "blocked_buy", "ohne_freigabe", { text });
      throw new SentinelStop("Sentinel: Das ist der Kauf-Knopf. Den drückt nur die Freigabe – rufe shop_checkout_ready mit dieser Kennung auf.");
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
        ? `Sentinel: Weiterleitung zur Bezahlseite ${new URL(b.url).hostname} gesperrt – Zahlung dort macht der Nutzer selbst. Abbrechen und request_order nehmen.`
        : `Sentinel: Link führt aus dem Shop heraus (${new URL(b.url).hostname}) – gesperrt.`);
    }
    return this.view();
  }

  async type(ref: string, value: string): Promise<string> {
    const loc = await this.el(ref);
    const info = await loc.evaluate((e) => {
      const i = e as HTMLInputElement;
      return { type: i.type, name: i.name, id: i.id, autocomplete: i.autocomplete, label: i.labels?.[0]?.innerText ?? e.getAttribute("aria-label") ?? "" };
    });
    const b = fieldBlocked(info);
    if (b) throw new SentinelStop(b === "passwort" ? "Sentinel: Passwortfeld – dafür shop_login." : "Sentinel: Zahlungsdaten gibt der Hausgeist nie ein. Zahlung im Shop-Konto hinterlegen oder an den Nutzer übergeben.");
    await loc.fill(value.slice(0, 200));
    return "ok";
  }

  async select(ref: string, option: string): Promise<string> {
    const loc = await this.el(ref);
    await loc.selectOption({ label: option }).catch(() => loc.selectOption(option));
    return this.view();
  }

  /** Anmeldung mit den Zugangsdaten aus dem Tresor – Katrina sieht sie nie. */
  async login(userRef: string, passRef: string): Promise<string> {
    const s = this.need();
    const cred = this.vault.credentials(s.userId, s.domain);
    if (!cred) throw new SentinelStop(`Für ${s.domain} ist kein Zugang hinterlegt. Der Nutzer kann ihn in der App unter Einstellungen → Shop-Zugänge eintragen.`);
    const u = await this.el(userRef);
    const p = await this.el(passRef);
    if ((await p.getAttribute("type")) !== "password") throw new SentinelStop("Sentinel: Das zweite Feld ist kein Passwortfeld.");
    await u.fill(cred.username);
    await p.fill(cred.password);
    await p.press("Enter");
    await s.page.waitForLoadState("domcontentloaded").catch(() => undefined);
    await s.page.waitForLoadState("networkidle", { timeout: 8000 }).catch(() => undefined);
    await this.note(s.userId, "login", "ok", { domain: s.domain });
    return this.view();
  }

  /** Bestellübersicht ist erreicht: Kauf-Knopf und Betrag prüfen, für die Freigabe festhalten. */
  async prepare(buyRef: string, expectedCents: number): Promise<PreparedCheckout> {
    const s = this.need();
    const loc = await this.el(buyRef);
    const text = ((await loc.innerText().catch(() => "")) || (await loc.getAttribute("value")) || "").trim();
    if (!isBuyButton(text)) throw new SentinelStop(`Sentinel: „${text}“ ist kein Kauf-Knopf – erst bis zur letzten Seite vor dem Kauf gehen.`);
    const page = await s.page.innerText("body");
    const total = checkoutTotal(page);
    if (!total) throw new SentinelStop("Sentinel: Kein Gesamtbetrag auf der Seite gefunden.");
    if (total > this.maxCents) throw new SentinelStop(`Sentinel: ${(total / 100).toFixed(2)} € liegt über der Grenze für Browser-Käufe (${(this.maxCents / 100).toFixed(0)} €).`);
    if (Math.abs(total - expectedCents) > Math.max(500, expectedCents * 0.15)) {
      throw new SentinelStop(`Sentinel: Gesamtbetrag auf der Seite ${(total / 100).toFixed(2)} € weicht deutlich von ${(expectedCents / 100).toFixed(2)} € ab – prüfen (Versand? Menge?) und mit dem echten Betrag erneut.`);
    }
    // Adresse merken – enthält sie (z. B. bei schlechten Shops) Zugangsdaten, ohne Parameter
    const pw = this.vault.credentials(s.userId, s.domain)?.password;
    const raw = s.page.url();
    const url = pw && (raw.includes(pw) || raw.includes(encodeURIComponent(pw))) ? raw.split("?")[0] : raw;
    const c: PreparedCheckout = { id: randomUUID(), user_id: s.userId, domain: s.domain, url, buy_text: text, total_cents: total, created: Date.now() };
    this.prepared.set(c.id, c);
    await this.note(s.userId, "checkout_ready", "ok", { domain: s.domain, total_cents: total });
    return c;
  }

  /**
   * Nach Freigabe: Bestellübersicht neu laden, Betrag gegen die Freigabe prüfen, Kauf-Knopf drücken.
   * Alles andere (Seite weg, Betrag höher, CAPTCHA) → kein Kauf, Übergabe.
   */
  async complete(checkoutId: string, grantedCents: number): Promise<{ ok: boolean; message: string; url?: string }> {
    const c = this.prepared.get(checkoutId);
    if (!c) return { ok: false, message: "Die vorbereitete Bestellung ist nicht mehr da (Add-on neu gestartet?)." };
    this.prepared.delete(checkoutId);
    if (Date.now() - c.created > 6 * 3_600_000) return { ok: false, message: "Die vorbereitete Bestellung ist älter als 6 Stunden.", url: c.url };
    try {
      if (!this.session || this.session.userId !== c.user_id || this.session.domain !== c.domain) await this.start(c.user_id, c.domain);
      await this.goto(c.url);
      const s = this.need();
      const body = await s.page.innerText("body");
      const human = needsHuman(await s.page.content(), body);
      if (human) return { ok: false, message: `${human} auf der Bestellseite.`, url: c.url };
      const total = checkoutTotal(body);
      if (!total || !totalWithinGrant(total, grantedCents)) {
        await this.note(c.user_id, "blocked_buy", "betrag", { page: total, granted: grantedCents });
        return { ok: false, message: `Betrag passt nicht mehr: Seite ${total ? (total / 100).toFixed(2) : "?"} €, freigegeben ${(grantedCents / 100).toFixed(2)} €.`, url: c.url };
      }
      const btn = s.page.getByRole("button", { name: c.buy_text, exact: true }).or(s.page.locator(`input[type=submit][value="${c.buy_text.replace(/"/g, "")}"]`)).first();
      if (!(await btn.count())) return { ok: false, message: "Kauf-Knopf nicht mehr gefunden.", url: c.url };
      await btn.click();
      await s.page.waitForLoadState("domcontentloaded").catch(() => undefined);
      await s.page.waitForLoadState("networkidle", { timeout: 15000 }).catch(() => undefined);
      const after = await s.page.innerText("body").catch(() => "");
      const nr = /(bestell(?:nummer|nr\.?)|auftragsnummer|order (?:number|no\.?))\s*:?\s*([A-Z0-9-]{4,})/i.exec(after)?.[2];
      const confirmed = Boolean(nr) || /(vielen dank für (deine|ihre) bestellung|bestellung (ist )?eingegangen|bestellbestätigung|thank you for your order)/i.test(after);
      await this.note(c.user_id, "buy", confirmed ? "bestaetigt" : "unklar", { domain: c.domain, total_cents: total, order_nr: nr ?? null });
      if (!confirmed) return { ok: false, message: "Kauf-Knopf gedrückt, aber keine Bestätigung erkannt – bitte im Shop-Konto prüfen, bevor nochmal bestellt wird.", url: s.page.url() };
      return { ok: true, message: `Bestellt bei ${c.domain} für ${(total / 100).toFixed(2).replace(".", ",")} €${nr ? ` (Bestellnummer ${nr})` : ""}.` };
    } catch (e) {
      log.warn(`Kauf abgebrochen: ${e instanceof Error ? e.message : e}`);
      return { ok: false, message: `Abgebrochen: ${e instanceof Error ? e.message : String(e)}`, url: c.url };
    }
  }

  async close(): Promise<void> {
    const s = this.session;
    this.session = undefined;
    if (s?.idle) clearTimeout(s.idle);
    await s?.ctx.close().catch(() => undefined);
  }
}
