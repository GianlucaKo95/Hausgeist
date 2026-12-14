/**
 * Sentinel – Sicherheitsschicht zwischen Katrina und dem Shop-Browser.
 *
 * Katrina (das Sprachmodell) bedient den Browser nur über Werkzeuge; jede Aktion geht hier durch.
 * Sentinel ist reiner Code ohne Modell, lässt sich also nicht überreden:
 *  - Navigation nur auf der Domain des Shops (Amazon grundsätzlich gesperrt)
 *  - Passwörter füllt nur der Tresor ein (Katrina sieht sie nie), Zahlungsfelder werden nie befüllt
 *  - CAPTCHAs, Zwei-Faktor-Codes und fremde Bezahlseiten → Stopp, Übergabe an den Nutzer
 *  - Der Kauf-Knopf geht nur mit einer Freigabe aus der App, und nur wenn der Betrag auf der Seite passt
 */

/** Diese Shops bedient der Browser nie (Nutzungsbedingungen verbieten Automatisierung). */
const BLOCKED = [/(^|\.)amazon\.[a-z.]+$/i, /(^|\.)amzn\.[a-z.]+$/i, /(^|\.)a\.co$/i];

export function hostOf(url: string): string {
  try { return new URL(url).hostname.toLowerCase(); } catch { return ""; }
}

/** Registrierbare Domain, grob (shop.example.co.uk → example.co.uk). */
export function shopDomain(url: string): string {
  const h = hostOf(url).replace(/^www\./, "");
  const parts = h.split(".");
  const twoLevel = /^(co|com|org|net|ac|gv)\.[a-z]{2}$/.test(parts.slice(-2).join("."));
  return parts.slice(twoLevel ? -3 : -2).join(".");
}

export function isBlockedShop(url: string): boolean {
  const h = hostOf(url);
  return !h || BLOCKED.some((r) => r.test(h));
}

/** Darf der Browser diese Seite als Hauptseite öffnen? */
export function navigationAllowed(domain: string | string[], url: string): boolean {
  if (/^(about:blank|data:)/.test(url)) return true;
  if (!/^https:\/\//i.test(url)) return false;
  const h = hostOf(url);
  if (isBlockedShop(url)) return false;
  return (Array.isArray(domain) ? domain : [domain]).some((d) => h === d || h.endsWith(`.${d}`));
}

/** Knopf, der einen Kauf auslöst (kostenpflichtig bestellen, jetzt kaufen, bezahlen …). */
export function isBuyButton(text: string): boolean {
  const t = text.replace(/\s+/g, " ").trim().toLowerCase();
  if (!t || t.length > 80) return false;
  if (/warenkorb|merkzettel|wunschliste|zur kasse|weiter|in den korb|vormerken/.test(t)) return false;
  return /zahlungspflichtig|kostenpflichtig|kaufen|jetzt bezahlen|bezahlen und|bestellung (abschicken|absenden|aufgeben|abschließen)|jetzt bestellen|^bestellen$|place order|buy now|pay now|complete (order|purchase)|submit order/.test(t);
}

/**
 * Knopf, der etwas Verbindliches auslöst – Kauf, aber auch Absenden, Buchen, Kündigen, Reservieren, Anmelden zu etwas.
 * Cookie-Banner und Login-Knöpfe zählen nicht.
 */
export function isCommitButton(text: string): boolean {
  if (isBuyButton(text)) return true;
  const t = text.replace(/\s+/g, " ").trim().toLowerCase();
  if (!t || t.length > 80) return false;
  if (/cookie|auswahl|einstellungen|akzeptieren|ablehnen|zustimmen und weiter|alle erlauben|suchen|filter|weiter$|zurück|abbrechen|schließen|^anmelden$|^einloggen$|^login$|log in|sign in/.test(t)) return false;
  return /absenden|abschicken|^senden$|nachricht senden|anfrage senden|verbindlich|buchen|kündigen|kündigung|reservieren|reservierung bestätigen|termin (bestätigen|buchen|vereinbaren)|bestätigen$|einreichen|beantragen|übermitteln|anmeldung abschließen|registrierung abschließen|widerruf|vertrag abschließen|submit|confirm|book now|reserve|cancel (subscription|contract|membership)/.test(t);
}

export interface FieldInfo { type?: string; name?: string; id?: string; autocomplete?: string; label?: string }

/** Felder, in die Katrina nie selbst tippen darf. */
export function fieldBlocked(f: FieldInfo): "passwort" | "zahlung" | null {
  const all = [f.type, f.name, f.id, f.autocomplete, f.label].filter(Boolean).join(" ").toLowerCase();
  if (f.type === "password" || /current-password|new-password|one-time-code/.test(all)) return "passwort";
  if (/\bcc-|card|karte|kreditkarte|cvc|cvv|prüfziffer|iban|bic|kontonummer|security code|ablaufdatum|expir/.test(all)) return "zahlung";
  return null;
}

/** Hinweise auf CAPTCHA/Bot-Prüfung oder Zwei-Faktor auf der Seite. */
export function needsHuman(html: string, text: string): string | null {
  if (/recaptcha|hcaptcha|challenges\.cloudflare\.com|turnstile|captcha-delivery|arkoselabs|funcaptcha/i.test(html)) return "Sicherheitsprüfung (CAPTCHA)";
  if (/(bestätigungscode|sicherheitscode|verifizierungscode|einmalcode|zwei-faktor|2-faktor|verification code|one-time code)/i.test(text)) return "Bestätigungscode";
  return null;
}

/** Bekannte fremde Bezahlseiten – dort übernimmt immer der Nutzer. */
export function isPaymentProvider(url: string): boolean {
  return /(^|\.)(paypal|klarna|sofort|giropay|stripe|adyen|mollie|unzer|computop|payone|worldline|apple|google)\.[a-z.]+$/i.test(hostOf(url));
}

/** Geldbeträge aus Text („1.234,56 €“, „€ 99,00“, „EUR 12.50“) in Cent. */
export function amountsIn(text: string): number[] {
  const out: number[] = [];
  const re = /(?:€|eur)\s*(\d{1,3}(?:[.\s]\d{3})*(?:,\d{2})|\d+(?:[.,]\d{2})?)|(\d{1,3}(?:[.\s]\d{3})*,\d{2}|\d+[.,]\d{2})\s*(?:€|eur)/gi;
  for (const m of text.matchAll(re)) {
    const raw = (m[1] ?? m[2]).replace(/\s/g, "");
    const v = /,\d{2}$/.test(raw) ? raw.replace(/\./g, "").replace(",", ".") : raw.replace(/,/g, "");
    const n = Math.round(Number(v) * 100);
    if (Number.isFinite(n) && n > 0) out.push(n);
  }
  return out;
}

/** Gesamtbetrag auf einer Bestellübersicht: Betrag in der Nähe von „Gesamt/Summe/zu zahlen“, sonst der größte. */
export function checkoutTotal(text: string): number | null {
  const near = [...text.matchAll(/(gesamt(?:summe|betrag|preis)?|summe|zu zahlen|endbetrag|total|rechnungsbetrag)[^\n€\d]{0,40}([^\n]{0,40})/gi)]
    .flatMap((m) => amountsIn(m[2]));
  if (near.length) return Math.max(...near);
  const all = amountsIn(text);
  return all.length ? Math.max(...all) : null;
}

/** Passt der Betrag auf der Seite zur Freigabe? Höchstens 1 % bzw. 1 € darüber (Rundung/Versand). */
export function totalWithinGrant(pageCents: number, grantedCents: number): boolean {
  return pageCents <= grantedCents + Math.max(100, Math.round(grantedCents * 0.01));
}
