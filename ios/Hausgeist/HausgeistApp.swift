import SwiftUI
import Combine

@main
struct HausgeistApp: App {
    @UIApplicationDelegateAdaptor(AppDelegate.self) private var appDelegate
    @State private var auth = AuthService()

    var body: some Scene {
        WindowGroup {
            Group {
                if auth.isSignedIn {
                    RootView()
                } else {
                    LoginView()
                }
            }
            .environment(auth)
        }
    }
}

struct RootView: View {
    @Environment(AuthService.self) private var auth
    @State private var me: Me?
    @State private var openApprovals = 0
    @State private var tab = AppConfig.initialTab

    var body: some View {
        TabView(selection: $tab) {
            HomeView(me: me,
                     onVoice: { openChat(then: .hgOpenVoice) },
                     onChat: { tab = "chat" },
                     onApprovals: { tab = "approvals" },
                     onConversation: { id in openChat(then: .hgOpenConversation, object: id) })
                .tabItem { Label("Zuhause", systemImage: "house") }
                .tag("home")
            ChatView(me: me)
                .tabItem { Label("Chat", systemImage: "bubble.left.and.bubble.right") }
                .tag("chat")
            if me?.role != "child" {
                ApprovalsView(onCount: { openApprovals = $0 })
                    .tabItem { Label("Freigaben", systemImage: "checkmark.shield") }
                    .badge(openApprovals)
                    .tag("approvals")
            }
            SettingsView(me: me, onConnected: { me = $0 })
                .tabItem { Label("Einstellungen", systemImage: "gearshape") }
                .tag("settings")
        }
        .task {
            await loadMe()
            await PushRegistration.requestAndRegister()
        }
        .onReceive(NotificationCenter.default.publisher(for: .hgOpenApprovals)) { _ in
            tab = "approvals"
        }
        // Widget „Mit Hausgeist sprechen“
        .onOpenURL { url in
            guard url.scheme == "hausgeist", url.host == "voice" else { return }
            openChat(then: .hgOpenVoice)
        }
        .onReceive(NotificationCenter.default.publisher(for: .hgPushConversation)) { _ in openPendingConversation() }
        .onAppear { openPendingConversation() }
    }

    @MainActor private func openPendingConversation() {
        // Nicht hier verbrauchen: Ist der Chat noch nicht geladen, holt er sich das Gespräch beim Start selbst
        guard let id = PushRouting.pendingConversation else { return }
        Task { @MainActor in
            // Beim Kaltstart kurz warten, bis der Chat bereit ist
            try? await Task.sleep(for: .milliseconds(500))
            openChat(then: .hgOpenConversation, object: id)
        }
    }

    /// Zum Chat wechseln und ihm danach etwas sagen (Sprachchat öffnen, Gespräch laden).
    private func openChat(then name: Notification.Name, object: Any? = nil) {
        tab = "chat"
        Task { @MainActor in
            try? await Task.sleep(for: .milliseconds(300))
            NotificationCenter.default.post(name: name, object: object)
        }
    }

    private func loadMe() async {
        guard AppConfig.serverURL != nil || AppConfig.isDemo else { return }
        me = try? await APIClient(auth: auth).me()
    }
}
