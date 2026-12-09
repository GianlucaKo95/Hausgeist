import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TvHub } from "../dist/core/tv-hub.js";

test("Sleep-Timer: Gerät zum Ausschalten pro Fernseher, bleibt gespeichert", () => {
  const dir = mkdtempSync(join(tmpdir(), "tv-"));
  const hub = new TvHub(dir);
  const { code } = hub.startPairing("Beamer-Stick", "AFTKA");
  const dev = hub.confirm(code);
  assert.equal(hub.setOffEntity(dev.id, "media_player.beamer").offEntity, "media_player.beamer");
  assert.equal(new TvHub(dir).list()[0].offEntity, "media_player.beamer");
  assert.throws(() => hub.setOffEntity(dev.id, "Beamer im Wohnzimmer"), /keine Home-Assistant-Entität/);
  assert.equal(hub.setOffEntity(dev.id, null).offEntity, undefined);
});
