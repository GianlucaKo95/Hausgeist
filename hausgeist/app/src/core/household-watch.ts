import type { HomeAssistant } from "../adapters/homeassistant.js";
import type { MasterAgent } from "../agents/master.js";
import type { AppUser } from "./checks.js";
import { formatEuro, noticeDeadline } from "./checks.js";
import type { Config } from "./config.js";
import type { BankSync } from "./banking-sync.js";
import type { PushDigest } from "./push-digest.js";
import type { LifeKnowledge } from "./life-knowledge.js";
import type { Orders } from "./orders.js";
import type { Trips } from "./trips.js";
import type { TaxFolder } from "./tax-folder.js";
import type { Spending } from "./spending.js";
import { counterpartyKey } from "./banking-data.js";
import { contractExtra } from "./contract-extras.js";
import { db, listUsers } from "./db.js";
import { sender } from "./agent-names.js";
import { backgroundSlot } from "./agent-slots.js";
import { isoDay } from "./time.js";
import { logger } from "./log.js";

const log = logger("haushaltsakten");
const de = (d: string) => `${d.slice(8, 10)}.${d.slice(5, 7)}.${d.slice(0, 4)}`;
const addDays = (d: string, n: number) => { const x = new Date(`${d}T12:00:00Z`); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); };
const MONTHS = ["Januar", "Februar", "März", "April", "Mai", "Juni", "Juli", "August", "September", "Oktober", "November", "Dezember"];
const key = (s: string) => s.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]/g, "");
const toMonthly = (cents: number, interval: string) => interval === "jährlich" ? cents / 12 : interval === "vierteljährlich" ? cents / 3 : interval === "wöchentlich" ? cents * 4.33 : cents;

interface Deps {
  life: LifeKnowledge; orders: Orders; trips: Trips; tax: TaxFolder; spending: Spending; banking: BankSync;
  ha: HomeAssistant; master: () => MasterAgent | undefined; digest: () => PushDigest | null; config: Config;
}

/**
 * Haushaltsakten, einmal am Vormittag: Verträge (Fristen, Inventur, Preischeck), Rücksendungen/Erstattungen,
 * Reisen (Check-in, Vorbereitung), Steuermappe (Januar) und Ausgaben (Monatsanfang).
 * Gemeldet wird nur, wo du handeln musst („Für dich zu tun“); Erledigtes geht ins Wrap-up.
 */
export function startHouseholdWatch(d: Deps): void {
  const push = async (u: AppUser, agent: string, title: string, text: string) => {
    if (u.notify_service && text.trim()) await d.ha.notify(u.notify_service, sender(agent, `Für dich zu tun · ${title}`), text.slice(0, 1200));
  };
  /** Agent im Hintergrund; „NICHTS“ als Antwort heißt: kein Anlass, nichts melden. */
  const agent = async (u: AppUser, label: string, prompt: string): Promise<string | null> => {
    const m = d.master();
    if (!m) return null;
    try {
      const text = (await backgroundSlot(label, () => m.chat(u, `${prompt}\n\nWenn es nichts gibt, wofür ${u.name} selbst handeln muss, antworte nur mit NICHTS.`, [], { id: null, save: async () => undefined }, { origin: "routine" }))).trim();
      return !text || /^nichts\b/i.test(text) ? null : text;
    } catch (e) {
      log.warn(`${label}: ${e instanceof Error ? e.message : e}`);
      return null;
    }
  };

  // ── Rücksendungen, Reise-Check-in: stündlich (zeitkritisch) ─────────────────
  const hourly = async () => {
    const users = await listUsers();
    const byId = new Map(users.map((u) => [u.id, u]));
    // Check-in: Online-Check-in öffnet meist 24–48 h vorher
    for (const { trip, booking } of d.trips.flightsWithin(30)) {
      const u = byId.get(trip.user_id);
      if (!u || !d.life.once(`checkin:${booking.id}`)) continue;
      const when = new Date(`${booking.start}:00`).toLocaleString("de-DE", { weekday: "short", day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });
      await push(u, "research", "Check-in", `Online-Check-in für ${booking.title} (${when})${booking.reference ? `, Buchungsnummer ${booking.reference}` : ""}${booking.provider ? ` bei ${booking.provider}` : ""} ist jetzt möglich. Sitzplätze und Bordkarten am besten gleich sichern.`);
    }
  };

  // ── Täglich am Vormittag ────────────────────────────────────────────────────
  const daily = async () => {
    const today = isoDay(new Date());
    if (!d.life.once(`tag:${today}`)) return;
    const users = await listUsers();
    const adults = users.filter((u) => u.role !== "child");
    const admins = users.filter((u) => u.role === "admin");
    const byId = new Map(users.map((u) => [u.id, u]));

    // Rücksendungen: Frist läuft bald ab (nur wenn Rückgabe geplant)
    for (const o of d.orders.returnDeadlineIn(3, today)) {
      const u = byId.get(o.user_id);
      if (u && d.life.once(`rueckgabe:${o.id}`)) {
        await push(u, "shopping", "Rücksendung", `Die Rückgabefrist für ${o.items || "deine Bestellung"} bei ${o.shop} endet am ${de(o.return_by!)}. Ist das Paket schon unterwegs? Wenn nicht, suche ich dir das Retourenlabel heraus.`);
      }
    }
    // Freigegebener Warenkorb ohne Bestellbestätigung nach 2 Tagen: nachfragen
    for (const o of d.orders.approvedWithoutConfirmation(2, today)) {
      const u = byId.get(o.user_id);
      if (u && d.life.once(`freigabe-offen:${o.id}`)) {
        await push(u, "shopping", "Bestellung abschließen?", `Die Bestellung bei ${o.shop} (${o.items}) hast du freigegeben, eine Bestellbestätigung ist aber nicht angekommen. Noch im Shop abschließen – oder hat es sich erledigt? Dann sag kurz Bescheid, ich trage sie aus.`);
      }
    }
    // Erstattungen: Geld da? Sonst nachhaken
    const snaps = d.banking.data.all();
    for (const o of d.orders.awaitingRefund(10, today)) {
      const u = byId.get(o.user_id);
      if (!u) continue;
      const shop = key(o.shop).slice(0, 8);
      const credit = snaps.flatMap((s) => s.transactions).find((t) => t.amount_cents > 0 && t.date >= (o.returned_at ?? o.order_date)
        && (key(counterpartyKey(t)).includes(shop) || key(t.purpose).includes(shop)) && (!o.refund_cents || Math.abs(t.amount_cents - o.refund_cents) <= 100));
      if (credit) {
        d.orders.update(o, { status: "erstattet", refunded_at: credit.date, refund_cents: credit.amount_cents });
        d.digest()?.addDone(u.id, `Erstattung von ${o.shop} (${formatEuro(credit.amount_cents)}) ist auf dem Konto`);
        continue;
      }
      const waited = Math.round((Date.parse(today) - Date.parse(o.returned_at!)) / 86_400_000);
      if (waited < 14 || !d.life.once(`erstattung:${o.id}:${waited >= 28 ? 2 : 1}`)) continue;
      const text = await agent(u, `Erstattung ${o.shop}`,
        `Katrina, ${u.name} hat am ${de(o.returned_at!)} „${o.items || "eine Bestellung"}“ an ${o.shop} zurückgeschickt${o.refund_cents ? ` (${formatEuro(o.refund_cents)})` : ""}, die Erstattung ist nach ${waited} Tagen nicht auf dem Konto. `
        + `Prüfe in den Mails, ob der Händler etwas geschrieben hat (Retoure angekommen? Gutschrift statt Geld?). Entwirf eine kurze, freundliche Nachfrage an den Händler mit Bestelldaten. `
        + `Antworte in höchstens vier Sätzen: Stand, und dass der Entwurf bereitliegt – er muss nur noch „schick ab“ sagen. Nichts selbst absenden.`);
      if (text) await push(u, "shopping", `Erstattung ${o.shop}`, text);
    }

    // Reisen: eine Woche vorher vorbereiten
    for (const t of d.trips.startingIn(7, today)) {
      const u = byId.get(t.user_id);
      if (!u || !d.life.once(`reise:${t.id}`)) continue;
      const list = t.bookings.map((b) => `${b.kind}: ${b.title} (${b.start}${b.end ? ` – ${b.end}` : ""}${b.place ? `, ${b.place}` : ""})`).join("; ");
      const text = await agent(u, `Reise ${t.title}`,
        `Rachel, in einer Woche (${de(t.start)}–${de(t.end)}) beginnt die Reise „${t.title}“. Buchungen: ${list}. Mitreisende: ${t.travellers.join(", ") || "unbekannt"}. `
        + `Prüfe: Fehlt eine Unterkunft für eine Nacht oder ein Transfer? Schau mit people/assets nach, ob Gültigkeiten von Ausweisen/Pässen bekannt sind – wenn nicht, frag einmal danach. Wetter am Ziel (Recherche). `
        + `Erstelle eine kurze Packliste (an Kinder denken, falls Nelio mitreist) und lege sie als Notiz an die Reise (trip_booking note). `
        + `Antworte in höchstens fünf Sätzen nur mit dem, was ${u.name} selbst tun oder entscheiden muss.`);
      if (text) await push(u, "research", `Reise ${t.title}`, text);
    }

    // Verträge: Kündigungsfristen (45 und 14 Tage vorher)
    const { data: contracts } = await db().from("contracts").select("id, title, provider, monthly_cents, end_date, notice_period_days, auto_renew_months, owner_id");
    for (const c of contracts ?? []) {
      const dl = noticeDeadline(c.end_date, c.notice_period_days);
      if (!dl) continue;
      const days = Math.round((Date.parse(dl) - Date.parse(today)) / 86_400_000);
      if (days !== 45 && days !== 14) continue;
      const u = (c.owner_id && byId.get(c.owner_id)) || admins[0];
      if (!u || !d.life.once(`frist:${c.id}:${dl}:${days}`)) continue;
      const x = contractExtra(c.id);
      const text = x.kind === "kredit" ? await agent(u, `Kredit ${c.provider}`,
        `Louis, der Kredit „${c.title}“ bei ${c.provider}${x.interest_rate != null ? ` (${x.interest_rate} % Zins)` : ""}${x.remaining_cents != null ? `, Restschuld ${formatEuro(x.remaining_cents)}` : ""} endet am ${de(c.end_date!)}, Frist ${de(dl)}. `
        + `Prüfe, ob eine Anschlussfinanzierung oder Umschuldung nötig oder günstiger ist (aktuelle Zinsen recherchieren), und bereite die Entscheidung vor. Antworte in höchstens fünf Sätzen mit Empfehlung und was ${u.name} tun muss.`)
      : await agent(u, `Vertrag ${c.provider}`,
        `Louis, beim Vertrag „${c.title}“ von ${c.provider}${c.monthly_cents ? ` (${formatEuro(c.monthly_cents)} im Monat)` : ""} endet die Kündigungsfrist am ${de(dl)} (Laufzeitende ${de(c.end_date!)}${c.auto_renew_months ? `, sonst Verlängerung um ${c.auto_renew_months} Monate` : ""}). `
        + `Recherchiere vergleichbare aktuelle Angebote. Lohnt ein Wechsel (mindestens 10 % oder 60 € im Jahr günstiger bei gleicher Leistung), bereite Kündigungsschreiben und Wechsel vor (Entwurf, nichts absenden, nichts abschließen). `
        + `Antworte in höchstens fünf Sätzen: Frist, deine klare Empfehlung (kündigen und wechseln / behalten) mit Ersparnis, und was ${u.name} dafür nur noch bestätigen muss.`);
      if (text) await push(u, "finance", `Vertrag ${c.provider}`, text);
    }

    // Verträge: wöchentliche Inventur aus regelmäßigen Abbuchungen + jährlicher Preischeck (montags)
    if (new Date().getDay() === 1) {
      const known = (contracts ?? []).map((c) => key(c.provider));
      for (const u of adults) {
        const created: string[] = [];
        for (const r of d.banking.recurringFor(u)) {
          const monthly = toMonthly(r.amount_cents, r.interval);
          const k = key(r.name).slice(0, 10);
          if (monthly < 500 || r.count < 2 || !k || known.some((p) => p.includes(k) || k.includes(p.slice(0, 10)))) continue;
          const { error } = await db().from("contracts").insert({ title: `Laufend (${r.interval}) – Details offen`, provider: r.name, monthly_cents: Math.round(monthly), owner_id: u.id });
          if (!error) { known.push(key(r.name)); created.push(r.name); }
        }
        if (created.length) {
          d.digest()?.addDone(u.id, `Louis hat ${created.length} laufende Verträge aus den Abbuchungen erfasst: ${created.slice(0, 5).join(", ")}${created.length > 5 ? " …" : ""}`);
          await agent(u, "Vertragsinventur", `Louis, ich habe aus den Abbuchungen neue Verträge ohne Details angelegt: ${created.join(", ")}. `
            + `Suche in Mails und Dokumenten nach Vertragsbeginn, Laufzeitende und Kündigungsfrist und trage sie mit save_contract ein (Titel sinnvoll benennen). Was du nicht findest, lässt du offen.`);
        }
      }
      // Jährlicher Preischeck: höchstens ein Vertrag pro Woche, ab 15 € im Monat
      const due = (contracts ?? []).filter((c) => (c.monthly_cents ?? 0) >= 1500 && contractExtra(c.id).kind !== "kredit").find((c) => d.life.once(`preischeck:${c.id}:${today.slice(0, 4)}`));
      if (due) {
        const u = (due.owner_id && byId.get(due.owner_id)) || admins[0];
        const text = u ? await agent(u, `Preischeck ${due.provider}`,
          `Louis, jährlicher Preischeck: „${due.title}“ bei ${due.provider} für ${formatEuro(due.monthly_cents!)} im Monat${due.end_date ? `, Laufzeitende ${de(due.end_date)}` : ""}. `
          + `Recherchiere aktuelle Angebote mit gleicher Leistung. Nur wenn ein Wechsel mindestens 10 % oder 60 € im Jahr spart und jetzt möglich ist: in höchstens vier Sätzen Empfehlung, Ersparnis und was ${u.name} bestätigen muss (Entwurf der Kündigung liegt bereit, nichts absenden).`) : null;
        if (u && text) await push(u, "finance", `Vertrag ${due.provider}`, text);
      }
    }

    // Steuermappe: Mitte Januar das Vorjahr fertig machen
    if (today.slice(5) >= "01-15" && today.slice(5) <= "01-31") {
      const year = Number(today.slice(0, 4)) - 1;
      for (const u of adults) {
        const sum = d.tax.summary(u.id, year);
        if (!sum.length || !d.life.once(`steuer:${u.id}:${year}`)) continue;
        const lines = sum.map((s) => `${s.label}: ${formatEuro(s.relevant_cents)} (${s.count} Belege)`).join("; ");
        const hints = [...new Set(sum.flatMap((s) => s.hints))].join(" ");
        await push(u, "document", `Steuermappe ${year}`, `Deine Steuermappe ${year} ist sortiert: ${lines}. ${hints} Frag Mike nach der Belegliste, wenn du die Erklärung machst.`);
      }
    }

    // Ausgaben: am 2. bis 5. für den Vormonat
    const dom = Number(today.slice(8, 10));
    if (dom >= 2 && dom <= 5) {
      const prev = new Date(`${today.slice(0, 7)}-15T12:00:00Z`); prev.setUTCMonth(prev.getUTCMonth() - 1);
      const month = prev.toISOString().slice(0, 7);
      const label = `${MONTHS[prev.getUTCMonth()]} ${prev.getUTCFullYear()}`;
      for (const u of adults) {
        const mine = d.banking.snapshotsFor(u).filter((s) => s.fetched_at);
        if (!mine.length || !d.life.once(`ausgaben:${u.id}:${month}`)) continue;
        await d.spending.learn(mine.flatMap((s) => s.transactions.filter((t) => t.date.startsWith(month))));
        const rows = d.spending.month(mine, month);
        if (!rows.length) continue;
        const total = rows.reduce((s, r) => s + r.cents, 0);
        d.digest()?.addDone(u.id, `Ausgaben ${label}: ${formatEuro(total)} – vor allem ${rows.slice(0, 3).map((r) => `${r.category} ${formatEuro(r.cents)}`).join(", ")}`);
        const out = d.spending.outliers(mine, month);
        if (out.length) {
          await push(u, "finance", `Ausgaben ${label}`, `Auffällig im ${label}: ${out.map((o) => `${o.category} ${formatEuro(o.cents)} statt sonst ~${formatEuro(o.avg_cents)} (vor allem ${o.top.slice(0, 2).map((t) => t.name).join(", ")})`).join("; ")}. Wenn etwas davon nicht stimmt oder sich wiederholen würde, sag Louis Bescheid.`);
        }
      }
    }
  };

  const tick = () => {
    const hour = Number(new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Berlin", hour: "2-digit", hourCycle: "h23" }).format(new Date()));
    void hourly().catch((e) => log.warn(`Stündliche Prüfung: ${e instanceof Error ? e.message : e}`));
    if (hour >= 10 && hour < 20) void daily().catch((e) => log.warn(`Tägliche Prüfung: ${e instanceof Error ? e.message : e}`));
  };
  setInterval(tick, 60 * 60_000);
  setTimeout(tick, 7 * 60_000);
}
