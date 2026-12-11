import UIKit
import UserNotifications

extension Notification.Name {
    /// Tipp auf eine Freigabe-Mitteilung → Freigaben-Tab öffnen.
    static let hgOpenApprovals = Notification.Name("hgOpenApprovals")
    static let hgOpenVoice = Notification.Name("hgOpenVoice")
    /// Startseite → Chat mit Text vorbelegen (object: String, z. B. „Louis, “)
    static let hgPrefillChat = Notification.Name("hgPrefillChat")
    /// Startseite → früheres Gespräch im Chat öffnen (object: Gesprächs-ID)
    static let hgOpenConversation = Notification.Name("hgOpenConversation")
    /// Push angetippt, die zu einem Gespräch gehört (ID liegt in PushRouting)
    static let hgPushConversation = Notification.Name("hgPushConversation")
}

/// Push-Nachrichten direkt vom Hausgeist (statt über die Home-Assistant-App).
final class AppDelegate: NSObject, UIApplicationDelegate, UNUserNotificationCenterDelegate {
    func application(_ application: UIApplication,
                     didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil) -> Bool {
        let center = UNUserNotificationCenter.current()
        center.delegate = self
        // Freigeben/Ablehnen direkt in der Mitteilung – nur mit entsperrtem iPhone.
        let approve = UNNotificationAction(identifier: "APPROVE", title: "Freigeben", options: [.authenticationRequired])
        let reject = UNNotificationAction(identifier: "REJECT", title: "Ablehnen", options: [.destructive, .authenticationRequired])
        // Proaktive Hinweise: Rückmeldung direkt aus der Mitteilung, ohne die App zu öffnen
        let helpful = UNNotificationAction(identifier: "FB_YES", title: "Hilfreich", options: [])
        let notNeeded = UNNotificationAction(identifier: "FB_NO", title: "Nicht nötig", options: [])
        center.setNotificationCategories([
            UNNotificationCategory(identifier: "HG_DECISION", actions: [approve, reject], intentIdentifiers: [], options: []),
            UNNotificationCategory(identifier: "HG_FEEDBACK", actions: [helpful, notNeeded], intentIdentifiers: [], options: []),
        ])
        // Standort-Ereignisse können die App im Hintergrund starten – dann gleich weiter überwachen.
        Task { @MainActor in LocationService.shared.start() }
        return true
    }

    func application(_ application: UIApplication, didRegisterForRemoteNotificationsWithDeviceToken deviceToken: Data) {
        let token = deviceToken.map { String(format: "%02x", $0) }.joined()
        Task { @MainActor in await PushRegistration.upload(token: token) }
    }

    /// Stille Mitteilung vom Hausgeist: kurz vor einem Termin den aktuellen Standort schicken.
    func application(_ application: UIApplication, didReceiveRemoteNotification userInfo: [AnyHashable: Any],
                     fetchCompletionHandler completionHandler: @escaping (UIBackgroundFetchResult) -> Void) {
        guard userInfo["hg"] as? String == "location" else { completionHandler(.noData); return }
        Task { @MainActor in
            let sent = await LocationService.shared.reportNow()
            completionHandler(sent ? .newData : .noData)
        }
    }

    func application(_ application: UIApplication, didFailToRegisterForRemoteNotificationsWithError error: Error) {
        print("Push-Registrierung fehlgeschlagen: \(error.localizedDescription)")
    }

    // Auch im Vordergrund anzeigen
    func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification,
                                withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void) {
        completionHandler([.banner, .list, .sound])
    }

    func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse,
                                withCompletionHandler completionHandler: @escaping () -> Void) {
        let actions = response.notification.request.content.userInfo["hg_actions"] as? [String] ?? []
        let id = response.actionIdentifier
        Task { @MainActor in
            if (id == "FB_YES" || id == "FB_NO") && actions.count == 2 {
                // Still zurückmelden – keine weitere Mitteilung
                _ = try? await APIClient(auth: AuthService()).pushAction(id == "FB_YES" ? actions[0] : actions[1])
            } else if (id == "APPROVE" || id == "REJECT") && actions.count == 2 {
                let action = id == "APPROVE" ? actions[0] : actions[1]
                let message: String
                var url: String?
                do {
                    let r = try await APIClient(auth: AuthService()).pushAction(action)
                    message = r.message
                    url = r.url
                } catch {
                    message = "Konnte nicht ausgeführt werden – bitte in der App prüfen. (\(error.localizedDescription))"
                }
                let content = UNMutableNotificationContent()
                content.title = url != nil ? "Antippen öffnet den Warenkorb" : "Hausgeist"
                content.body = message
                if let url { content.userInfo = ["hg_url": url] }
                try? await UNUserNotificationCenter.current().add(
                    UNNotificationRequest(identifier: UUID().uuidString, content: content, trigger: nil))
            } else if let link = response.notification.request.content.userInfo["hg_url"] as? String, let url = URL(string: link) {
                // Freigegebene Bestellung: vorbereiteten Warenkorb / Produktseite öffnen
                await UIApplication.shared.open(url)
            } else if let conv = response.notification.request.content.userInfo["hg_conversation"] as? String {
                // Gespräch, das der Hausgeist begonnen hat, direkt öffnen
                PushRouting.pendingConversation = conv
                NotificationCenter.default.post(name: .hgPushConversation, object: nil)
            } else if !actions.isEmpty {
                NotificationCenter.default.post(name: .hgOpenApprovals, object: nil)
            }
            completionHandler()
        }
    }
}

@MainActor
enum PushRegistration {
    private static let key = "pushToken"

    static var environment: String {
        #if DEBUG
        return "sandbox"
        #else
        return "production"
        #endif
    }

    /// Erlaubnis einholen und beim System registrieren (bei jedem Start, wie von Apple empfohlen).
    static func requestAndRegister() async {
        guard !AppConfig.isDemo else { return }
        let granted = (try? await UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound, .badge])) ?? false
        guard granted else { return }
        UIApplication.shared.registerForRemoteNotifications()
    }

    static func upload(token: String) async {
        UserDefaults.standard.set(token, forKey: key)
        let auth = AuthService()
        guard auth.isSignedIn, AppConfig.serverURL != nil else { return }
        try? await APIClient(auth: auth).registerDevice(token: token, environment: environment)
    }

    /// Nach dem Eintragen der Serveradresse erneut melden.
    static func uploadStored() async {
        if let t = UserDefaults.standard.string(forKey: key) { await upload(token: t) }
    }

    /// Beim Abmelden: Gerät beim Server austragen.
    static func unregister(auth: AuthService) async {
        guard let t = UserDefaults.standard.string(forKey: key), AppConfig.serverURL != nil else { return }
        try? await APIClient(auth: auth).unregisterDevice(token: t)
    }
}


/// Merkt sich, welches Gespräch eine angetippte Mitteilung öffnen soll – auch wenn die App erst startet.
@MainActor enum PushRouting {
    static var pendingConversation: String?
}
