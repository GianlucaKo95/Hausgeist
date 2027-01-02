import { FundManager, resetTradingMemoryOnce } from "./core/fund-manager.js";
import { topicRouter } from "./core/topic-router.js";
import { Parcels } from "./core/parcels.js";
import { LifeKnowledge } from "./core/life-knowledge.js";
import { initHiddenAccounts } from "./core/hidden-accounts.js";
import { initCostBudget } from "./core/cost-budget.js";
import { initAgentNames } from "./core/agent-names.js";
import { initContractExtras } from "./core/contract-extras.js";
import { trackDirectApiCosts } from "./core/api-cost.js";
import { startLifeWatch } from "./core/life-watch.js";
import { Orders } from "./core/orders.js";
import { ShopVault } from "./core/shop-vault.js";
import { SelfTest } from "./core/self-test.js";
import { ShopBrowser } from "./adapters/shop-browser.js";
import { Trips } from "./core/trips.js";
import { TaxFolder } from "./core/tax-folder.js";
import { Spending } from "./core/spending.js";
import { startHouseholdWatch } from "./core/household-watch.js";
import { PriceWatch } from "./core/price-service.js";
import { startPriceWatch } from "./core/price-watch-job.js";
import { MailWorker } from "./core/mail-worker.js";
import { PushDigest, DIGEST_TITLES } from "./core/push-digest.js";
import { syncAvatars } from "./core/avatar-hosting.js";
import { sender } from "./core/agent-names.js";
import { hgEvents } from "./core/events.js";
import { listUsers } from "./core/db.js";
import { createServer, type Server } from "node:http";
import { DbWatch } from "./core/db-watch.js";
import { AlpacaPaper } from "./adapters/alpaca.js";
import { IntradayEngine } from "./core/intraday.js";
import { FritzBox } from "./adapters/fritzbox.js";
import { WindowsPc } from "./adapters/pc.js";
import { Positions } from "./core/location.js";
import { BringClient } from "./adapters/bring.js";
import { TvHub } from "./core/tv-hub.js";
import { detectFromHa } from "./core/energy-detect.js";
import { ShoppingList } from "./core/shopping-list.js";
import { loadConfig } from "./core/config.js";
import { db, enableAppPush } from "./core/db.js";
import { ApnsClient } from "./adapters/apns.js";
import { logger, setLogLevel } from "./core/log.js";
import { ActionService } from "./core/actions.js";
import { startServer } from "./core/server.js";
import { Routines } from "./core/scheduler.js";
import { initUploads } from "./core/uploads.js";
import { SettingsStore } from "./core/settings.js";
import { HomeAssistant } from "./adapters/homeassistant.js";
import { ProactiveHub } from "./core/proactive.js";
import { PushInbox, pushKind, isCritical } from "./core/push-inbox.js";
import { FEEDBACK_YES, FEEDBACK_NO } from "./core/proactive-routines.js";
import { BankSync } from "./core/banking-sync.js";
import { AppleAccounts, AppleCalendar, CalendarHub } from "./adapters/calendar.js";
import { Paperless } from "./adapters/paperless.js";
import { DryRunProvider, FinTSProvider, SwitchingProvider } from "./adapters/payment.js";
import { CommunicationAgent } from "./agents/communication.js";
import { DocumentAgent } from "./agents/document.js";
import { Executor } from "./agents/executor.js";
import { FinanceAgent } from "./agents/finance.js";
import { IntakeAgent } from "./agents/intake.js";
import { MasterAgent } from "./agents/master.js";

const log = logger("hausgeist");

async function main() {
  const config = loadConfig();
  setLogLevel(config.log_level);
  db(config);
  initUploads(config.dataDir);

  const ha = new HomeAssistant(config);
  fetch(`${config.haBaseUrl}/`, { headers: { Authorization: `Bearer ${config.supervisorToken}` } })
    .then((r) => r.ok ? log.info("Home Assistant erreichbar") : log.error(`Home Assistant lehnt ab: HTTP ${r.status}`))
    .catch((e) => log.error("Home Assistant nicht erreichbar", e));
  const apns = new ApnsClient(config);
  const proactive = new ProactiveHub(config.dataDir, () => config.proactive);
  let digest: PushDigest | null = null;
  if (apns.enabled) {
    enableAppPush(true);
    const inbox = new PushInbox(config.dataDir);
    inbox.router = topicRouter(config);
    // Nur aufs Handy, wobei man selbst etwas tun muss; Erledigtes kommt abends als Wrap-up (core/push-digest.ts)
    const appSend = async (userId: string, title: string, message: string, acts: { action: string; title: string }[], tag?: string, forceDirect = false): Promise<boolean> => {
      // „url:…“ = Tippen öffnet diesen Link (z. B. vorbereiteter Warenkorb nach einer Bestellfreigabe) – immer direkt
      const url = tag?.startsWith("url:") ? tag.slice(4) : undefined;
      if (url) { tag = undefined; forceDirect = true; }
      // Dieselbe Mitteilung nicht immer wieder (12 Std.)
      // Mit Knöpfen (Freigaben): nur kurz entprellen – gleiche Anfrage zweimal direkt hintereinander
      if (inbox.isDuplicate(userId, title, message, acts.length ? 10 * 60_000 : undefined)) {
        log.info(`Mitteilung „${title}“ an ${userId.slice(0, 8)} übersprungen – gleicher Inhalt schon gesendet`);
        return true;
      }
      const kind = pushKind(title);
      const critical = isCritical(title);
      // Hat die Person diese Art zweimal „Nicht nötig“ genannt (und nie „Hilfreich“), nur noch im Verlauf ablegen
      const muted = !acts.length && !critical && proactive.suppressed(userId, kind);
      const realActs = acts.filter((a) => !a.action.startsWith(FEEDBACK_YES) && !a.action.startsWith(FEEDBACK_NO));
      const direct = forceDirect || realActs.length > 0 || critical || DIGEST_TITLES.test(title) || /wartet auf dich|freigabe/i.test(title);
      if (!direct && digest) {
        digest.hold(userId, title, message);
        log.info(`Mitteilung „${title}“ zurückgehalten – wird einsortiert (zu tun / Wrap-up / verworfen)`);
        return true;
      }
      // Ohne eigenes Gespräch: Mitteilung im Verlauf ablegen, damit ein Tippen sie öffnet
      if (!tag?.startsWith("conv:")) {
        const id = await inbox.file_(userId, title, message);
        if (id) tag = `conv:${id}`;
      }

      if (muted) { log.info(`Mitteilung „${title}“ stumm (Rückmeldung „nicht nötig“) – nur im Verlauf`); return true; }
      // Jede reine Info-Mitteilung lässt sich bewerten (lange drücken → Hilfreich / Nicht nötig)
      if (!acts.length && !critical) {
        const h = proactive.record({ user_id: userId, kind, key: `push|${title}|${message.slice(0, 60)}`, text: message.slice(0, 300), conv_id: tag?.slice(5), budget: false });
        acts = [{ action: `${FEEDBACK_YES}${h.id}`, title: "Hilfreich" }, { action: `${FEEDBACK_NO}${h.id}`, title: "Nicht nötig" }];
      }
      log.info(`Mitteilung „${title}“ an ${userId.slice(0, 8)}`);
      return apns.notifyUser(userId, title, message, acts, tag, url);
    };
    digest = new PushDigest(config, (u, t, m, d) => appSend(u, t, m, [], undefined, d));
    digest.start();
    ha.setAppSender(appSend);
    log.info("Push über die Hausgeist-App aktiv");
  }
  const dbWatch = new DbWatch(config, (svc, t, m) => ha.notify(svc, t, m));

  // Während des Wartens auf Supabase schon auf Port 8099 antworten: der Watchdog sieht „lebt“,
  // die App bekommt eine klare Meldung statt einer Zeitüberschreitung.
  let waiting: Server | null = null;
  // Supabase kann hängen – geduldig warten, statt aufzugeben.
  for (let attempt = 1; ; attempt++) {
    const { error, status } = await db().from("users").select("id").limit(1);
    if (!error) break;
    waiting ??= createServer((req, res) => {
      const health = (req.url ?? "").endsWith("/api/health");
      res.writeHead(health ? 200 : 503, { "Content-Type": "application/json" });
      res.end(JSON.stringify(health ? { ok: true, version: process.env.HAUSGEIST_VERSION ?? "dev", starting: true } : { error: "Hausgeist wartet auf die Datenbank (Supabase antwortet nicht)." }));
    }).listen(8099);
    const reason = error.message || `HTTP ${status}`;
    const hint = status === 504 || status === 503
      ? "Supabase-Schnittstelle antwortet nicht (im Supabase-Dashboard Projekt neu starten)"
      : status === 401 ? "Supabase-Schlüssel falsch (supabase_service_key)"
      : status === 404 ? "Tabelle fehlt – Migrationen ausführen" : "unbekannt";
    // Nicht aufgeben (sonst Neustart-Schleife ohne Warnung) – die Wache meldet die Störung per Push
    if (status === 401 || status === 404) throw new Error(`Supabase: ${reason} – ${hint}`);
    log.warn(`Supabase noch nicht bereit (${reason} – ${hint}), Versuch ${attempt} – nächster in 30 s`);
    await dbWatch.check().catch(() => undefined);
    await new Promise((r) => setTimeout(r, 30_000));
  }

  if (waiting) { waiting.closeAllConnections(); await new Promise((r) => waiting!.close(r)); }

  if (!config.supervisorToken) log.error("Kein Supervisor-Token gefunden – Home Assistant ist nicht erreichbar (homeassistant_api in config.yaml prüfen)");
  const apple = new AppleAccounts(config, new AppleCalendar(config));
  const paperless = new Paperless(config);
  const fritz = new FritzBox(config);
  const pc = new WindowsPc(config);
  pc.keyPair(); // Schlüssel beim ersten Start erzeugen, damit die App ihn anzeigen kann
  const actions = new ActionService(config, ha, apple, pc, fritz);
  const calendar = new CalendarHub(config, apple, ha);

  // Posteingang: Mails und Uploads → Rechnung, Vertrag, Termin oder Ablage
  const documents = new DocumentAgent(config);
  const fints = new FinTSProvider(config);
  const payments = new SwitchingProvider(config, new DryRunProvider(), fints);
  const executor = new Executor(payments, ha, documents);
  const finance = new FinanceAgent(ha, executor);
  const intake = new IntakeAgent(config, ha, documents, finance, actions);
  const life = new LifeKnowledge(config.dataDir);
  initHiddenAccounts(config.dataDir);
  initCostBudget(config.dataDir);
  initAgentNames(config.dataDir);
  initContractExtras(config.dataDir);
  trackDirectApiCosts();
  intake.life = life;
  const orders = new Orders(config.dataDir);
  actions.orders = orders;
  // Shop-Browser mit Sentinel (alle Shops außer Amazon); nur wenn Chromium im Add-on ist und eingeschaltet
  const shopVault = new ShopVault(config.dataDir);
  const shopBrowser = config.shop_browser && ShopBrowser.available() ? new ShopBrowser(config.dataDir, shopVault, config.shop_browser_max_eur * 100) : undefined;
  actions.shopBrowser = shopBrowser;
  const trips = new Trips(config.dataDir);
  const tax = new TaxFolder(config.dataDir);
  const spending = new Spending(config.dataDir, config.anthropic_api_key, config.light_model);
  const priceWatch = new PriceWatch(config.dataDir);
  intake.tax = tax;
  // Jede neue Mail sofort prüfen (Harvey + Team); Pakete verfolgen
  const parcels = new Parcels(config);
  let masterRef: MasterAgent | undefined;
  const mailWorker = new MailWorker(config, ha, () => masterRef, () => digest, parcels, { orders, trips });
  const communication = new CommunicationAgent(config, async (mail) => {
    hgEvents.emit("mail", mail);
    mailWorker.enqueue(mail);
    return intake.handleMail(mail);
  });
  setInterval(() => {
    const h = Number(new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Berlin", hour: "2-digit", hourCycle: "h23" }).format(new Date()));
    if (h < 7 || h >= 21) return;
    void parcels.poll().then(async (changes) => {
      if (!changes.length) return;
      const users = await listUsers();
      for (const c of changes) {
        const u = users.find((x) => x.id === c.parcel.user_id);
        if (!u) continue;
        if (c.kind === "delivered") digest?.addDone(u.id, c.text);
        else if ((c.kind === "pickup" || c.kind === "problem") && u.notify_service) {
          await ha.notify(u.notify_service, sender("shopping", c.kind === "pickup" ? "Paket abholen" : "Problem mit Paket"), c.text);
        }
      }
    }).catch(() => undefined);
  }, 15 * 60_000);

  // Master-Agent mit acht Fachagenten (auf Anfrage) und Routinen (zeitgesteuert)
  const bring = new BringClient(config);
  const shopping = new ShoppingList(config, ha, bring);
  const positions = new Positions(config.dataDir);
  void syncAvatars(config.dataDir);
  positions.wake = (uid) => apns.requestLocation(uid);
  const alpaca = new AlpacaPaper(() => config.alpaca);
  const intraday = new IntradayEngine(alpaca);
  // Fondsmanager statt Regel-Engine: die alte Intraday-Engine handelt dann nicht
  if (config.trading_mode === "fund") intraday.enabled = false;
  resetTradingMemoryOnce(config.dataDir);
  const fund = new FundManager(config, alpaca);
  const tv = new TvHub(config.dataDir);
  let settingsRef: SettingsStore | undefined;
  const saveSettings = async (patch: Record<string, unknown>) => { await settingsRef?.update(patch); };
  const banking = new BankSync(config, fints);
  executor.banking = banking;
  const base = { shopBrowser, shopVault, life, orders, trips, tax, spending, priceWatch, fund, parcels, config, ha, calendar, paperless, actions, finance, intake, shopping, fritz, pc, positions, tv, alpaca, intraday, saveSettings, proactive, banking };
  const master = new MasterAgent(config, base);
  masterRef = master;
  startLifeWatch(life, ha, () => masterRef);
  startPriceWatch(priceWatch, ha);
  startHouseholdWatch({ life, orders, trips, tax, spending, banking, ha, master: () => masterRef, digest: () => digest, config });
  const routines = new Routines(config, ha, base, fints);
  routines.intraday = intraday;
  // Fehler der Intraday-Engine sofort melden statt still weiterzulaufen
  intraday.onError = (msg) => {
    void listUsers().then((users) => {
      for (const u of users.filter((x) => x.role === "admin" && x.notify_service)) void ha.notify(u.notify_service!, sender("finance", "Intraday-Engine handelt nicht"), msg.slice(0, 300));
    }).catch(() => undefined);
  };
  routines.dbWatch = dbWatch;
  routines.master = master;
  routines.apns = apns;
  routines.alpaca = alpaca;

  ha.onNotificationAction((action, haUserId) => {
    (async () => {
      if (await actions.handleDecision(action, haUserId)) return;
      await finance.handleAction(action, haUserId);
    })().catch((e) => log.error("Freigabe-Verarbeitung fehlgeschlagen", e));
  });

  communication.start();
  const settings = new SettingsStore(config);
  settingsRef = settings;
  // Energie-Sensoren noch nicht gewählt? Selbst suchen (Energie-Dashboard, Gerätenamen).
  if (!Object.values(config.energy).some(Boolean)) {
    detectFromHa(ha).then(async (r) => {
      if (!Object.keys(r.pick).length) return;
      await settings.update({ energy: r.pick });
      log.info(`Energie-Sensoren automatisch gewählt: ${Object.entries(r.pick).map(([k, v]) => `${k}=${v}`).join(", ")}`);
    }).catch((e) => log.warn("Energie-Sensoren nicht erkannt", e));
  }
  settings.onChange(async (changed) => {
    if (changed.includes("mailboxes")) await communication.restart();
    if (changed.includes("icloud_user") || changed.includes("icloud_app_password") || changed.includes("icloud_personal")) apple.reset();
    if (changed.includes("fritzbox")) fritz.reset();
    if (changed.includes("bring")) bring.reset();
  });
  // Selbsttest: meldet sich, wenn etwas still ausfällt (Push, Datenbank, HA, Planer, Banken, Speicher)
  const selfTest = new SelfTest(config.dataDir, ha, { apns: apns.enabled ? apns : undefined, banking, schedulerTick: () => routines.lastTick });
  startServer(config, master, finance, actions, ha, settings, fints, { fritz, pc, positions, bring, tv, calendar, proactive, banking, vault: shopVault, selfTest, spending });
  routines.start();
  selfTest.start();

  log.info(`Hausgeist läuft (Zahlungsmodus: ${payments.name})`);
}

// Ein einzelner Fehler (z. B. eine kurz nicht erreichbare Schnittstelle) darf den Dienst nicht beenden.
process.on("unhandledRejection", (e) => log.error("Unbehandelter Fehler (Dienst läuft weiter)", e));
process.on("uncaughtException", (e) => {
  // Abgebrochene Netzwerkverbindungen (Mailserver, Home Assistant …) sind kein Grund für einen Neustart
  const msg = `${(e as NodeJS.ErrnoException).code ?? ""} ${e.message}`;
  if (/Socket timeout|ETIMEDOUT|ECONNRESET|EPIPE|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|socket hang up|Connection not available|NoConnection/i.test(msg)) {
    log.warn("Netzwerkverbindung abgebrochen (Dienst läuft weiter)", e);
    return;
  }
  log.error("Schwerer Fehler – Neustart durch den Watchdog", e);
  setTimeout(() => process.exit(1), 500);
});

main().catch((e) => {
  log.error("Start fehlgeschlagen", e);
  process.exit(1);
});
