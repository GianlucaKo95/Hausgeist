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
