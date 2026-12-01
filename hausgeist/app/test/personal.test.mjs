import { test } from "node:test";
import assert from "node:assert/strict";
import { canApprove, approversFor, canSeeAccount } from "../dist/core/checks.js";
import { visibleTo } from "../dist/adapters/calendar.js";

const admin = { id: "a", name: "Luca", role: "admin", approval_limit_cents: 1_000_000, notify_service: "x" };
const adult = { id: "b", name: "Annika", role: "adult", approval_limit_cents: 50_000, notify_service: "y" };
const child = { id: "c", name: "Kind", role: "child", approval_limit_cents: 0 };

test("Persönliche Konten: nur die Inhaberin gibt frei", () => {
  const req = { amount_cents: 2_000_000, payee_status: "new", account_holder_id: "b" };
  assert.equal(canApprove(adult, req).allowed, true);
  assert.equal(canApprove(admin, req).allowed, false);
  assert.deepEqual(approversFor([admin, adult, child], req).map((u) => u.id), ["b"]);
  assert.equal(canApprove(adult, { amount_cents: 2_000_000, payee_status: "new" }).allowed, false);
});

test("Sichtbarkeit persönlicher Konten und Termine", () => {
  assert.equal(canSeeAccount(admin, "b"), false);
  assert.equal(canSeeAccount(adult, "b"), true);
  assert.equal(canSeeAccount(adult, null), true);
  assert.equal(canSeeAccount(child, null), false);
  assert.equal(visibleTo("a")({ private_to: "b" }), false);
  assert.equal(visibleTo("b")({ private_to: "b" }), true);
  assert.equal(visibleTo("a")({}), true);
});
