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

import { sniffMime } from "../dist/agents/extract.js";
test("Dateityp wird am Inhalt erkannt, nicht am Namen", () => {
  const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(40)]);
  assert.equal(sniffMime(jpeg, "application/pdf"), "image/jpeg");
  assert.equal(sniffMime(Buffer.from("%PDF-1.7 xxxxxxxxxxxxxxxx"), "image/jpeg"), "application/pdf");
  assert.equal(sniffMime(Buffer.from("unbekannt-unbekannt"), "application/pdf"), "application/pdf");
});

import { mediumFromHitab, tanWithMedium } from "../dist/adapters/payment.js";
test("TAN-Medium aus HITAB und HKTAN mit Bezug HKCCS", () => {
  const segs = [[["HITAB", "4", "4", "3"], ["0"], ["M", "1", "", "", "", "", "", "", "", "", "", "", "Mein iPhone", ""]]];
  assert.equal(mediumFromHitab(segs), "Mein iPhone");
  assert.deepEqual(tanWithMedium(7, "HKCCS", 4, "Mein iPhone").serialize(), ["4", "HKCCS", "", "", "", "", "", "", "", "", "Mein iPhone"]);
  assert.deepEqual(tanWithMedium(7, "HKCCS", 4, "Mein iPhone", { iban: "DE1", bic: "B" }).serialize()[2], ["DE1", "B"]);
  assert.deepEqual(tanWithMedium(7, "HKCCS", 4).serialize(), ["4", "HKCCS"]);
});

import { sepaText } from "../dist/adapters/payment.js";
test("Überweisungstexte im SEPA-Zeichensatz", () => {
  assert.equal(sepaText("Kunden-Ref. 700001913115 - Annika u. Gianluca Köhni", 140), "Kunden-Ref. 700001913115 - Annika u. Gianluca Koehni");
  assert.equal(sepaText("Wirtschaftsbetriebe Duisburg – AöR & Co", 70), "Wirtschaftsbetriebe Duisburg AoeR + Co");
});

import { finTsEscape } from "../dist/adapters/payment.js";
test("SEPA-Kennung wird für FinTS maskiert (idempotent)", () => {
  assert.equal(finTsEscape("urn:iso:std:iso:20022:tech:xsd:pain.001.001.03"), "urn?:iso?:std?:iso?:20022?:tech?:xsd?:pain.001.001.03");
  assert.equal(finTsEscape("urn?:iso?:std"), "urn?:iso?:std");
});

import { vopParams, vopResult } from "../dist/adapters/payment.js";
test("Namensabgleich: Parameter und Ergebnis lesen", () => {
  const bpd = [[["HIVPPS", "40", "1", "4"], ["1"], ["1"], ["0"], ["1", "N", "V", "N", "N", "sepade.pain.002.001.10.xsd", "HKCCS", "HKIPZ"]]];
  assert.deepEqual(vopParams(bpd), { format: "sepade.pain.002.001.10.xsd", orders: ["HKCCS", "HKIPZ"], version: 1 });
  const res = [[["HIVPP", "5", "1", "3"], ["VOPID123"], [""], [""], [""], [""], ["DE62...", "", "Wirtschaftsbetriebe Duisburg AoeR", "", "RVMC", ""], ["Hinweis"], ["2"]]];
  const v = vopResult(res);
  assert.equal(v.vopId, "VOPID123");
  assert.equal(v.result, "RVMC");
  assert.equal(v.closeName, "Wirtschaftsbetriebe Duisburg AoeR");
});

import { buildPain001v09 } from "../dist/adapters/payment.js";
test("pain.001.001.09: BICFI und Ausführungsdatum mit Dt", () => {
  const x = buildPain001v09({ debtorName: "A & B", creditor: { name: "C", iban: "DE62350500000200115566" }, amount: 1, remittanceInformation: "R" }, { iban: "DE77350500001300737242", bic: "DUISDE33XXX" });
  assert.match(x, /pain\.001\.001\.09/);
  assert.match(x, /<BICFI>DUISDE33XXX<\/BICFI>/);
  assert.match(x, /<ReqdExctnDt><Dt>\d{4}-\d{2}-\d{2}<\/Dt><\/ReqdExctnDt>/);
  assert.match(x, /A &amp; B/);
  assert.match(x, /<InstdAmt Ccy="EUR">1\.00<\/InstdAmt>/);
});

import { allCodes } from "../dist/adapters/payment.js";
test("Rückmeldecodes aus allen HIRMS-Segmenten", () => {
  const segs = [[["HIRMG", "2", "2"], ["3060", "", "Teilweise Warnungen"]], [["HIRMS", "3", "2", "3"], ["3090", "", "Ergebnis"]], [["HIRMS", "4", "2", "5"], ["0030", "", "TAN"], ["3955", "", "andere Kanal"]]];
  assert.deepEqual(allCodes(segs), ["3060", "3090", "0030", "3955"]);
});
