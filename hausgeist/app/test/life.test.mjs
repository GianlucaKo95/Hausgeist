import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LifeKnowledge, normBirthday, warrantyEnd } from "../dist/core/life-knowledge.js";

const fresh = () => new LifeKnowledge(mkdtempSync(join(tmpdir(), "life-")));

test("Geburtstage werden normalisiert", () => {
  assert.equal(normBirthday("3.5."), "05-03");
  assert.equal(normBirthday("03.05.1990"), "1990-05-03");
  assert.equal(normBirthday("1990-5-3"), "1990-05-03");
  assert.equal(normBirthday("irgendwann"), null);
});

test("Gewährleistung ab Kaufdatum", () => {
  assert.equal(warrantyEnd("2026-11-03", 24), "2028-11-03");
  assert.equal(warrantyEnd(null, 24), null);
});

test("Personen werden ergänzt statt doppelt angelegt", () => {
  const l = fresh();
  l.upsertPerson({ name: "Anna", relation: "Schwester", birthday: "22.12.", interests: ["Yoga"] });
  l.upsertPerson({ name: "anna", interests: ["Kaffee", "yoga"] });
  assert.equal(l.people().length, 1);
  assert.deepEqual(l.people()[0].interests, ["Yoga", "Kaffee"]);
  assert.deepEqual(l.birthdaysIn(14, "2026-12-08").map((p) => p.name), ["Anna"]);
});

test("Geschenke bleiben für die beschenkte Person geheim", () => {
  const l = fresh();
  const me = l.upsertPerson({ name: "Luca", user_id: "u1" });
  l.addGift(me.id, "Uhr", {});
  assert.equal(l.giftsFor(me.id, "u1").length, 0);
  assert.equal(l.giftsFor(me.id, "u2").length, 1);
});

test("Fristen und einmalige Meldung", () => {
  const l = fresh();
  l.upsertAsset({ name: "Waschmaschine", warranty_until: "2027-01-07" });
  l.upsertAsset({ name: "MG5", kind: "fahrzeug", dues: [{ label: "TÜV", date: "2027-01-05" }] });
  assert.equal(l.duesIn(30, "2026-12-08")[0].asset.name, "Waschmaschine");
  assert.equal(l.duesIn(28, "2026-12-08")[0].label, "TÜV");
  assert.ok(l.once("k"));
  assert.ok(!l.once("k"));
});

import { findPayments } from "../dist/core/banking-data.js";
test("Doppelzahlungen: alle passenden Abbuchungen werden gefunden", () => {
  const tx = (id, date, cents, iban) => ({ id, date, amount_cents: cents, name: "Wirtschaftsbetriebe Duisburg", iban, purpose: "", debit_order: false });
  const txs = [tx("a", "2026-12-04", -10084, "DE11"), tx("b", "2026-12-05", -10084, "DE11"), tx("c", "2026-12-05", -10084, "DE22"), tx("d", "2026-12-01", -10084, "DE11")];
  assert.deepEqual(findPayments(txs, { iban: "DE11", amount_cents: 10084, since: "2026-12-04T08:00:00Z" }).map((t) => t.id), ["a", "b"]);
});

test("Leben: namenlosen Personeneintrag entfernen, Geschenke übertragen", async () => {
  const { LifeKnowledge } = await import("../dist/core/life-knowledge.js");
  const l = new LifeKnowledge(mkdtempSync(join(tmpdir(), "life-")));
  const alt = l.upsertPerson({ name: "Schwester", relation: "Schwester" });
  l.upsertPerson({ name: "Ariana", relation: "Schwester", birthday: "1998-08-11" });
  l.addGift(alt.id, "Parfum", {});
  const r = l.removePerson(alt.id, "Ariana");
  assert.deepEqual(r, { removed: "Schwester", gifts_moved: 1 });
  assert.deepEqual(l.people().map((p) => p.name), ["Ariana"]);
});
