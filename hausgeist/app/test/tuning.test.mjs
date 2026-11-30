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
