import type { FolderInfo } from "../adapters/mail.js";
import type { MailboxConfig } from "./config.js";

/** Systemordner, die der Hausgeist nie durchsieht (Gesendet, Entwürfe, Papierkorb …). */
export function skipFolder(f: FolderInfo): boolean {
  if (f.special && ["\\Sent", "\\Drafts", "\\Trash", "\\All"].includes(f.special)) return true;
  return /^(gesendet|gesendete|sent|entw[uü]rfe|drafts|papierkorb|gel[oö]scht|trash|deleted|outbox|postausgang|vorlagen|templates)/i.test(f.name);
}

/** Ordner, die der Hausgeist in diesem Postfach liest: die Auswahl – oder ohne Auswahl alle außer Systemordnern. */
export function mailFoldersFor(mb: MailboxConfig, folders: FolderInfo[]): string[] {
  if (mb.watch_folders) { // auch eine leere Auswahl gilt: dann nichts lesen
    const have = new Set(folders.map((f) => f.path));
    return mb.watch_folders.filter((p) => have.has(p));
  }
  return folders.filter((f) => !skipFolder(f)).map((f) => f.path);
}
