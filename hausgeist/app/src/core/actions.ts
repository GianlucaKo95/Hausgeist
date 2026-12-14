import { sender, agentForAction } from "./agent-names.js";
import type { WindowsPc } from "../adapters/pc.js";
import { desktopWrapper } from "../adapters/pc.js";
import type { FritzBox } from "../adapters/fritzbox.js";
import { db, audit, listUsers } from "./db.js";
import { canApproveAction, formatEuro, type ActionKind, type AppUser , autopilotAllows, type ActionOrigin } from "./checks.js";
import type { Config } from "./config.js";
import type { HomeAssistant } from "../adapters/homeassistant.js";
import type { AppleAccounts } from "../adapters/calendar.js";
import { sendMail } from "../adapters/mail.js";
import { logger } from "./log.js";
import type { Orders } from "./orders.js";
import { asinOf, amazonCartLink } from "../tools/shopping.js";

const log = logger("actions");

export const ACTION_OK = "HG_ACT_OK:";
export const ACTION_NO = "HG_ACT_NO:";

export interface SendMailPayload {
  mailbox: string;
  to: string;
  cc?: string | null;
  subject: string;
  body: string;
  inReplyTo?: string | null;
}
export interface OrderPayload {
  shop: string;
  items: { name: string; quantity: number; price_cents: number; url?: string | null }[];
  total_cents: number;
  note?: string | null;
  /** Vom Shop-Browser vorbereitete Bestellung */
  checkout_id?: string;
  checkout_url?: string;
}
export interface HaServicePayload {
  domain: string;
  service: string;
  entity_id: string;
  data?: Record<string, unknown>;
}
export interface CalendarPayload {
  calendar: string;
  title: string;
  start: string;
  end: string;
  location?: string | null;
  notes?: string | null;
}

export interface BookingPayload {
  title: string;
  checkin: string;
  checkout: string;
  guests: string;
  total_cents: number | null;
  options: { provider: string; price_euro?: number; url: string }[];
  /** Vom Browser vorbereiteter verbindlicher Schritt */
  checkout_id?: string;
  details?: string;
  button?: string;
  notes?: string | null;
}

type Payloads = {
  booking: BookingPayload;
  send_mail: SendMailPayload;
  order: OrderPayload;
  ha_service: HaServicePayload;
  calendar_event: CalendarPayload;
  pc_command: PcCommandPayload;
  fritz_reboot: Record<string, never>;
};

/**
 * Stufe-2-Aktionen: Agenten dürfen sie nur beantragen. Ausgeführt wird erst
 * nach Freigabe, mit genau dem eingefrorenen Payload, durch festen Code.
 */
export interface PcCommandPayload { command: string; purpose: string; timeout_min?: number; computer?: string; on_desktop?: boolean }

export class ActionService {
  constructor(
    private readonly config: Config,
    private readonly ha: HomeAssistant,
    private readonly calendar: AppleAccounts,
    private readonly pc?: WindowsPc,
    private readonly fritz?: FritzBox,
  ) {}

  /** Bestellungen (Katrina) – freigegebene Warenkörbe werden dort zur Verfolgung eingetragen. */
  orders?: Orders;
  /** Shop-Browser: bei vorbereiteten Bestellungen drückt die Freigabe den Kauf-Knopf selbst */
  shopBrowser?: import("../adapters/shop-browser.js").ShopBrowser;

  private async mailboxOwner(name: string): Promise<string | null> {
    const { data } = await db().from("mailboxes").select("owner_id").eq("name", name).maybeSingle();
    return data?.owner_id ?? null;
  }

  async request<K extends ActionKind>(
    kind: K,
    payload: Payloads[K],
    meta: { agent: string; summary: string; requestedBy: AppUser | null; origin?: ActionOrigin },
  ): Promise<{ id: string; approvers: string[]; executed?: string }> {
    const amount = kind === "order" ? (payload as OrderPayload).total_cents
      : kind === "booking" ? (payload as BookingPayload).total_cents : null;
    const owner = kind === "send_mail" ? await this.mailboxOwner((payload as SendMailPayload).mailbox) : null;
    const ha = kind === "ha_service" ? (payload as HaServicePayload) : null;
    // Autopilot: selbst beauftragt (Chat/Wecker) und erlaubt → sofort ausführen, danach Mitteilung „Erledigt“
    // Käufe über den Shop-Browser nie per Autopilot – immer mit Freigabe
    const auto = (kind === "order" || kind === "booking") && (payload as { checkout_id?: string }).checkout_id ? { allowed: false } : autopilotAllows(this.config.autopilot, meta.requestedBy, { kind, amount_cents: amount, mailbox_owner_id: owner, domain: ha?.domain, entity_id: ha?.entity_id }, meta.origin);
    const { data, error } = await db()
      .from("actions")
      .insert({
        kind, agent: meta.agent, summary: meta.summary, payload, amount_cents: amount, requested_by: meta.requestedBy?.id ?? null,
        ...(auto.allowed ? { status: "approved", decided_by: meta.requestedBy!.id, decided_at: new Date().toISOString() } : {}),
      })
      .select("id")
      .single();
    if (error) throw error;
    if (auto.allowed) {
      await audit({ agent: meta.agent, action: `autopilot_${kind}`, level: 2, result: "approved", user_id: meta.requestedBy?.id, ref_table: "actions", ref_id: data.id });
      const executed = await this.execute(data.id, meta.requestedBy!, "Erledigt");
      return { id: data.id, approvers: [], executed };
    }

    const users = await listUsers();
    const approvers = users.filter(
      (u) => u.notify_service && canApproveAction(u, { kind, amount_cents: amount, mailbox_owner_id: owner }).allowed,
    );
    const title = { send_mail: "Mail senden?", order: "Bestellen?", ha_service: "Gerät schalten?", calendar_event: "Termin eintragen?", booking: "Buchen?", pc_command: "Befehl am PC ausführen?", fritz_reboot: "FRITZ!Box neu starten?" }[kind];
    const requester = meta.requestedBy ? `\nAngefragt von ${meta.requestedBy.name}` : "";
    for (const u of approvers) {
      await this.ha.notify(u.notify_service!, sender(agentForAction[kind] ?? "koordinator", title), `${meta.summary}${requester}`, [
        { action: `${ACTION_OK}${data.id}`, title: "Freigeben" },
        { action: `${ACTION_NO}${data.id}`, title: "Ablehnen", destructive: true },
      ], `hg-act-${data.id}`);
    }
    await audit({ agent: meta.agent, action: `request_${kind}`, level: 2, result: "pending", user_id: meta.requestedBy?.id, ref_table: "actions", ref_id: data.id });
    return { id: data.id, approvers: approvers.map((u) => u.name) };
  }

  async handleDecision(action: string, haUserId: string | null): Promise<boolean> {
    const ok = action.startsWith(ACTION_OK);
    if (!ok && !action.startsWith(ACTION_NO)) return false;
    const id = action.slice((ok ? ACTION_OK : ACTION_NO).length);

    const users = await listUsers();
    const user = users.find((u) => u.ha_user_id && u.ha_user_id === haUserId);
    if (!user) {
      await audit({ agent: "actions", action: "decision", level: 2, result: "unknown_user", detail: { haUserId, id } });
      return true;
    }
    const r = await this.decide(user, id, ok);
    if (!r.ok && user.notify_service) await this.ha.notify(user.notify_service, sender("koordinator", "Freigabe nicht möglich"), r.message);
    return true;
  }

  /** Darf diese Person über die Aktion entscheiden? (für die Freigabeliste der App) */
  async canDecide(user: AppUser, act: { kind: ActionKind; amount_cents: number | null; payload: Record<string, unknown> }): Promise<boolean> {
    const owner = act.kind === "send_mail" ? await this.mailboxOwner(String(act.payload.mailbox)) : null;
    return canApproveAction(user, { kind: act.kind, amount_cents: act.amount_cents, mailbox_owner_id: owner }).allowed;
  }

  /** Entscheidung über eine Aktion – aus der HA-Benachrichtigung oder der App. */
  async decide(user: AppUser, id: string, ok: boolean): Promise<{ ok: boolean; message: string; url?: string }> {
    const { data: act } = await db().from("actions").select("*").eq("id", id).maybeSingle();
    if (!act || act.status !== "pending") return { ok: false, message: "Diese Anfrage ist bereits entschieden." };
    if (!(await this.canDecide(user, act))) {
      // Auch Ablehnen nur durch Berechtigte, sonst könnte jeder Anfragen anderer verwerfen.
      return { ok: false, message: "Du darfst über diese Anfrage nicht entscheiden." };
    }
    const { data: updated } = await db()
      .from("actions")
      .update({ status: ok ? "approved" : "rejected", decided_by: user.id, decided_at: new Date().toISOString() })
      .eq("id", id)
      .eq("status", "pending")
      .select("*");
    if (!updated?.length) return { ok: false, message: "Diese Anfrage ist bereits entschieden." };
    await audit({ agent: "actions", action: "decision", level: 2, result: ok ? "approved" : "rejected", user_id: user.id, ref_table: "actions", ref_id: id });
    if (!ok) return { ok: true, message: "Abgelehnt" };
    const result = await this.execute(id, user);
    const url = needsOrderLink(act.kind, act.payload as OrderPayload, result) ? orderUrl(act.payload as OrderPayload) : undefined;
    return { ok: true, message: result, ...(url ? { url } : {}) };
  }

  private async execute(id: string, decider: AppUser, title = "Hausgeist"): Promise<string> {
    const { data: act } = await db().from("actions").select("*").eq("id", id).single();
    if (!act || act.status !== "approved") return "Nicht freigegeben";
    let result: string;
    try {
      result = await this.run(act.kind as ActionKind, act.payload, act.requested_by ?? decider.id);
      await db().from("actions").update({ status: "done", result }).eq("id", id);
      await audit({ agent: "executor", action: act.kind, level: 2, result: "done", user_id: decider.id, ref_table: "actions", ref_id: id });
    } catch (e) {
      result = `Fehler: ${e instanceof Error ? e.message : String(e)}`;
      await db().from("actions").update({ status: "failed", result }).eq("id", id);
      await audit({ agent: "executor", action: act.kind, level: 2, result: "failed", user_id: decider.id, ref_table: "actions", ref_id: id, detail: { error: result } });
      log.error(`Aktion ${id} fehlgeschlagen`, e);
    }
    // Bestellung: Tippen auf die Mitteilung öffnet den vorbereiteten Warenkorb bzw. die Produktseite
    const url = needsOrderLink(act.kind, act.payload as OrderPayload, result) ? orderUrl(act.payload as OrderPayload) : undefined;
    if (decider.notify_service) await this.ha.notify(decider.notify_service, sender((act.payload?.checkout_id && act.agent) || agentForAction[act.kind] || "koordinator", title === "Hausgeist" ? undefined : title), result, [], url ? `url:${url}` : undefined);
    return result;
  }

  private async run(kind: ActionKind, payload: Record<string, unknown>, userId?: string): Promise<string> {
    switch (kind) {
      case "send_mail": {
        const p = payload as unknown as SendMailPayload;
        const mb = this.config.mailboxes.find((m) => m.name === p.mailbox);
        if (!mb) throw new Error(`Postfach ${p.mailbox} nicht konfiguriert`);
        await sendMail(mb, p);
        return `Mail an ${p.to} gesendet: ${p.subject}`;
      }
      case "order": {
        // Es gibt keine allgemeine Shop-Schnittstelle: Der vorbereitete Warenkorb (Amazon) bzw. die
        // Produktseite öffnet sich beim Freigeben; abgeschlossen wird im Shop. Katrina verfolgt die
        // Bestellung ab jetzt (Bestellbestätigung per Mail → bestellt, dann Versand und Rückgabefrist).
        const p = payload as unknown as OrderPayload;
        // Vom Shop-Browser vorbereitet: Hausgeist schließt selbst ab (Sentinel prüft Betrag gegen die Freigabe)
        if (p.checkout_id && this.shopBrowser) {
          const r = await this.shopBrowser.complete(p.checkout_id, p.total_cents);
          if (r.ok) {
            if (userId && this.orders) this.orders.addOrder(userId, { shop: p.shop, items: p.items.map((i) => `${i.quantity}× ${i.name}`).join(", "), amount_cents: p.total_cents });
            await db().from("orders").insert({ shop: p.shop, items: p.items, total_cents: p.total_cents, status: "ordered" }).then(() => undefined, () => undefined);
            return `${r.message} Ich verfolge Versand und Rückgabefrist.`;
          }
          // Nicht gekauft – Übergabe: Bestellseite öffnen, dort selbst abschließen
          if (userId && this.orders) this.orders.approve(userId, { shop: p.shop, items: p.items.map((i) => `${i.quantity}× ${i.name}`).join(", "), amount_cents: p.total_cents });
          if (r.url) p.checkout_url = r.url;
          return `Nicht gekauft – ${r.message} Die Bestellseite öffnet sich, dort bitte selbst abschließen.`;
        }
        await db().from("orders").insert({ shop: p.shop, items: p.items, total_cents: p.total_cents, status: "ordered" }).then(() => undefined, () => undefined);
        if (userId && this.orders) this.orders.approve(userId, { shop: p.shop, items: p.items.map((i) => `${i.quantity}× ${i.name}`).join(", "), amount_cents: p.total_cents });
        const url = orderUrl(p);
        const rest = p.items.filter((i) => i.url && i.url !== url).map((i) => `${i.quantity}× ${i.name}: ${i.url}`);
        return `Bestellung bei ${p.shop} freigegeben (${formatEuro(p.total_cents)}).${url ? " Der Warenkorb öffnet sich – dort nur noch abschließen." : " Bitte im Shop abschließen."}${rest.length ? `\nWeitere Artikel:\n${rest.join("\n")}` : ""}\nSobald die Bestellbestätigung kommt, verfolge ich Versand und Rückgabefrist.`;
      }
      case "ha_service": {
        const p = payload as unknown as HaServicePayload;
        await this.ha.callService(p.domain, p.service, { entity_id: p.entity_id, ...(p.data ?? {}) });
        return `${p.domain}.${p.service} für ${p.entity_id} ausgeführt`;
      }
      case "booking": {
        const p = payload as unknown as BookingPayload;
        // Vom Browser vorbereitet (Buchung, Formular, Kündigung, Termin): Hausgeist drückt den Knopf selbst
        if (p.checkout_id && this.shopBrowser) {
          const r = await this.shopBrowser.complete(p.checkout_id, p.total_cents);
          if (r.ok) return r.message;
          return `Nicht abgeschickt – ${r.message}${r.url ? ` Bitte hier selbst abschließen: ${r.url}` : ""}`;
        }
        // Keine automatische Buchung mit Zahlungsdaten: Die Person bucht über den Link.
        await db().from("family_tasks").insert({ title: `Buchung abschließen: ${p.title} (${p.checkin}–${p.checkout})`, shared: true, due_at: null });
        const links = p.options.map((o) => `${o.provider}: ${o.url}`).join("\n");
        return `Buchung ${p.title} freigegeben. Bitte hier abschließen:\n${links}`;
      }
      case "calendar_event": {
        const p = payload as unknown as CalendarPayload;
        await this.calendar.createEvent(p.calendar, p);
        return `Termin „${p.title}“ in ${p.calendar} eingetragen`;
      }
      case "pc_command": {
        // Genau der freigegebene Befehl – nichts anderes.
        const p = payload as unknown as PcCommandPayload;
        if (!this.pc) throw new Error("PC-Anbindung fehlt");
        const target = this.pc.find(p.computer);
        if (!(await this.pc.online(target))) throw new Error(`${target.name} ist aus oder nicht erreichbar.`);
        const r = await this.pc.run(p.on_desktop ? desktopWrapper(p.command) : p.command, Math.min(p.timeout_min ?? 10, 60) * 60_000, target);
        const out = [r.stdout, r.stderr && `Fehlerausgabe:\n${r.stderr}`].filter(Boolean).join("\n\n") || "(keine Ausgabe)";
        return `${target.name}: ${p.purpose} – Rückgabewert ${r.code ?? "?"}\n${out}`;
      }
      case "fritz_reboot": {
        if (!this.fritz) throw new Error("FRITZ!Box-Anbindung fehlt");
        await this.fritz.reboot();
        return "FRITZ!Box startet neu – Internet und WLAN sind ein paar Minuten weg.";
      }
    }
  }
}

/** Was beim Freigeben einer Bestellung geöffnet wird: Amazon-Warenkorb mit allen Artikeln, sonst die erste Produktseite. */
export function orderUrl(p: OrderPayload): string | undefined {
  if (p.checkout_url) return p.checkout_url;
  const withUrl = p.items.filter((i) => i.url);
  const asins = withUrl.map((i) => ({ asin: asinOf(i.url!), qty: i.quantity }));
  if (asins.length && asins.every((a) => a.asin)) {
    const dom = /amazon\.([a-z.]+)/.exec(withUrl[0].url!)?.[1] ?? "de";
    return amazonCartLink(asins as { asin: string; qty: number }[], `amazon.${dom}`);
  }
  return withUrl[0]?.url ?? undefined;
}

/** Link nach der Freigabe nur, wenn der Nutzer selbst abschließen muss (nicht nach einem Browser-Kauf). */
function needsOrderLink(kind: string, p: OrderPayload, result: string): boolean {
  if (kind !== "order" || result.startsWith("Fehler")) return false;
  return !p.checkout_id || result.startsWith("Nicht gekauft");
}
