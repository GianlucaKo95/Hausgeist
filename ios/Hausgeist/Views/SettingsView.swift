import SwiftUI

struct SettingsView: View {
    @Environment(AuthService.self) private var auth
    let me: Me?
    var onConnected: (Me) -> Void = { _ in }

    @State private var server = AppConfig.serverURL?.absoluteString ?? ""
    @State private var status: String?
    @State private var checking = false
    @AppStorage("speakReplies") private var speakReplies = false
    @AppStorage(LocationService.enabledKey) private var shareLocation = false
    /// Nur für Screenshots im Demo-Modus: direkt eine Verwaltungsseite öffnen.
    @State private var demoScreen: String? = AppConfig.isDemo ? AppConfig.launchArg("-admin") : nil

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    // Profil: wer ist angemeldet
                    HStack(spacing: HG.s12) {
                        let name = me?.name ?? auth.session?.email ?? "—"
                        Text(String(name.prefix(1)).uppercased())
                            .font(.system(size: 20, weight: .semibold, design: .rounded))
                            .foregroundStyle(.white)
                            .frame(width: 48, height: 48)
                            .background(HGColor.night.gradient, in: Circle())
                        VStack(alignment: .leading, spacing: 2) {
                            Text(name).font(HG.title)
                            if let role = me?.role { Text(roleName(role)).font(HG.caption).foregroundStyle(.secondary) }
                        }
                    }
                    .padding(.vertical, HG.s4)
                    if let host = AppConfig.serverURL?.host() {
                        NavigationLink {
                            Form { serverSection }
                                .navigationTitle("Server")
                                .navigationBarTitleDisplayMode(.inline)
                        } label: {
                            LabeledContent("Server", value: host)
                        }
                    }
                }
                if AppConfig.serverURL == nil { serverSection }
                AdminSection(me: me)
                Section {
                    NavigationLink { MemoriesView() } label: {
                        HGIconLabel(title: "Was der Hausgeist über mich weiß", symbol: "brain", color: Persona.harvey.color)
                    }
                    if me?.role != "child" {
                        NavigationLink { ShopLoginsView() } label: {
                            HGIconLabel(title: "Zugänge für Websites", symbol: "key.fill", color: Persona.key("shopping").color)
                        }
                    }
                    Toggle(isOn: $shareLocation) {
                        HGIconLabel(title: "Standort für Erinnerungen", symbol: "location.fill", color: Persona.key("family").color)
                    }
                    .onChange(of: shareLocation) {
                        if shareLocation { LocationService.shared.start() } else { LocationService.shared.stop() }
                    }
                    Toggle(isOn: $speakReplies) {
                        HGIconLabel(title: "Antworten im Chat vorlesen", symbol: "speaker.wave.2.fill", color: .gray)
                    }
                } header: {
                    Text("Für mich")
                } footer: {
                    Text("Den Standort braucht der Hausgeist für Erinnerungen beim Verlassen oder Ankommen und für „Jetzt losfahren“. Bitte „Immer“ erlauben. Gespeichert wird nur der letzte Standort, auf dem Pi. Im Sprachchat liest er immer vor, mit Siri: „Hey Siri, frag Hausgeist“.")
                }
                Section {
                    Button("Abmelden", role: .destructive) {
                        Task {
                            await PushRegistration.unregister(auth: auth)
                            await auth.signOut()
                        }
                    }
                }
            }
            .hgCanvas()
            .navigationTitle("Einstellungen")
            .navigationDestination(item: $demoScreen) { screen in
                switch screen {
                case "people": PeopleView()
                case "calendars": CalendarsAdminView()
                case "accounts": AccountsView(me: me)
                case "smarthome": SmartHomeView()
                case "routines": RoutinesView()
                case "bring": BringView()
                case "network": NetworkPcView()
                default: MailboxesView(me: me ?? Me(id: "u1", name: "Gianluca", role: "admin"))
                }
            }
        }
    }

    @ViewBuilder private var serverSection: some View {
        Section {
            TextField("https://homegeist.heimdns.de", text: $server)
                .keyboardType(.URL)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
            Button {
                Task { await saveAndCheck() }
            } label: {
                if checking { ProgressView() } else { Text("Speichern und testen") }
            }
            if let status { Text(status).font(.footnote).foregroundStyle(.secondary) }
        } header: {
            Text("Server")
        } footer: {
            Text("Adresse des Hausgeists, z. B. https://homegeist.heimdns.de oder die Tailscale-Adresse mit Port 8099")
        }
    }

    private func roleName(_ r: String) -> String {
        switch r {
        case "admin": return "Admin"
        case "adult": return "Erwachsen"
        case "child": return "Kind"
        default: return r
        }
    }

    private func saveAndCheck() async {
        let trimmed = server.trimmingCharacters(in: .whitespaces)
        guard let url = URL(string: trimmed), url.scheme != nil, url.host() != nil else {
            status = "Ungültige Adresse"
            return
        }
        AppConfig.serverURL = url
        checking = true
        defer { checking = false }
        do {
            let me = try await APIClient(auth: auth).me()
            status = "Verbunden als \(me.name)"
            onConnected(me)
            await PushRegistration.uploadStored()
        } catch {
            status = error.localizedDescription
        }
    }
}
