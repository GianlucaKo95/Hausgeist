import Anthropic from "@anthropic-ai/sdk";
import { audit } from "./db.js";
import { addSpent } from "./cost-budget.js";
import { logger } from "./log.js";

const log = logger("kosten");

/**
 * Direkte API-Aufrufe (Mail-Sortierung, Themen-Zuordnung, Belegerkennung, Push-Sammler …) liefen bisher an
 * der Kostenzählung vorbei. Hier werden sie mitgezählt und alle 30 Minuten gesammelt protokolliert.
 * Preise je Million Tokens (Stand Dez. 2026): Sonnet aus den SDK-Abrechnungen abgeleitet, Haiku geschätzt (¼ von Sonnet).
 */
const PRICE: Record<string, { in: number; out: number; read: number; write: number }> = {
  sonnet: { in: 2, out: 10, read: 0.1, write: 2.5 },
  haiku: { in: 0.5, out: 2.5, read: 0.025, write: 0.625 },
  opus: { in: 10, out: 50, read: 1, write: 12.5 },
};
const priceFor = (model: string) => PRICE[Object.keys(PRICE).find((k) => model.includes(k)) ?? "sonnet"];

type Usage = { input_tokens?: number; output_tokens?: number; cache_read_input_tokens?: number | null; cache_creation_input_tokens?: number | null };
let pending: { calls: number; usd: number; models: Record<string, { calls: number; usd: number }> } = { calls: 0, usd: 0, models: {} };

function record(model: string, u: Usage | undefined) {
  if (!u) return;
  const p = priceFor(model);
  const usd = ((u.input_tokens ?? 0) * p.in + (u.output_tokens ?? 0) * p.out + (u.cache_read_input_tokens ?? 0) * p.read + (u.cache_creation_input_tokens ?? 0) * p.write) / 1e6;
  pending.calls++; pending.usd += usd;
  const m = (pending.models[model] ??= { calls: 0, usd: 0 });
  m.calls++; m.usd += usd;
  addSpent(usd);
}

async function flush() {
  if (!pending.calls) return;
  const p = pending;
  pending = { calls: 0, usd: 0, models: {} };
  await audit({ agent: "routine", action: "api-direkt", level: 0, result: `${p.calls} Aufrufe`, detail: { cost_usd: Number(p.usd.toFixed(5)), models: p.models } })
    .catch((e) => log.warn(`Kosten nicht protokolliert: ${e instanceof Error ? e.message : e}`));
}

export function trackDirectApiCosts(): void {
  const proto = (Anthropic as unknown as { Messages: { prototype: { create(...a: unknown[]): unknown } } }).Messages.prototype;
  const orig = proto.create;
  proto.create = function (this: unknown, ...args: unknown[]) {
    const res = orig.apply(this, args) as Promise<{ usage?: Usage; model?: string }>;
    const body = args[0] as { model?: string; stream?: boolean } | undefined;
    if (!body?.stream && res && typeof res.then === "function") {
      res.then((r) => record(r?.model ?? body?.model ?? "", r?.usage), () => undefined);
    }
    return res;
  };
  setInterval(() => void flush(), 30 * 60_000);
}
