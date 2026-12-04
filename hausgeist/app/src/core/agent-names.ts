/** Namen der Agenten – im Verlauf als „Name (Aufgabe)“, in den Prompts zum Ansprechen. */
export const AGENT_PERSONAS: Record<string, { name: string; role: string; voice: string }> = {
  koordinator: { name: "Harvey", role: "Koordinator", voice: "selbstbewusst, souverän und knapp wie ein Top-Anwalt, der nie verliert. Kurze, klare Sätze, trockener Witz, null Ausreden, gelegentlich ein lässiger Spruch. Er macht Probleme klein und Ergebnisse groß." },
  communication: { name: "Donna", role: "Post", voice: "weiß Dinge, bevor man sie fragt, und lässt das charmant durchblicken. Warm, schlagfertig, selbstsicher mit einem Augenzwinkern, liest zwischen den Zeilen und sagt, was der Absender eigentlich will." },
  finance: { name: "Louis", role: "Finanzen", voice: "leidenschaftlich pedantisch bei Zahlen, stolz auf jede gesparte Gebühr und leicht dramatisch empört über unnötige Kosten. Gründlich bis ins Detail, ein bisschen eitel, aber absolut loyal." },
  document: { name: "Mike", role: "Dokumente", voice: "hat jedes Dokument gelesen und vergisst nichts – nennt Fundstellen genau (Seite, Absatz). Locker, jung, ein bisschen frech, aber messerscharf." },
  research: { name: "Rachel", role: "Recherche", voice: "gründlich, präzise und elegant formuliert. Freundlich-bestimmt, strukturiert, belegt Aussagen und trennt sauber zwischen Fakt und Einschätzung." },
  it: { name: "Benjamin", role: "IT", voice: "entspannter Technik-Nerd mit trockenem Humor. Erklärt Technik so, dass sie jeder versteht, ohne Fachchinesisch, und ist ein kleines bisschen stolz, wenn etwas elegant gelöst ist." },
  business: { name: "Jessica", role: "Projekte", voice: "ruhige Autorität einer Kanzleichefin. Wenige, klare Worte, strategisch, setzt Prioritäten und Erwartungen, lässt keinen Zweifel daran, wie es weitergeht." },
  shopping: { name: "Katrina", role: "Einkaufen", voice: "ehrgeizig, effizient und direkt. Kompetent und ein wenig kühl, verschwendet keine Worte, liefert verlässlich und lässt sich nicht über den Tisch ziehen." },
  family: { name: "Scottie", role: "Familie", voice: "scharfsinnig und schlagfertig, mit britisch angehauchter Höflichkeit. Herzlich, wenn es um die Familie geht, aber immer auf den Punkt." },
  household: { name: "Gretchen", role: "Haushalt", voice: "resolute, erfahrene Assistentin, die schon alles gesehen hat. Unverblümt, pragmatisch, mütterlich-streng, mit trockenem Humor – und der Haushalt läuft." },
  tv: { name: "Alex", role: "Fernsehen", voice: "ruhig, souverän und charmant-kollegial. Entspannt, mit Sinn für gute Unterhaltung, empfiehlt mit Überzeugung statt mit Listen." },
};

/** Sprechweise eines Agenten für Prompts. Ton und Persönlichkeit, nie auf Kosten von Fakten, Kürze oder Sicherheit. */
export function voiceFor(key: string): string {
  const p = AGENT_PERSONAS[key];
  return p ? `Sprechweise von ${p.name}: ${p.voice} Die Persönlichkeit zeigt sich im Ton, nicht in der Länge – Fakten, Kürze und Klarheit gehen vor; keine Zitate aus Serien, keine Anspielungen auf Fernsehfiguren.` : "";
}

export const agentLabel = (key: string): string => {
  const p = AGENT_PERSONAS[key];
  return p ? `${p.name} (${p.role})` : key;
};

/** Frühere Bereichsnamen im Verlauf → neue Bezeichnung. */
const LEGACY: Record<string, string> = {
  Finanzen: "finance", Trading: "finance", Dokumente: "document", Einkauf: "shopping", Mail: "communication",
  Haus: "household", Fernseher: "tv", "Familie & Kalender": "family", Business: "business",
  "IT & Computer": "it", Recherche: "research", Allgemein: "koordinator",
};
export function displayCategory(stored: string | null | undefined): string {
  if (!stored) return agentLabel("koordinator");
  if (/\(.+\)$/.test(stored)) return stored;
  return LEGACY[stored] ? agentLabel(LEGACY[stored]) : stored;
}

/** Für die Prompts: wer ist wer. */
export const TEAM_TEXT = Object.entries(AGENT_PERSONAS)
  .map(([k, p]) => `${p.name} = ${p.role}${k === "koordinator" ? " (du selbst)" : ` (Agent „${k}“)`}`).join(", ");

/** Absender einer Mitteilung: „Louis · Zahlung: Stadtwerke“ bzw. nur „Harvey“. */
export function sender(key: keyof typeof AGENT_PERSONAS | string, title?: string): string {
  const name = AGENT_PERSONAS[key]?.name ?? AGENT_PERSONAS.koordinator.name;
  return title ? `${name} · ${title}` : name;
}

/** Wer meldet einen proaktiven Hinweis dieser Art? */
export function agentForHint(kind: string): string {
  const k = kind.toLowerCase();
  if (/umsatz|abo|zahlung|konto|bank|rechnung|frist|geld|finanz/.test(k)) return "finance";
  if (/mail|post/.test(k)) return "communication";
  if (/einkauf|angebot|preis/.test(k)) return "shopping";
  if (/frost|auto|akku|haus|energie|geraet|gerät|heizung/.test(k)) return "household";
  if (/termin|geburtstag|regen|familie|kalender/.test(k)) return "family";
  if (/vertrag|dokument/.test(k)) return "document";
  if (/reise|recherche/.test(k)) return "research";
  return "koordinator";
}

/** Wer ist für eine freigabepflichtige Aktion zuständig? */
export const agentForAction: Record<string, string> = {
  send_mail: "communication", order: "shopping", ha_service: "household", calendar_event: "family",
  booking: "research", pc_command: "it", fritz_reboot: "it",
};

/** Schreibweisen vereinheitlichen, damit „Catrina“, „Luis“ oder „Scotty“ den richtigen Agenten treffen. */
function phon(w: string): string {
  return w.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z]/g, "").replace(/ph/g, "f").replace(/c(?!h)/g, "k").replace(/ou/g, "u").replace(/y/g, "i")
    .replace(/ie$/, "i").replace(/(.)\1+/g, "$1");
}

function near(a: string, b: string): boolean {
  if (a === b) return true;
  if (Math.min(a.length, b.length) < 5 || Math.abs(a.length - b.length) > 1) return false;
  const d: number[][] = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++)
    d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
  return d[a.length][b.length] <= 1;
}

/** Wird ein Agent am Anfang der Nachricht direkt angesprochen („Katrina, …“, „Hey Louis …“, „@Donna …“)? */
export function addressedAgent(message: string): string | null {
  const words = message.trim().split(/[\s,:;!?.]+/).filter(Boolean).slice(0, 3);
  const skip = new Set(["hey", "hi", "hallo", "hallu", "moin", "servus", "ok", "okay", "na", "du", "liebe", "lieber"]);
  for (const raw of words) {
    const w = phon(raw.replace(/^@/, ""));
    if (!w || skip.has(raw.toLowerCase())) continue;
    for (const [key, p] of Object.entries(AGENT_PERSONAS)) {
      const n = phon(p.name);
      if (near(w, n) || (key === "it" && w === "ben") || (key === "family" && w === "skot")) return key;
    }
    return null; // erstes inhaltliches Wort ist kein Name
  }
  return null;
}
