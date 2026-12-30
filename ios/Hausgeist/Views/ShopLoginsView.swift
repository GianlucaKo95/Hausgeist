import SwiftUI

/// Shop-Zugänge für den Shop-Browser (Katrina bestellt selbst, außer bei Amazon).
/// Das Passwort geht nur zum Hausgeist und wird dort verschlüsselt – Katrina sieht es nie.
struct ShopLoginsView: View {
    @Environment(AuthService.self) private var auth
    @State private var logins: [Login] = []
    @State private var adding = false
    @State private var error: String?

    struct Login: Decodable, Hashable { let domain: String; let username: String }

    var body: some View {
        List {
            AgentHeaderSection("shopping", "Mit diesen Zugängen bestelle, buche und kündige ich selbst – Passwörter sehe ich nie")
            Section {
                if logins.isEmpty {
                    Text("Noch keine Zugänge hinterlegt").foregroundStyle(.secondary)
                }
                ForEach(logins, id: \.domain) { l in
                    VStack(alignment: .leading, spacing: 2) {
                        Text(l.domain).font(.body)
                        Text(l.username).font(HG.caption).foregroundStyle(.secondary)
                    }
                    .swipeActions {
                        Button("Löschen", role: .destructive) { Task { await remove(l) } }
                    }
                }
                Button("Zugang hinzufügen", systemImage: "plus") { adding = true }
            } footer: {
                Text("Mit einem Zugang erledigen die Agenten Dinge auf der Website selbst: bestellen, buchen, Formulare ausfüllen, kündigen, Termine vereinbaren. Verbindliche Knöpfe wie Kaufen, Absenden oder Kündigen drückt der Hausgeist erst nach deiner Freigabe, bei Käufen nur, wenn der Betrag passt. Das Passwort wird verschlüsselt gespeichert und vom Browser direkt eingesetzt, die Agenten sehen es nie. Zahlungsdaten gibt der Hausgeist nie ein. Bei PayPal, einem Bestätigungscode oder einer Sicherheitsprüfung übernimmst du. Amazon ist ausgenommen.")
            }
            if let error { Section { Text(error).foregroundStyle(.red) } }
        }
        .navigationTitle("Zugänge für Websites")
        .task { await load() }
        .sheet(isPresented: $adding) { AddShopLogin { await load() } }
    }

    private func load() async {
        struct R: Decodable { let logins: [Login] }
        do { logins = (try await APIClient(auth: auth).request("api/shop-logins") as R).logins; error = nil }
        catch { self.error = error.localizedDescription }
    }

    private func remove(_ l: Login) async {
        struct R: Decodable { let ok: Bool }
        _ = try? await APIClient(auth: auth).request("api/shop-logins/\(l.domain)", method: "DELETE") as R
        await load()
    }
}

private struct AddShopLogin: View {
    @Environment(AuthService.self) private var auth
    @Environment(\.dismiss) private var dismiss
    let done: () async -> Void
    @State private var domain = ""
    @State private var username = ""
    @State private var password = ""
    @State private var error: String?
    @State private var saving = false

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    TextField("Website, z. B. otto.de", text: $domain)
                        .keyboardType(.URL).textInputAutocapitalization(.never).autocorrectionDisabled()
                    TextField("E-Mail oder Benutzername", text: $username)
                        .textContentType(.username).textInputAutocapitalization(.never).autocorrectionDisabled()
                    SecureField("Passwort", text: $password).textContentType(.password)
                }
                if let error { Section { Text(error).foregroundStyle(.red) } }
            }
            .navigationTitle("Zugang hinzufügen")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Abbrechen") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Sichern") { Task { await save() } }
                        .disabled(saving || domain.isEmpty || username.isEmpty || password.isEmpty)
                }
            }
        }
    }

    private func save() async {
        saving = true
        defer { saving = false }
        struct Body: Encodable { let domain: String; let username: String; let password: String }
        struct R: Decodable { let ok: Bool }
        do {
            _ = try await APIClient(auth: auth).request("api/shop-logins", method: "PUT", body: Body(domain: domain, username: username, password: password)) as R
            password = ""
            await done()
            dismiss()
        } catch { self.error = error.localizedDescription }
    }
}
