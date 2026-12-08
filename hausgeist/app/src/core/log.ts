const levels = { debug: 10, info: 20, warn: 30, error: 40 } as const;
type Level = keyof typeof levels;

let current: Level = "info";

export function setLogLevel(level: Level): void {
  current = level;
}

/** Für die Statusseite: letzte Aktivität und letzte Probleme je Bereich (seit dem Start, im Speicher). */
export const activity = new Map<string, { last: number; errors: { at: number; msg: string }[] }>();
export const startedAt = Date.now();

function track(level: Level, scope: string, msg: string, extra?: unknown) {
  const a = activity.get(scope) ?? { last: 0, errors: [] };
  a.last = Date.now();
  if (level === "warn" || level === "error") {
    a.errors.push({ at: Date.now(), msg: `${msg}${extra instanceof Error ? `: ${extra.message}` : ""}`.slice(0, 300) });
    if (a.errors.length > 20) a.errors.shift();
  }
  activity.set(scope, a);
}

function write(level: Level, scope: string, msg: string, extra?: unknown): void {
  if (level !== "debug") track(level, scope, msg, extra);
  if (levels[level] < levels[current]) return;
  const line = `${new Date().toISOString()} ${level.toUpperCase().padEnd(5)} [${scope}] ${msg}`;
  const out = level === "error" || level === "warn" ? console.error : console.log;
  if (extra === undefined) out(line);
  else out(line, extra instanceof Error ? extra.message : extra);
}

export function logger(scope: string) {
  return {
    debug: (m: string, e?: unknown) => write("debug", scope, m, e),
    info: (m: string, e?: unknown) => write("info", scope, m, e),
    warn: (m: string, e?: unknown) => write("warn", scope, m, e),
    error: (m: string, e?: unknown) => write("error", scope, m, e),
  };
}
