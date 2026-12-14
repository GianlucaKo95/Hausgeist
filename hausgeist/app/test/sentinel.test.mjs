import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
const S = await import("../dist/core/sentinel.js");

test("Sentinel: Navigation nur im Shop, Amazon und Bezahlseiten gesperrt", () => {
  assert.equal(S.shopDomain("https://www.otto.de/p/abc"), "otto.de");
  assert.ok(S.navigationAllowed("otto.de", "https://www.otto.de/kasse"));
  assert.ok(S.navigationAllowed("otto.de", "https://login.otto.de/"));
  assert.ok(!S.navigationAllowed("otto.de", "https://www.paypal.com/checkout"));
  assert.ok(!S.navigationAllowed("otto.de", "http://www.otto.de/"));
  assert.ok(S.isBlockedShop("https://www.amazon.de/dp/B0"));
  assert.ok(!S.navigationAllowed("amazon.de", "https://www.amazon.de/"));
  assert.ok(S.isPaymentProvider("https://www.paypal.com/x"));
});

test("Sentinel: Kauf-Knopf, gesperrte Felder, CAPTCHA", () => {
  for (const t of ["Zahlungspflichtig bestellen", "Jetzt kaufen", "Kaufen", "Bestellung abschicken", "Place order"]) assert.ok(S.isBuyButton(t), t);
  for (const t of ["In den Warenkorb", "Zur Kasse", "Weiter zur Zahlung", "Auf den Merkzettel"]) assert.ok(!S.isBuyButton(t), t);
  assert.equal(S.fieldBlocked({ type: "password" }), "passwort");
  assert.equal(S.fieldBlocked({ type: "text", autocomplete: "cc-number" }), "zahlung");
  assert.equal(S.fieldBlocked({ type: "text", name: "iban" }), "zahlung");
  assert.equal(S.fieldBlocked({ type: "text", name: "street" }), null);
  assert.ok(S.needsHuman('<iframe src="https://www.google.com/recaptcha/api2"></iframe>', ""));
  assert.ok(S.needsHuman("", "Bitte gib den Bestätigungscode ein"));
});

test("Sentinel: Gesamtbetrag lesen und gegen Freigabe prüfen", () => {
  assert.deepEqual(S.amountsIn("Artikel 1.299,00 € Versand 4,95 €"), [129900, 495]);
  assert.equal(S.checkoutTotal("Zwischensumme 299,00 €\nVersand 4,95 €\nGesamtsumme 303,95 €"), 30395);
  assert.ok(S.totalWithinGrant(30395, 30395));
  assert.ok(S.totalWithinGrant(30480, 30395));
  assert.ok(!S.totalWithinGrant(31000, 30395));
});

test("Tresor: verschlüsselt, Liste ohne Passwort", async () => {
  const { ShopVault } = await import("../dist/core/shop-vault.js");
  const dir = mkdtempSync(join(tmpdir(), "vault-"));
  const v = new ShopVault(dir);
  v.set("u1", "www.otto.de", "luca@example.de", "geheim123");
  const { readFileSync } = await import("node:fs");
  assert.ok(!readFileSync(join(dir, "shop-vault.json"), "utf8").includes("geheim123"));
  assert.deepEqual(v.list("u1"), [{ domain: "otto.de", username: "lu…@example.de" }]);
  assert.equal(v.credentials("u1", "login.otto.de").password, "geheim123");
  assert.equal(v.credentials("u2", "otto.de"), null);
});

test("Sentinel: verbindliche Knöpfe über Käufe hinaus, Cookie/Login frei", () => {
  for (const t of ["Kündigung absenden", "Jetzt buchen", "Tisch reservieren", "Termin bestätigen", "Antrag einreichen", "Nachricht senden", "Verbindlich anmelden"]) assert.ok(S.isCommitButton(t), t);
  for (const t of ["Alle Cookies akzeptieren", "Auswahl bestätigen", "Anmelden", "Einloggen", "Weiter", "Suchen", "Zurück"]) assert.ok(!S.isCommitButton(t), t);
  assert.ok(S.navigationAllowed(["vodafone.de", "vodafone-login.de"], "https://www.vodafone-login.de/x"));
});
