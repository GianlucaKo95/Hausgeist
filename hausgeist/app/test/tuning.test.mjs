import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Wakeups, AgentTuning } from "../dist/core/agent-tuning.js";
import { parseGeo } from "../dist/adapters/calendar.js";
import { isOnlineLocation } from "../dist/core/location.js";

test("Wecker: fällig, Wiederholung weiterschieben, Uraltes verwerfen", () => {
  const dir = mkdtempSync(join(tmpdir(), "hg-"));
  const w = new Wakeups(dir);
  const now = new Date("2026-12-01T08:00:30Z");
  w.add({ user_id: "u", at: "2026-12-01T08:00:00Z", instruction: "Preis prüfen", agent: "shopping", repeat: "none" });
  w.add({ user_id: "u", at: "2026-12-01T07:59:00Z", instruction: "Morgens Mails", agent: "communication", repeat: "daily" });
  w.add({ user_id: "u", at: "2026-11-20T08:00:00Z", instruction: "alt", agent: "family", repeat: "none" });
  w.add({ user_id: "u", at: "2026-12-02T08:00:00Z", instruction: "später", agent: "family", repeat: "none" });
  const due = w.takeDue(now);
  assert.deepEqual(due.map((x) => x.instruction).sort(), ["Morgens Mails", "Preis prüfen"]);
  const rest = w.list("u");
  assert.equal(rest.length, 2);
  assert.ok(rest.some((x) => x.instruction === "Morgens Mails" && x.at === "2026-12-02T07:59:00.000Z"));
  assert.equal(w.takeDue(now).length, 0);
});

test("Anpassungen: persönlich und Haushalt im Prompt", () => {
  const dir = mkdtempSync(join(tmpdir(), "hg-"));
  const t = new AgentTuning(dir);
  t.add({ agent: "finance", user_id: null, text: "Rechnungen unter 30 € direkt vorbereiten", by: "Luca" });
  t.add({ agent: "finance", user_id: "u1", text: "Immer das Gemeinschaftskonto vorschlagen", by: "Luca" });
  t.add({ agent: "family", user_id: "u2", text: "Fremde Anpassung", by: "Annika" });
  const p = t.promptFor("finance", "u1");
  assert.match(p, /unter 30 €.*\(Haushalt\)/s);
  assert.match(p, /Gemeinschaftskonto/);
  assert.equal(t.promptFor("family", "u1"), "");
});

test("Ort: Apple-Koordinaten und Online-Termine", () => {
  assert.deepEqual(parseGeo("geo:51.432,6.765"), { lat: 51.432, lon: 6.765 });
  assert.deepEqual(parseGeo(undefined, "51.4;6.7"), { lat: 51.4, lon: 6.7 });
  assert.equal(parseGeo("geo:0,0"), null);
  assert.equal(isOnlineLocation("Microsoft Teams-Besprechung"), true);
  assert.equal(isOnlineLocation("Königstraße 1\nDuisburg"), false);
});

import { briefLine, describeCode, homeCoords } from "../dist/core/weather.js";
test("Wetter: Briefingzeile und Zuhause-Koordinaten", () => {
  assert.equal(describeCode(61), "leichter Regen");
  assert.deepEqual(homeCoords([{ entity_id: "zone.home", state: "0", attributes: { latitude: 51.43, longitude: 6.76 } }]), { lat: 51.43, lon: 6.76 });
  const line = briefLine({
    jetzt: { temperatur: 3.6, gefuehlt: 1, wetter: "bedeckt", niederschlag_mm: 0, wind_kmh: 10, boeen_kmh: 20 },
    naechste_stunden: [{ zeit: "14:00", temperatur: 6, regenwahrscheinlichkeit: 20, wetter: "bedeckt" }, { zeit: "15:00", temperatur: 6, regenwahrscheinlichkeit: 80, wetter: "Regen" }],
    tage: [{ datum: "2026-12-01", min: 1, max: 7, regenwahrscheinlichkeit: 80, niederschlag_mm: 3, wetter: "Regen", sonnenaufgang: "08:10", sonnenuntergang: "16:25" }],
    frost_naechste_nacht: true, quelle: "x",
  });
  assert.equal(line, "Wetter: 1–7 °C, Regen, Regen 80 % ab 15:00 Uhr, jetzt 4 °C · Frost in der Nacht");
});

import { EventWakeups, describeTrigger } from "../dist/core/agent-tuning.js";
test("Ereignis-Auslöser: anlegen, ablaufen, beschreiben", () => {
  const dir = mkdtempSync(join(tmpdir(), "hg-"));
  const e = new EventWakeups(dir);
  const a = e.add({ user_id: "u", trigger: { type: "ha_state", entity_id: "sensor.mg_soc", condition: "above", value: "80" }, instruction: "Laden stoppen vorschlagen", agent: "household", every_time: false, expires: new Date(Date.now() + 86_400_000).toISOString() });
  e.add({ user_id: "u", trigger: { type: "mail", from: "vermieter" }, instruction: "x", agent: "communication", every_time: true, expires: new Date(Date.now() - 1000).toISOString() });
  assert.equal(e.list("u").length, 1);
  assert.equal(describeTrigger(a.trigger), "sensor.mg_soc über 80");
  assert.equal(describeTrigger({ type: "zone", zone: "home", event: "leave" }), "verlassen von home");
  e.update(a.id, { last: "70" });
  assert.equal(e.list("u")[0].last, "70");
  assert.equal(e.remove(a.id, "u"), true);
});
