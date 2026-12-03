import { test } from "node:test";
import assert from "node:assert/strict";
import { dhlNumbers } from "../dist/core/parcels.js";
import { DIGEST_TITLES } from "../dist/core/push-digest.js";

test("DHL-Sendungsnummern werden erkannt", () => {
  const t = "Ihre Sendung JJD000390007812345678 ist unterwegs. Alternativ 00340434161234567890 oder 123456789012.";
  const n = dhlNumbers(t);
  assert.ok(n.includes("JJD000390007812345678"));
  assert.ok(n.includes("00340434161234567890"));
  assert.ok(n.includes("123456789012"));
});

test("Direkte Mitteilungen werden nicht erneut einsortiert", () => {
  assert.ok(DIGEST_TITLES.test("Donna · Für dich zu tun"));
  assert.ok(DIGEST_TITLES.test("Donna · Wichtige Mail"));
  assert.ok(DIGEST_TITLES.test("Katrina · Paket abholen"));
  assert.ok(!DIGEST_TITLES.test("Donna · Mail-Überblick"));
});

import { addressedAgent } from "../dist/core/agent-names.js";
test("Direkt angesprochene Agenten werden erkannt", () => {
  assert.equal(addressedAgent("Catrina Check mal wo mein Paket ist"), "shopping");
  assert.equal(addressedAgent("Hey Luis, wie lief der Tag?"), "finance");
  assert.equal(addressedAgent("@Donna hast du neue Mails?"), "communication");
  assert.equal(addressedAgent("Scotty wann ist Schwimmen"), "family");
  assert.equal(addressedAgent("Harvey, mach mal"), "koordinator");
  assert.equal(addressedAgent("Wo ist mein Paket?"), null);
  assert.equal(addressedAgent("Mein Paket von Katrina"), null);
});
