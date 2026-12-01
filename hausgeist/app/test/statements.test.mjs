import { test } from "node:test";
import assert from "node:assert/strict";
import { FinTSProvider } from "../dist/adapters/payment.js";

const MT940 = (day, amt) => `:20:STARTUMS\r\n:25:35050000/123\r\n:28C:0\r\n:60F:C261101EUR100,00\r\n:61:2611${day}${day}D${amt}NDDTNONREF\r\n:86:105?00SEPA-BASISLASTSCHRIFT?20Abo?32Netflix\r\n:62F:C261130EUR90,00\r\n-`;

test("Umsätze: Aufsetzpunkt wird weitergereicht, keine Endlosschleife", async () => {
  const p = new FinTSProvider({ fints_product_id: "A".repeat(25), bank_logins: { s: { login: "x", pin: "y", url: "https://bank.example/fints" } }, dataDir: "/tmp" });
  const { client } = p["client"]("s", "35050000");
  const sent = [];
  const pages = [MT940("03", "12,99"), MT940("10", "5,00")];
  client.createDialog = () => ({
    sync: async () => {}, init: async () => {}, end: async () => {}, hikazsVersion: 6, hktanVersion: 6,
    send: async (req) => {
      const td = req.segments?.[0]?.touchdown;
      sent.push(td);
      const i = sent.length - 1;
      return {
        findSegments: () => [{ bookedTransactions: pages[i] ?? "" }],
        getTouchdowns: () => new Map(i === 0 ? [["HKKAZ", "page2"]] : []),
      };
    },
  });
  client.createRequest = (_d, segments) => ({ segments });
  const st = await client.statements({ iban: "DE1", accountNumber: "123", blz: "35050000" }, new Date("2026-11-01"), new Date("2026-11-30"));
  assert.deepEqual(sent, [undefined, "page2"]);
  assert.equal(st.flatMap((s) => s.transactions).length, 2);
});
