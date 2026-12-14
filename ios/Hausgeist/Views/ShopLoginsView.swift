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
            Section {
                if logins.isEmpty {
                    Text("Noch keine Shops hinterlegt").foregroundStyle(.secondary)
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
                Button("Shop hinzufügen", systemImage: "plus") { adding = true }
            } footer: {
                Text("Mit einem Zugang bestellt Katrina nach deiner Freigabe selbst: Sie legt den Warenkorb an und geht bis zur Bestellübersicht. Den Kauf-Knopf drückt der Hausgeist erst nach deiner Freigabe und nur, wenn der Betrag passt. Bezahlt wird mit der Zahlart, die in deinem Shop-Konto hinterlegt ist. Zahlungsdaten gibt der Hausgeist nie ein. Fragt der Shop nach PayPal, einem Code oder einer Sicherheitsprüfung, übernimmst du. Amazon ist ausgenommen.")
            }
            if let error { Section { Text(error).foregroundStyle(.red) } }
        }
        .navigationTitle("Shop-Zugänge")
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
                    TextField("Shop, z. B. otto.de", text: $domain)
                        .keyboardType(.URL).textInputAutocapitalization(.never).autocorrectionDisabled()
                    TextField("E-Mail oder Benutzername", text: $username)
                        .textContentType(.username).textInputAutocapitalization(.never).autocorrectionDisabled()
                    SecureField("Passwort", text: $password).textContentType(.password)
                }
                if let error { Section { Text(error).foregroundStyle(.red) } }
            }
            .navigationTitle("Shop hinzufügen")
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
