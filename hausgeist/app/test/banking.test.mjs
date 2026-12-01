import { test } from "node:test";
import assert from "node:assert/strict";
import { findRecurring, priceIncrease, anomalies, findPayment, counterpartyKey, businessDaysBetween } from "../dist/core/banking-data.js";
import { normalizeStatements } from "../dist/adapters/payment.js";

const tx = (date, cents, name, extra = {}) => ({ id: `${date}${name}${cents}`, date, amount_cents: cents, name, iban: "", purpose: "", debit_order: true, ...extra });

test("Regelmäßige Zahlungen und Preiserhöhung", () => {
  const txs = [
    tx("2026-08-03", -1299, "Netflix International B.V."), tx("2026-09-03", -1299, "Netflix International B.V."),
    tx("2026-10-03", -1299, "Netflix International B.V."), tx("2026-11-03", -1399, "NETFLIX INTERNATIONAL BV"),
    tx("2026-11-10", -4523, "REWE Markt GmbH"),
  ];
  const r = findRecurring("a", txs);
  assert.equal(r.length, 1);
  assert.equal(r[0].interval, "monatlich");
  assert.equal(r[0].next_date, "2026-12-03");
  assert.equal(priceIncrease(r[0]), 100);
});

test("Auffälligkeiten: doppelt und neue Lastschrift", () => {
  const old = [tx("2026-08-01", -5000, "Stadtwerke Duisburg AG"), tx("2026-09-01", -5000, "Stadtwerke Duisburg AG")];
  const dup = [tx("2026-11-20", -2999, "Telekom Deutschland GmbH"), tx("2026-11-21", -2999, "Telekom Deutschland GmbH", { id: "x2" })];
  const fresh = [...dup, tx("2026-11-22", -8900, "Fitnessstudio XY")];
  const res = anomalies([...old, ...fresh], fresh);
  assert.ok(res.some((a) => a.reason === "doppelt"));
  assert.ok(res.some((a) => a.reason === "neue_lastschrift"));
});

test("Zahlungsabgleich und Hilfsfunktionen", () => {
  const txs = [tx("2026-11-28", -12345, "Handwerker", { iban: "DE02120300000000202051", debit_order: false })];
  assert.ok(findPayment(txs, { iban: "DE02 1203 0000 0000 2020 51", amount_cents: 12345, since: "2026-11-27T10:00:00Z" }));
  assert.equal(findPayment(txs, { iban: "DE02120300000000202051", amount_cents: 12345, since: "2026-11-29T10:00:00Z" }), null);
  assert.equal(counterpartyKey({ name: "PayPal (Europe) S.a.r.l. et Cie., S.C.A.", iban: "", purpose: "" }), "paypal europe");
  assert.equal(businessDaysBetween("2026-11-27", new Date("2026-12-01T12:00:00Z")), 2); // Fr → Di: Mo, Di
});

test("MT940-Buchungen vereinheitlichen", () => {
  const st = [{ transactions: [
    { amount: 12.99, isExpense: true, isCredit: false, entryDate: "2026-11-03", valueDate: "2026-11-03", description: "SEPA-BASISLASTSCHRIFT", code: "NDDT", descriptionStructured: { name: "Netflix", iban: "NL00XXX", text: "SEPA-BASISLASTSCHRIFT", reference: { raw: "Abo November" } } },
    { amount: 2500, isExpense: false, isCredit: true, entryDate: "2026-11-30", valueDate: "2026-11-30", description: "GUTSCHRIFT", code: "NTRF", descriptionStructured: { name: "Arbeitgeber", iban: "", text: "LOHN", reference: { raw: "Gehalt" } } },
  ] }];
  const out = normalizeStatements("DE02120300000000202051", st);
  assert.equal(out[0].amount_cents, -1299);
  assert.equal(out[0].debit_order, true);
  assert.equal(out[1].amount_cents, 250000);
  assert.equal(out[1].purpose, "Gehalt");
  assert.notEqual(out[0].id, out[1].id);
});
