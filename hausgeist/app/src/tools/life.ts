import { tool } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import { formatEuro } from "../core/checks.js";
import { warrantyEnd } from "../core/life-knowledge.js";
import { ok, safe, type ToolContext } from "./context.js";

/** Lebenswissen: Menschen, Geschenke, Dinge, Garantien und Fristen – gemeinsames Gedächtnis aller Agenten. */
export function lifeTools(ctx: ToolContext) {
  const life = () => {
    if (!ctx.life) throw new Error("Lebenswissen nicht verfügbar");
    return ctx.life;
  };
  const person = (q: string) => {
    const p = life().findPerson(q);
    if (!p) throw new Error(`„${q}“ ist noch nicht erfasst – erst mit remember_person anlegen.`);
    return p;
  };
  const showPerson = (p: ReturnType<typeof person>) => {
    const gifts = life().giftsFor(p.id, ctx.user.id);
    return {
      id: p.id, name: p.name, beziehung: p.relation || undefined, geburtstag: p.birthday ?? undefined,
      interessen: p.interests, notizen: p.notes,
      geschenkideen: gifts.filter((g) => !g.given).map((g) => ({ id: g.id, idee: g.text, anlass: g.occasion })),
      schon_geschenkt: gifts.filter((g) => g.given).map((g) => ({ id: g.id, geschenk: g.text, anlass: g.occasion, jahr: g.year })),
      ...(p.user_id === ctx.user.id ? { hinweis: "Das ist die anfragende Person selbst – Geschenke für sie bleiben geheim." } : {}),
    };
  };

  return [
    tool("remember_person", "Einen Menschen aus dem Umfeld merken oder ergänzen (Familie, Freunde, Kollegen): Beziehung, Geburtstag, Interessen, Notizen wie Kleidergröße, Lieblingsmarke, was er/sie nicht mag. Ruf das von dir aus auf, sobald im Gespräch, in Mails oder Terminen so etwas über jemanden auftaucht – nicht nachfragen, nur merken. Bestehende Einträge werden ergänzt, nicht ersetzt.", {
      name: z.string().min(1).max(80),
      relation: z.string().max(60).optional().describe("z. B. Schwester, Schwiegervater, Kollege, Sohn"),
      birthday: z.string().max(20).optional().describe("TT.MM. oder TT.MM.JJJJ oder JJJJ-MM-TT"),
      interests: z.array(z.string().max(80)).max(10).optional(),
      notes: z.array(z.string().max(160)).max(10).optional(),
      is_app_user: z.boolean().optional().describe("true, wenn es die Person ist, für die du gerade arbeitest"),
    }, safe(async (a) => {
      const p = life().upsertPerson({ name: a.name, relation: a.relation, birthday: a.birthday, interests: a.interests, notes: a.notes, user_id: a.is_app_user ? ctx.user.id : undefined });
      return ok({ gemerkt: true, ...showPerson(p) });
    })),

    tool("people", "Erfasste Menschen mit Beziehung, Geburtstag, Interessen und Geschenk-Historie. Ohne name: alle (kurz); mit name: eine Person ausführlich.", {
      name: z.string().optional(),
    }, safe(async (a) => {
      if (a.name) return ok(showPerson(person(a.name)));
      return ok(life().people().map((p) => ({ name: p.name, beziehung: p.relation || undefined, geburtstag: p.birthday ?? undefined, interessen: p.interests.slice(0, 5) })));
    })),

    tool("forget_person_fact", "Eine Interesse/Notiz bei einer Person streichen (veraltet oder falsch).", {
      name: z.string(), text: z.string().min(2),
    }, safe(async (a) => ok(life().removePersonFact(a.name, a.text) ? "Gestrichen" : "Nichts Passendes gefunden"))),

    tool("forget_person", "Eine Person ganz entfernen – z. B. einen doppelten oder namenlosen Eintrag („Schwester“), nachdem sie unter richtigem Namen angelegt ist. Mit id aus people eindeutig; gifts_to überträgt Geschenke vorher auf die richtige Person.", {
      name_or_id: z.string().min(1), gifts_to: z.string().optional(),
    }, safe(async (a) => { const r = life().removePerson(a.name_or_id, a.gifts_to); return ok(r ?? "Nicht gefunden"); })),
    tool("gift", "Geschenkidee merken oder ein verschenktes Geschenk festhalten (damit nichts doppelt verschenkt wird). Ideen sammelst du von dir aus, wenn jemand „X wünscht sich …“ oder „wäre was für X“ sagt.", {
      name: z.string().describe("Für wen"),
      text: z.string().min(2).max(200).describe("Idee bzw. Geschenk, gern mit Link oder Preis"),
      given: z.boolean().default(false).describe("true = wurde bereits verschenkt"),
      occasion: z.string().max(40).optional().describe("Geburtstag, Weihnachten, Hochzeitstag …"),
      year: z.number().int().min(2000).max(2100).optional(),
    }, safe(async (a) => {
      const p = person(a.name);
      const g = life().addGift(p.id, a.text, { given: a.given, occasion: a.occasion, year: a.year ?? (a.given ? new Date().getFullYear() : undefined), by: ctx.user.id });
      return ok({ gemerkt: true, id: g.id, fuer: p.name, verschenkt: Boolean(g.given) });
    })),

    tool("remove_gift", "Geschenkidee oder -eintrag löschen (id aus people).", { id: z.string().min(1) }, safe(async (a) => ok(life().removeGift(a.id) ? "Gelöscht" : "Nicht gefunden"))),

    tool("remember_asset", "Ein Gerät, Fahrzeug, Möbelstück o. Ä. des Haushalts merken oder ergänzen: Kaufdatum, Preis, Händler, Seriennummer, Garantie und wiederkehrende Fristen (TÜV, Inspektion, Wartung, Filterwechsel). Ohne Angabe zur Garantie gelten bei Neuware vom Händler 24 Monate Gewährleistung. Ruf das von dir aus auf, wenn ein Kauf, Beleg oder eine Frist auftaucht.", {
      name: z.string().min(2).max(100).describe("z. B. „Siemens Waschmaschine iQ500“, „MG5“"),
      kind: z.enum(["gerät", "fahrzeug", "möbel", "werkzeug", "sonstiges"]).optional(),
      bought: z.string().optional().describe("Kaufdatum JJJJ-MM-TT"),
      price_eur: z.number().nonnegative().optional(),
      shop: z.string().max(80).optional(),
      serial: z.string().max(60).optional(),
      warranty_months: z.number().int().min(0).max(240).optional(),
      warranty_until: z.string().optional().describe("JJJJ-MM-TT, falls bekannt (z. B. verlängerte Herstellergarantie)"),
      dues: z.array(z.object({ label: z.string().max(60), date: z.string().describe("JJJJ-MM-TT") })).max(10).optional().describe("Fristen wie TÜV, Inspektion"),
      notes: z.array(z.string().max(160)).max(10).optional(),
      mine: z.boolean().default(false).describe("true = gehört nur der anfragenden Person, sonst dem Haushalt"),
    }, safe(async (a) => {
      const until = a.warranty_until ?? warrantyEnd(a.bought, a.warranty_months ?? (a.bought ? 24 : null));
      const { asset, isNew } = life().upsertAsset({
        name: a.name, kind: a.kind, bought: a.bought, price_cents: a.price_eur != null ? Math.round(a.price_eur * 100) : undefined,
        shop: a.shop, serial: a.serial, warranty_until: until, dues: a.dues, notes: a.notes, owner_id: a.mine ? ctx.user.id : undefined,
      });
      return ok({ neu: isNew, id: asset.id, name: asset.name, garantie_bis: asset.warranty_until ?? undefined, fristen: asset.dues });
    })),

    tool("assets", "Erfasste Geräte, Fahrzeuge und Dinge mit Kaufdatum, Händler, Garantie und Fristen. Mit query: nur passende (z. B. bei einem Defekt: „Waschmaschine“ – dann siehst du, ob noch Garantie besteht und wo gekauft wurde).", {
      query: z.string().optional(),
    }, safe(async (a) => {
      const list = life().assets().filter((x) => !x.owner_id || x.owner_id === ctx.user.id)
        .filter((x) => !a.query || `${x.name} ${x.kind} ${x.shop ?? ""} ${x.notes.join(" ")}`.toLowerCase().includes(a.query.toLowerCase()));
      return ok(list.map((x) => ({
        id: x.id, name: x.name, art: x.kind, gekauft: x.bought ?? undefined, preis: x.price_cents != null ? formatEuro(x.price_cents) : undefined,
        haendler: x.shop ?? undefined, seriennummer: x.serial ?? undefined, garantie_bis: x.warranty_until ?? undefined,
        fristen: x.dues.length ? x.dues : undefined, notizen: x.notes.length ? x.notes : undefined, quelle: x.source,
      })));
    })),

    tool("forget_asset", "Gerät/Ding entfernen (verkauft, entsorgt).", { name: z.string().min(1) }, safe(async (a) => ok(life().removeAsset(a.name) ? "Entfernt" : "Nicht gefunden"))),
  ];
}
