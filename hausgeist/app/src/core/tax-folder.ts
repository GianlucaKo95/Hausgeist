import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Steuermappe (Mike): Belege übers Jahr nach steuerlicher Kategorie sammeln, damit zur Steuererklärung
 * alles sortiert mit Summen bereitliegt. Keine Steuerberatung – nur Ordnung und Summen.
 */
export const TAX_CATEGORIES = {
  handwerker: "Handwerkerleistungen (§ 35a, nur Arbeitskosten)",
  haushaltsnah: "Haushaltsnahe Dienstleistungen (§ 35a)",
  kinderbetreuung: "Kinderbetreuung",
  spende: "Spenden und Mitgliedsbeiträge",
  arbeitsmittel: "Arbeitsmittel und Werbungskosten",
  fortbildung: "Fortbildung",
  versicherung: "Versicherungen (Vorsorge)",
  krankheit: "Krankheitskosten",
  sonstiges: "Sonstiges Steuerrelevantes",
} as const;
export type TaxCategory = keyof typeof TAX_CATEGORIES;

export interface TaxEntry {
  id: string;
  user_id: string;
  year: number;
  category: TaxCategory;
  issuer: string;
  date: string;               // JJJJ-MM-TT
  amount_cents: number;
  labor_cents?: number | null; // bei Handwerker/haushaltsnah: ausgewiesener Arbeitsanteil
  note?: string;
  source?: string;            // „Beleg …“, Paperless-ID, „Chat“
  paid_by_transfer?: boolean;  // § 35a verlangt Überweisung statt Bar
}

const id = () => Math.random().toString(36).slice(2, 10);

export class TaxFolder {
  private file: string;
  private list: TaxEntry[];

  constructor(dataDir: string) {
    this.file = join(dataDir, "tax-folder.json");
    try { this.list = JSON.parse(readFileSync(this.file, "utf8")); } catch { this.list = []; }
  }

  private save() { try { writeFileSync(this.file, JSON.stringify(this.list, null, 1)); } catch { /* egal */ } }

  add(e: Omit<TaxEntry, "id">): { entry: TaxEntry; isNew: boolean } {
    const dup = this.list.find((x) => x.user_id === e.user_id && x.issuer.toLowerCase() === e.issuer.toLowerCase() && x.date === e.date && x.amount_cents === e.amount_cents);
    if (dup) { Object.assign(dup, { category: e.category, labor_cents: e.labor_cents ?? dup.labor_cents, note: e.note ?? dup.note }); this.save(); return { entry: dup, isNew: false }; }
    const entry = { ...e, id: id() };
    this.list.push(entry);
    this.save();
    return { entry, isNew: true };
  }

  remove(userId: string, entryId: string): boolean {
    const n = this.list.length;
    this.list = this.list.filter((x) => !(x.id === entryId && x.user_id === userId));
    this.save();
    return this.list.length < n;
  }

  entries(userId: string, year: number): TaxEntry[] {
    return this.list.filter((x) => x.user_id === userId && x.year === year).sort((a, b) => a.date.localeCompare(b.date));
  }

  /** Summen je Kategorie; bei § 35a zählt der Arbeitsanteil. */
  summary(userId: string, year: number): { category: TaxCategory; label: string; count: number; total_cents: number; relevant_cents: number; hints: string[] }[] {
    const by = new Map<TaxCategory, TaxEntry[]>();
    for (const e of this.entries(userId, year)) by.set(e.category, [...(by.get(e.category) ?? []), e]);
    return [...by.entries()].map(([category, list]) => {
      const total = list.reduce((s, e) => s + e.amount_cents, 0);
      const is35a = category === "handwerker" || category === "haushaltsnah";
      const relevant = is35a ? list.reduce((s, e) => s + (e.labor_cents ?? 0), 0) : total;
      const hints: string[] = [];
      if (is35a && list.some((e) => e.labor_cents == null)) hints.push("Bei einigen Belegen fehlt der ausgewiesene Arbeitsanteil.");
      if (is35a && list.some((e) => e.paid_by_transfer === false)) hints.push("Bar bezahlte Rechnungen erkennt das Finanzamt bei § 35a nicht an.");
      return { category, label: TAX_CATEGORIES[category], count: list.length, total_cents: total, relevant_cents: relevant, hints };
    }).sort((a, b) => b.relevant_cents - a.relevant_cents);
  }
}
