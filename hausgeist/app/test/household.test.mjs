import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Orders, defaultReturnDays } from "../dist/core/orders.js";
import { Trips } from "../dist/core/trips.js";
import { TaxFolder } from "../dist/core/tax-folder.js";
import { Spending } from "../dist/core/spending.js";

const dir = () => mkdtempSync(join(tmpdir(), "hh-"));

test("Bestellung → Rücksendung → Erstattung", () => {
  const o = new Orders(dir());
  const { order } = o.addOrder("u1", { shop: "Amazon", items: "Kopfhörer", amount_cents: 5999, order_date: "2026-12-01" });
  assert.equal(defaultReturnDays("Amazon.de"), 30);
  assert.equal(order.return_by, "2027-01-03");
  assert.equal(o.addOrder("u1", { shop: "amazon", items: "Kopfhörer", amount_cents: 5999, order_date: "2026-12-01" }).isNew, false);
  o.markReturned("u1", { shop: "Amazon", amount_cents: 5999, date: "2026-12-05" });
  assert.deepEqual(o.awaitingRefund(10, "2026-12-15").map((x) => x.id), [order.id]);
  assert.equal(o.markRefunded("u1", { shop: "Amazon EU", amount_cents: 5999 })?.status, "erstattet");
  assert.equal(o.all("u2").length, 0);
});

test("Buchungen bündeln sich zu einer Reise", () => {
  const t = new Trips(dir());
  t.addBooking("u1", { kind: "flug", title: "LH 1840 DUS → PMI", start: "2027-06-01T07:10" });
  t.addBooking("u1", { kind: "hotel", title: "Hotel Can Bordoy", start: "2027-06-01", end: "2027-06-08", place: "Palma" });
  t.addBooking("u1", { kind: "flug", title: "LH 1841 PMI → DUS", start: "2027-06-08T18:00" });
  t.addBooking("u1", { kind: "hotel", title: "Hotel Berlin", start: "2027-09-10", end: "2027-09-12" });
  const all = t.all("u1");
  assert.equal(all.length, 2);
  assert.equal(all[0].bookings.length, 3);
  assert.equal(all[0].end, "2027-06-08");
  assert.equal(t.startingIn(7, "2027-05-25").length, 1);
});

test("Steuermappe: Handwerker zählt nur der Arbeitsanteil", () => {
  const tf = new TaxFolder(dir());
  tf.add({ user_id: "u1", year: 2026, category: "handwerker", issuer: "Elektro Müller", date: "2026-03-01", amount_cents: 50000, labor_cents: 30000 });
  tf.add({ user_id: "u1", year: 2026, category: "handwerker", issuer: "Sanitär Schmidt", date: "2026-05-01", amount_cents: 20000 });
  tf.add({ user_id: "u1", year: 2026, category: "spende", issuer: "UNICEF", date: "2026-12-01", amount_cents: 5000 });
  const s = tf.summary("u1", 2026);
  const hw = s.find((x) => x.category === "handwerker");
  assert.equal(hw.relevant_cents, 30000);
  assert.equal(hw.total_cents, 70000);
  assert.ok(hw.hints.length);
  assert.equal(tf.summary("u2", 2026).length, 0);
});

test("Ausgaben: Kategorien, eigene Umbuchungen zählen nicht, Ausreißer", () => {
  const sp = new Spending(dir());
  const tx = (id, date, cents, name, iban = "") => ({ id, date, amount_cents: cents, name, iban, purpose: "", debit_order: false });
  const months = ["2026-08", "2026-09", "2026-10"];
  const txs = months.flatMap((m, i) => [tx(`r${i}`, `${m}-05`, -12000, "REWE Markt"), tx(`a${i}`, `${m}-10`, -3000, "Amazon EU")]);
  txs.push(tx("r3", "2026-11-05", -12500, "REWE Markt"), tx("a3", "2026-11-10", -25000, "Amazon EU"), tx("own", "2026-11-12", -100000, "Ich", "DE02"));
  const snaps = [{ account_id: "a", iban: "DE01", label: "Giro", holder_id: null, fetched_at: "x", status: "ok", balance: null, transactions: txs },
    { account_id: "b", iban: "DE02", label: "Tagesgeld", holder_id: null, fetched_at: "x", status: "ok", balance: null, transactions: [] }];
  const nov = sp.month(snaps, "2026-11");
  assert.equal(nov.find((r) => r.category === "Lebensmittel").cents, 12500);
  assert.ok(!nov.some((r) => r.cents === 100000));
  assert.deepEqual(sp.outliers(snaps, "2026-11").map((o) => o.category), ["Online-Shopping"]);
  sp.setCategory("amazon", "Haushalt und Einrichtung");
  assert.equal(sp.categoryOf(tx("x", "2026-11-01", -100, "Amazon EU")), "Haushalt und Einrichtung");
});

test("Bring!: beide Antwortformen werden gelesen", async () => {
  const { parseItems } = await import("../dist/adapters/bring.js");
  const neu = parseItems({ items: { purchase: [{ uuid: "a", itemId: "Bananen" }], recently: [] } });
  const alt = parseItems({ uuid: "x", purchase: [{ name: "Zucchini", specification: "2x" }], recently: [{ name: "Milch" }] });
  assert.equal(neu.open[0].name, "Bananen");
  assert.equal(alt.open[0].name, "Zucchini");
  assert.equal(alt.open[0].spec, "2x");
  assert.equal(alt.done[0].name, "Milch");
});

test("Fonds: Teilverkauf bei Ziel teilt in OCO + Rest-Stop", async () => {
  const { FundManager } = await import("../dist/core/fund-manager.js");
  const sent = [];
  const fake = {
    positions: async () => [{ symbol: "ICE", qty: "28", current_price: "190", unrealized_pl: "0" }],
    orders: async () => [{ id: "o1", symbol: "ICE", side: "sell" }],
    cancelOrder: async (id) => sent.push(["cancel", id]),
    submitExit: async (o) => { sent.push(["exit", o.qty, o.target ?? null]); return { status: "new" }; },
  };
  const fm = new FundManager({ dataDir: mkdtempSync(join(tmpdir(), "fund-")) }, fake);
  const r = await fm.setStop("ICE", 175, 206, 0.5);
  assert.equal(r.bei_ziel, 14);
  assert.deepEqual(sent, [["cancel", "o1"], ["exit", 14, 206], ["exit", 14, null]]);
});

test("Fonds: Watchlist ergänzen/entfernen und bei Alpaca spiegeln", async () => {
  const { FundManager } = await import("../dist/core/fund-manager.js");
  const synced = [];
  const fake = { syncWatchlist: async (n, s) => { synced.push([n, s]); } };
  const fm = new FundManager({ dataDir: mkdtempSync(join(tmpdir(), "fund-")) }, fake);
  await fm.setWatchlist("add", [{ symbol: "nvda", why: "KI" }, { symbol: "XOM", why: "Energie" }]);
  const r = await fm.setWatchlist("remove", [{ symbol: "NVDA", why: "" }]);
  assert.deepEqual(r.beobachtung.map((w) => w.symbol), ["XOM"]);
  assert.equal(r.alpaca, "gespiegelt");
  assert.deepEqual(synced.at(-1), ["Hausgeist", ["XOM"]]);
});

test("Agentennamen: umbenennen, ersetzen in Texten, Kollision verhindern", async () => {
  const n = await import("../dist/core/agent-names.js");
  const dir = mkdtempSync(join(tmpdir(), "names-"));
  n.initAgentNames(dir);
  n.setAgentName("finance", "Paul");
  assert.equal(n.applyNames("Louis prüft das, Louise nicht."), "Paul prüft das, Louise nicht.");
  assert.equal(n.sender("finance", "Zahlung"), "Paul · Zahlung");
  assert.equal(n.addressedAgent("Paul, wie steht das Konto?"), "finance");
  assert.equal(n.addressedAgent("Louis, wie steht das Konto?"), "finance");
  assert.throws(() => n.setAgentName("shopping", "Donna"));
  n.setAgentName("finance", "");
  assert.equal(n.applyNames("Louis"), "Louis");
});

test("Bestellfreigabe: Warenkorb-Link und Verfolgung bis zur Bestätigung", async () => {
  const { orderUrl } = await import("../dist/core/actions.js");
  const { Orders } = await import("../dist/core/orders.js");
  const amz = orderUrl({ shop: "Amazon", total_cents: 3000, items: [
    { name: "A", quantity: 2, price_cents: 1000, url: "https://www.amazon.de/dp/B0ABCDEF12" },
    { name: "B", quantity: 1, price_cents: 1000, url: "https://www.amazon.de/gp/product/B0XYZXYZ99/ref=x" }] });
  assert.match(amz, /cart\/add\.html\?ASIN\.1=B0ABCDEF12&Quantity\.1=2&ASIN\.2=B0XYZXYZ99&Quantity\.2=1/);
  assert.equal(orderUrl({ shop: "Otto", total_cents: 1, items: [{ name: "C", quantity: 1, price_cents: 1, url: "https://www.otto.de/p/123" }] }), "https://www.otto.de/p/123");
  const o = new Orders(mkdtempSync(join(tmpdir(), "ord-")));
  const f = o.approve("u1", { shop: "Amazon", items: "2× A", amount_cents: 3000 });
  assert.equal(f.status, "freigegeben");
  const r = o.addOrder("u1", { shop: "Amazon.de", items: "A", amount_cents: 2990 });
  assert.equal(r.isNew, false);
  assert.equal(r.order.id, f.id);
  assert.equal(r.order.status, "bestellt");
  assert.ok(r.order.return_by);
});

test("Selbsttest: zweimal kaputt → Meldung in HA, danach Entwarnung", async () => {
  const { SelfTest } = await import("../dist/core/self-test.js");
  const calls = [];
  let haOk = false;
  const ha = {
    states: async () => { if (!haOk) throw new Error("weg"); return [{ entity_id: "x" }]; },
    notify: async () => undefined,
    callService: async (d, s, data) => calls.push([d, s, data.notification_id]),
  };
  const st = new SelfTest(mkdtempSync(join(tmpdir(), "st-")), ha, { schedulerTick: () => Date.now() });
  await st.run();
  assert.equal(st.results().find((r) => r.key === "ha").ok, false);
  assert.ok(!calls.some((c) => c[2] === "hausgeist_ha"), "nach dem ersten Fehler noch keine Meldung");
  await st.run();
  assert.ok(calls.some((c) => c[1] === "create" && c[2] === "hausgeist_ha"), "nach dem zweiten Fehler gemeldet");
  haOk = true;
  await st.run();
  assert.ok(calls.some((c) => c[1] === "dismiss" && c[2] === "hausgeist_ha"), "Entwarnung");
  assert.equal(st.results().find((r) => r.key === "planer").ok, true);
});

test("Einstellungen: ungültiger Eintrag verwirft nicht alles, Speichern erhält Rohdaten und sichert", async () => {
  const { readAppSettings } = await import("../dist/core/config.js");
  const { SettingsStore } = await import("../dist/core/settings.js");
  const { writeFileSync, readFileSync, existsSync } = await import("node:fs");
  const dir = mkdtempSync(join(tmpdir(), "set-"));
  writeFileSync(join(dir, "settings.json"), JSON.stringify({ fints_product_id: "ABC123", departure_buffer_min: 999, mail_triage: true }));
  const s = readAppSettings(dir);
  assert.equal(s.fints_product_id, "ABC123");
  assert.equal(s.mail_triage, true);
  assert.equal(s.departure_buffer_min, undefined);
  const cfg = { dataDir: dir };
  await new SettingsStore(cfg).update({ weekly_offers: true });
  const after = JSON.parse(readFileSync(join(dir, "settings.json"), "utf8"));
  assert.equal(after.fints_product_id, "ABC123");
  assert.equal(after.departure_buffer_min, 999, "ungültiger Eintrag bleibt in der Datei");
  assert.equal(after.weekly_offers, true);
  assert.ok(existsSync(join(dir, "settings.json.bak")));
});

test("Buchungsdatum am Jahreswechsel", async () => {
  const { bookingDate } = await import("../dist/adapters/payment.js");
  assert.equal(bookingDate("2027-12-31", "2027-01-01"), "2026-12-31");
  assert.equal(bookingDate("2026-01-02", "2026-12-31"), "2027-01-02");
  assert.equal(bookingDate("2026-05-03", "2026-05-04"), "2026-05-03");
  assert.equal(bookingDate("", "2026-05-04"), "2026-05-04");
});

test("Ausgaben: selbst einordnen, lernen, Zahlungsdienstleister nach Händler, Nicht mitzählen", async () => {
  const { Spending, merchantKey } = await import("../dist/core/spending.js");
  const dir = mkdtempSync(join(tmpdir(), "sp-"));
  const sp = new Spending(dir);
  const tx = (id, name, purpose, cents, date = "2026-12-10") => ({ id, date, amount_cents: cents, name, iban: "", purpose, debit_order: false });
  const a = tx("a", "Adyen N.V.", "ROSSMANN 1234 DUISBURG Kartenzahlung", -1999);
  const b = tx("b", "Adyen N.V.", "Zalando SE Bestellung 998", -5999);
  assert.equal(merchantKey(a), "via:rossmann duisburg");
  sp.setTx(a, "Drogerie", "similar");
  assert.equal(sp.explain(tx("c", "Adyen N.V.", "ROSSMANN 777 DUISBURG", -500)).category, "Drogerie");
  assert.notEqual(sp.explain(b).category, "Drogerie", "anderer Händler über Adyen nicht mitgezogen");
  sp.setTx(b, "Kleidung Nelio", "one");
  assert.equal(sp.explain(b).source, "du");
  assert.ok(sp.categories().includes("Kleidung Nelio"));
  const w = tx("w", "Annika Kohni", "Haushaltsgeld", -50000);
  sp.setTx(w, "Nicht mitzählen", "similar");
  const rows = sp.month([{ account_id: "x", iban: "DE1", label: "", holder_id: null, transactions: [a, b, w, tx("d", "Annika Kohni", "Urlaub", -20000)] }], "2026-12");
  assert.ok(!rows.some((r) => r.category === "Nicht mitzählen"));
  assert.equal(rows.reduce((s, r) => s + r.cents, 0), 1999 + 5999);
  const again = new Spending(dir);
  assert.equal(again.explain(tx("e", "Annika Kohni", "Tanken", -3000)).category, "Nicht mitzählen");
});
