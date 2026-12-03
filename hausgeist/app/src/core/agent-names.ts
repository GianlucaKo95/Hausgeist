/** Namen der Agenten – im Verlauf als „Name (Aufgabe)“, in den Prompts zum Ansprechen. */
export const AGENT_PERSONAS: Record<string, { name: string; role: string }> = {
  koordinator: { name: "Harvey", role: "Koordinator" },
  communication: { name: "Donna", role: "Post" },
  finance: { name: "Louis", role: "Finanzen" },
  document: { name: "Mike", role: "Dokumente" },
  research: { name: "Rachel", role: "Recherche" },
  it: { name: "Benjamin", role: "IT" },
  business: { name: "Jessica", role: "Projekte" },
  shopping: { name: "Katrina", role: "Einkaufen" },
  family: { name: "Scottie", role: "Familie" },
  household: { name: "Gretchen", role: "Haushalt" },
  tv: { name: "Alex", role: "Fernsehen" },
};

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
