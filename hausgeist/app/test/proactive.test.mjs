import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ProactiveHub, inQuietHours, splitKind } from "../dist/core/proactive.js";
import { carStatus, eventFor } from "../dist/core/proactive-routines.js";

const settings = { enabled: true, max_per_day: 3, quiet_start: "21:30", quiet_end: "07:00", times: [] };
const noon = new Date("2026-12-01T11:00:00Z"); // 12:00 Berlin

test("Nachtruhe über Mitternacht", () => {
  assert.equal(inQuietHours("22:00", "21:30", "07:00"), true);
  assert.equal(inQuietHours("06:59", "21:30", "07:00"), true);
  assert.equal(inQuietHours("07:00", "21:30", "07:00"), false);
  assert.equal(inQuietHours("12:00", "21:30", "07:00"), false);
});

test("Budget, Dubletten und Lernen aus Rückmeldungen", () => {
  const hub = new ProactiveHub(mkdtempSync(join(tmpdir(), "hg-")), () => settings);
  assert.equal(hub.budgetLeft("u", noon), 3);
  assert.equal(hub.budgetLeft("u", new Date("2026-12-01T22:00:00Z")), 0); // 23:00 Berlin
  const a = hub.record({ user_id: "u", kind: "regen", key: "k1", text: "Schirm" });
  assert.equal(hub.seen("u", "k1"), true);
  assert.equal(hub.allowed("u", "regen", "k1"), false);
  hub.feedback("u", a.id, false);
  hub.feedback("u", hub.record({ user_id: "u", kind: "regen", key: "k2", text: "Schirm" }).id, false);
  assert.equal(hub.suppressed("u", "regen"), true);
  assert.equal(hub.suppressed("u", "frost"), false);
  hub.block("u", "frost", true);
  assert.equal(hub.suppressed("u", "frost"), true);
  assert.match(hub.learning("u"), /Nicht nötig/);
});

test("Art aus der letzten Zeile", () => {
  assert.deepEqual(splitKind("Morgen Elternabend – soll ich …?\n[art: termin]"), { text: "Morgen Elternabend – soll ich …?", kind: "termin" });
  assert.equal(splitKind("Nur Text").kind, "mitdenken");
});

test("Auto aus Home Assistant und Termin-Zuordnung", () => {
  const states = [
    { entity_id: "sensor.mg5_soc", state: "42", attributes: { unit_of_measurement: "%" } },
    { entity_id: "sensor.mg5_range", state: "160", attributes: { unit_of_measurement: "km" } },
    { entity_id: "switch.mg5_front_window_defroster_heating", state: "off", attributes: {} },
  ];
  assert.deepEqual(carStatus(states), { soc: 42, rangeKm: 160, defroster: true });
  const u = { id: "a", name: "Luca", role: "admin" };
  const own = (c) => ({ Annika: "Annika", Familie: "shared" })[c] ?? null;
  assert.equal(eventFor(u, { calendar: "Annika" }, own), false);
  assert.equal(eventFor(u, { calendar: "Familie" }, own), true);
  assert.equal(eventFor(u, { calendar: "Luca: Privat", private_to: "a" }, own), true);
});
