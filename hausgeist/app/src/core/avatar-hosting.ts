import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { db } from "./db.js";
import { logger } from "./log.js";

const log = logger("teambilder");

/**
 * Bilder des Agenten-Teams für Mitteilungen: Die Benachrichtigungs-Erweiterung der App läuft auch ohne VPN,
 * erreicht den Pi also nicht. Darum liegt eine Kopie in Supabase Storage unter einem nicht erratbaren Pfad.
 */
const BUCKET = "team-avatars";

function dir(dataDir: string) { return join(dataDir, "avatars"); }
function urlsFile(dataDir: string) { return join(dir(dataDir), "urls.json"); }

function readUrls(dataDir: string): Record<string, string> {
  try { return JSON.parse(readFileSync(urlsFile(dataDir), "utf8")); } catch { return {}; }
}

/** Öffentliche Adresse des Bildes (oder undefined, wenn keins hochgeladen ist). */
export function avatarUrl(dataDir: string, key: string): string | undefined {
  return readUrls(dataDir)[key];
}

function secret(dataDir: string): string {
  const f = join(dir(dataDir), ".token");
  if (existsSync(f)) return readFileSync(f, "utf8").trim();
  const t = randomBytes(18).toString("hex");
  mkdirSync(dir(dataDir), { recursive: true });
  writeFileSync(f, t, { mode: 0o600 });
  return t;
}

let bucketReady = false;
async function ensureBucket(): Promise<void> {
  if (bucketReady) return;
  const { data } = await db().storage.getBucket(BUCKET);
  if (!data) {
    const { error } = await db().storage.createBucket(BUCKET, { public: true, fileSizeLimit: 1_000_000, allowedMimeTypes: ["image/jpeg"] });
    if (error && !/exist/i.test(error.message)) throw error;
  }
  bucketReady = true;
}

/** Bild hochladen bzw. (data = null) entfernen. */
export async function publishAvatar(dataDir: string, key: string, data: Buffer | null): Promise<void> {
  const urls = readUrls(dataDir);
  try {
    await ensureBucket();
    const old = urls[key]?.split(`/${BUCKET}/`)[1]?.split("?")[0];
    if (old) await db().storage.from(BUCKET).remove([old]);
    if (data) {
      const path = `${secret(dataDir)}/${key}-${Date.now()}.jpg`;
      const { error } = await db().storage.from(BUCKET).upload(path, data, { contentType: "image/jpeg", upsert: true });
      if (error) throw error;
      urls[key] = db().storage.from(BUCKET).getPublicUrl(path).data.publicUrl;
    } else delete urls[key];
    writeFileSync(urlsFile(dataDir), JSON.stringify(urls));
  } catch (err) {
    log.warn(`Teambild für Mitteilungen nicht veröffentlicht: ${err instanceof Error ? err.message : err}`);
  }
}

/** Beim Start: vorhandene Bilder, die noch nicht veröffentlicht sind, nachreichen. */
export async function syncAvatars(dataDir: string): Promise<void> {
  if (!existsSync(dir(dataDir))) return;
  const urls = readUrls(dataDir);
  for (const f of readdirSync(dir(dataDir))) {
    const m = f.match(/^([a-z]{2,20})\.jpg$/);
    if (!m || urls[m[1]]) continue;
    if (statSync(join(dir(dataDir), f)).size < 200) continue;
    await publishAvatar(dataDir, m[1], readFileSync(join(dir(dataDir), f)));
  }
}
