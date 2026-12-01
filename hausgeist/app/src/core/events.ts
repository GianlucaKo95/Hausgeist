import { EventEmitter } from "node:events";
import type { IncomingMail } from "../agents/communication.js";

/** Kleine interne Ereignisse, auf die Routinen reagieren (z. B. neue Mail → Agent wecken). */
export const hgEvents = new EventEmitter() as EventEmitter & {
  emit(event: "mail", mail: IncomingMail): boolean;
  on(event: "mail", fn: (mail: IncomingMail) => void): EventEmitter;
};
hgEvents.setMaxListeners(20);
