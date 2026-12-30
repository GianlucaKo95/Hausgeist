import SwiftUI

/// Eigener iCloud-Kalender: nur für mich sichtbar – Termine, Erinnerungen und „Jetzt losfahren“ nur für mich.
struct MyICloudView: View {
    @Environment(AuthService.self) private var auth
    @State private var user = ""
    @State private var password = ""
    @State private var passwordSet = false
    @State private var prefix: String?
    @State private var calendars: [String] = []
    @State private var shared: [String] = []
    @State private var ignored: Set<String> = []
    @State private var loading = true
    @State private var busy = false
    @State private var error: String?
    @State private var confirmRemove = false

    var body: some View {
        Form {
            AgentHeaderSection("family", "Deine eigenen Kalender sehe nur ich, und nur für dich")
            ErrorBanner(text: error)
            Section {
                TextField("Apple-ID (E-Mail)", text: $user)
                    .textContentType(.username)
                    .keyboardType(.emailAddress)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                SecureField(passwordSet ? "App-Passwort (gespeichert)" : "App-spezifisches Passwort", text: $password)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                Button {
                    Task { await save() }
                } label: {
                    HStack {
                        Text(passwordSet ? "Speichern und neu verbinden" : "Verbinden")
                        if busy { Spacer(); ProgressView() }
                    }
                }
                .disabled(busy || user.isEmpty || (password.isEmpty && !passwordSet))
            } footer: {
                Text("Das App-Passwort legst du unter account.apple.com → Anmeldung und Sicherheit → App-spezifische Passwörter an. Es bleibt auf dem Pi.")
            }

            if !calendars.isEmpty {
                Section {
                    ForEach(calendars, id: \.self) { name in
                        Toggle(isOn: Binding(get: { !ignored.contains(name) }, set: { on in
                            if on { ignored.remove(name) } else { ignored.insert(name) }
                            Task { await saveIgnored() }
                        })) {
                            Label(name, systemImage: ignored.contains(name) ? "calendar.badge.minus" : "calendar")
                                .foregroundStyle(ignored.contains(name) ? .secondary : .primary)
                        }
                    }
                } header: {
                    Text("Deine Kalender")
                } footer: {
                    Text("Nur du siehst diese Termine – auch im Chat, im Morgen-Briefing und bei „Jetzt losfahren“. Beim Hausgeist heißen sie „\(prefix ?? "Name: ")…“. Ausgeschaltete Kalender beachtet der Hausgeist gar nicht: keine Termine, Hinweise oder Erinnerungen daraus.")
                }
            }

            if !shared.isEmpty {
                Section {
                    ForEach(shared, id: \.self) { name in
                        Label(name, systemImage: "person.2").foregroundStyle(.secondary)
                    }
                } header: {
                    Text("Schon gemeinsam")
                } footer: {
                    Text("Diese Kalender teilt ihr bereits über den Haushalts-Zugang – der Hausgeist zeigt sie dort einmal für alle und blendet sie hier aus, damit nichts doppelt erscheint.")
                }
            }

            if passwordSet {
                Section {
                    Button("iCloud-Zugang entfernen", role: .destructive) { confirmRemove = true }
                }
            }
        }
        .hgCanvas()
        .navigationTitle("Mein iCloud-Kalender")
        .navigationBarTitleDisplayMode(.inline)
        .overlay { if loading { ProgressView() } }
        .task { await load() }
        .confirmationDialog("iCloud-Zugang entfernen?", isPresented: $confirmRemove, titleVisibility: .visible) {
            Button("Entfernen", role: .destructive) { Task { await remove() } }
        } message: {
            Text("Der Hausgeist sieht deine iCloud-Termine danach nicht mehr.")
        }
    }

    private func load() async {
        defer { loading = false }
        do {
            let r = try await APIClient(auth: auth).myICloud()
            user = r.user
            passwordSet = r.password_set
            prefix = r.prefix
            calendars = r.calendars
            shared = r.shared ?? []
            ignored = Set(r.ignored ?? [])
            error = nil
        } catch { self.error = error.localizedDescription }
    }

    private func save() async {
        busy = true; defer { busy = false }
        do {
            calendars = try await APIClient(auth: auth).saveMyICloud(user: user.trimmingCharacters(in: .whitespaces), password: password)
            password = ""
            passwordSet = true
            error = nil
            await load()
        } catch { self.error = error.localizedDescription }
    }

    private func saveIgnored() async {
        do { try await APIClient(auth: auth).setMyICloudIgnored(Array(ignored).sorted()); error = nil }
        catch { self.error = error.localizedDescription }
    }

    private func remove() async {
        do {
            try await APIClient(auth: auth).deleteMyICloud()
            user = ""; password = ""; passwordSet = false; calendars = []; shared = []; prefix = nil
            error = nil
        } catch { self.error = error.localizedDescription }
    }
}
