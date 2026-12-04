import SwiftUI

/// Zustand des Online-Bankings. Gehört der Seite (nicht dem Abschnitt), damit das Bearbeiten-Fenster
/// nicht wieder zugeht, wenn die Liste beim ersten Laden neu aufgebaut wird.
@MainActor @Observable final class BankingModel {
    /// Admin: Produkt-ID, Schalter für echte Überweisungen und gemeinsame Zugänge. Sonst nur eigene Zugänge.
    let admin: Bool
    var banks: [BankLogin]?
    var outdated = false
    var productId = ""
    var live = false
    var bankSync = true
    var editing: BankLogin?
    var adding = false
    var error: String?
    /// Wird nach dem Sichern/Testen aufgerufen, damit die Kontenliste neu lädt.
    var onAccountsChanged: (() async -> Void)?

    init(admin: Bool = true) {
        self.admin = admin
        // Zuletzt geladene Zugänge sofort zeigen
        if admin, let s: AdminSettings = ResponseCache.get("api/admin/settings") {
            banks = s.banks; productId = s.fints_product_id ?? ""; live = s.payment_mode == "fints"; bankSync = s.bank_sync ?? true
        } else if !admin {
            struct R: Decodable { let banks: [BankLogin] }
            banks = ResponseCache.get("api/admin/banks", as: R.self)?.banks
        }
    }

    func load(_ auth: AuthService) async {
        do {
            let api = APIClient(auth: auth)
            if admin {
                let s = try await api.adminSettings()
                productId = s.fints_product_id ?? ""
                live = s.payment_mode == "fints"
                bankSync = s.bank_sync ?? true
                banks = s.banks
                outdated = s.banks == nil
            } else {
                banks = try await api.banks()
            }
            error = nil
        } catch { self.error = error.localizedDescription }
    }

    func isNew(_ b: BankLogin) -> Bool { !(banks ?? []).contains { $0.bank == b.bank } }
}

extension View {
    /// Fenster des Online-Bankings – an der Seite anbringen, nicht im Listenabschnitt.
    func bankingSheets(_ model: BankingModel, auth: AuthService) -> some View {
        @Bindable var m = model
        return self
            .sheet(item: $m.editing) { b in
                BankLoginForm(bank: b, productId: model.productId, isNew: model.isNew(b), admin: model.admin) {
                    await model.load(auth)
                    await model.onAccountsChanged?()
                }
            }
            .sheet(isPresented: $m.adding) {
                BankSearchView { picked in
                    model.adding = false
                    model.editing = BankLogin(bank: "blz_\(picked.blz)", name: picked.name, default_url: picked.url, login: "", url: "", pin_set: false, blz: picked.blz)
                }
            }
    }
}

/// Online-Banking (FinTS): Produkt-ID, Bankzugänge und Schalter für echte Überweisungen.
struct OnlineBankingSection: View {
    @Environment(AuthService.self) private var auth
    @Bindable var model: BankingModel
    @State private var confirmLive = false

    var body: some View {
        Section {
            ErrorBanner(text: model.error)
            if let banks = model.banks {
                if model.admin {
                    LabeledContent("Produkt-ID") {
                        TextField("aus der FinTS-Registrierung", text: $model.productId)
                            .multilineTextAlignment(.trailing)
                            .textInputAutocapitalization(.characters)
                            .autocorrectionDisabled()
                            .onSubmit { Task { await save(SettingsPatch(fints_product_id: model.productId)) } }
                    }
                }
                ForEach(banks) { b in
                    Button { model.editing = b } label: {
                        HStack {
                            Text(b.name).foregroundStyle(.primary)
                            if model.admin && b.personal == true {
                                Image(systemName: "lock").font(.caption).foregroundStyle(.secondary)
                                    .accessibilityLabel("Nur für mich")
                            }
                            Spacer()
                            Text(b.login.isEmpty ? "nicht eingerichtet" : b.login)
                                .font(.callout).foregroundStyle(b.login.isEmpty ? .secondary : .primary)
                            Image(systemName: "chevron.right").font(.caption).foregroundStyle(.tertiary)
                        }
                    }
                    .buttonStyle(.plain)
                }
                Button("Bank hinzufügen", systemImage: "plus") { model.adding = true }
                if model.admin {
                    Toggle("Umsätze automatisch abrufen", isOn: Binding(
                        get: { model.bankSync },
                        set: { on in model.bankSync = on; Task { await save(SettingsPatch(bank_sync: on)) } }))
                    Toggle("Echte Überweisungen", isOn: Binding(
                        get: { model.live },
                        set: { on in
                            if on { confirmLive = true } else { Task { await setLive(false) } }
                        }))
                }
            } else if model.outdated {
                Text("Bitte das Add-on auf Version 0.9.0 aktualisieren.").foregroundStyle(.secondary)
            } else {
                ProgressView()
            }
        } header: {
            Text("Online-Banking (FinTS)")
        } footer: {
            Text(model.admin
                 ? "Jede deutsche Bank mit Online-Banking (FinTS) lässt sich hinzufügen. Nach einem erfolgreichen Test übernimmt der Hausgeist die gefundenen Konten. Zugangsdaten und PIN bleiben auf dem Pi. Freigegeben wird jede Überweisung zusätzlich in der Banking-App der Bank – der Hausgeist sieht nie eine TAN. Solange „Echte Überweisungen“ aus ist, läuft alles im Testmodus."
                 : "Deine Bankzugänge sieht und nutzt nur du. Nach einem erfolgreichen Test übernimmt der Hausgeist deine Konten. Zugangsdaten und PIN bleiben auf dem Pi; jede Überweisung gibst du zusätzlich in der Banking-App frei.")
        }
        .alert("Echte Überweisungen einschalten?", isPresented: $confirmLive) {
            Button("Einschalten", role: .destructive) { Task { await setLive(true) } }
            Button("Abbrechen", role: .cancel) {}
        } message: {
            Text("Freigegebene Rechnungen werden dann wirklich überwiesen. Jede Zahlung musst du zusätzlich in der Banking-App bestätigen.")
        }
    }

    private func save(_ patch: SettingsPatch) async {
        do {
            try await APIClient(auth: auth).saveSettings(patch)
            model.error = nil
        } catch { model.error = error.localizedDescription }
    }

    private func setLive(_ on: Bool) async {
        do {
            try await APIClient(auth: auth).saveSettings(SettingsPatch(payment_mode: on ? "fints" : "dryrun", fints_product_id: model.productId))
            model.live = on
            model.error = nil
        } catch {
            model.live = false
            model.error = error.localizedDescription
        }
    }
}

struct BankLoginForm: View {
    @Environment(AuthService.self) private var auth
    @Environment(\.dismiss) private var dismiss
    let bank: BankLogin
    let productId: String
    var isNew = false
    var admin = true
    var onSaved: () async -> Void

    @State private var login = ""
    @State private var pin = ""
    @State private var url = ""
    @State private var tanMedium = ""
    @State private var busy = false
    @State private var testing = false
    @State private var result: BankTestResult?
    @State private var approvalHint: String?
    @State private var onlyMe = false
    @State private var importNote: String?
    @State private var error: String?

    private var hint: String {
        let n = bank.name.lowercased()
        if n.contains("sparkasse") { return "Anmeldename oder Legitimations-ID aus dem Online-Banking." }
        if n.contains("deutsche bank") { return "Filiale + Kontonummer + Unterkonto (z. B. 3501234567 00) bzw. dein Login-Name." }
        if n.contains("volksbank") || n.contains("raiffeisen") { return "VR-NetKey oder Alias aus dem Online-Banking." }
        if n.contains("comdirect") || n.contains("commerzbank") { return "Teilnehmernummer bzw. Zugangsnummer." }
        return "Der Anmeldename, mit dem du dich im Online-Banking anmeldest."
    }

    private var payload: BankLoginSave {
        BankLoginSave(login: login.trimmingCharacters(in: .whitespaces), pin: pin.isEmpty ? nil : pin,
                      url: url.isEmpty ? nil : url, fints_product_id: productId.isEmpty ? nil : productId,
                      name: bank.name, blz: bank.blz, personal: isNew && admin ? onlyMe : nil,
                      tan_medium: tanMedium.trimmingCharacters(in: .whitespaces))
    }

    var body: some View {
        NavigationStack {
            Form {
                ErrorBanner(text: error)
                Section {
                    TextField("Anmeldename", text: $login)
                        .textInputAutocapitalization(.never).autocorrectionDisabled()
                    SecureField(bank.pin_set ? "PIN (gespeichert)" : "PIN", text: $pin)
                    if isNew && admin {
                        Toggle("Nur für mich", isOn: $onlyMe)
                    }
                } footer: {
                    Text(isNew && admin
                         ? "\(hint) „Nur für mich“: Zugang und Konten sieht nur du, Zahlungen davon gibst nur du frei."
                         : hint)
                }

                Section {
                    Button {
                        Task { await test() }
                    } label: {
                        HStack { Text("Verbindung testen"); if testing { Spacer(); ProgressView() } }
                    }
                    .disabled(testing || login.isEmpty || (pin.isEmpty && !bank.pin_set))
                    if testing {
                        Text(approvalHint ?? "Falls die Bank fragt: Freigabe in der Banking-App bestätigen")
                            .font(.caption)
                            .foregroundStyle(approvalHint == nil ? Color.secondary : Color.accentColor)
                    }
                    if let result {
                        ForEach(result.accounts, id: \.self) { a in
                            VStack(alignment: .leading) {
                                Text(a.name ?? "Konto")
                                Text(a.iban).font(.caption.monospaced()).foregroundStyle(.secondary)
                            }
                        }
                        if !result.tanMethods.isEmpty {
                            LabeledContent("TAN-Verfahren", value: result.tanMethods.joined(separator: ", "))
                        }
                        if let importNote {
                            Label(importNote, systemImage: "checkmark.circle").foregroundStyle(.secondary).font(.callout)
                        }
                    }
                }

                Section {
                    TextField(bank.default_url, text: $url)
                        .textInputAutocapitalization(.never).autocorrectionDisabled().keyboardType(.URL)
                        .font(.callout)
                    TextField("TAN-Medium, z. B. „iPhone von Luca“", text: $tanMedium)
                        .autocorrectionDisabled()
                } header: { Text("Erweitert") } footer: {
                    Text("TAN-Medium: nur nötig, wenn Überweisungen ohne TAN-Anfrage abbrechen. Der Name steht im Online-Banking unter den pushTAN-Verbindungen bzw. TAN-Verfahren.")
                }

                if !isNew {
                    Section {
                        Button("Bankzugang entfernen", role: .destructive) { Task { await remove() } }
                    }
                }
            }
            .hgCanvas()
            .navigationTitle(bank.name)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Abbrechen") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Sichern") { Task { await save() } }
                        .disabled(busy || login.isEmpty || (pin.isEmpty && !bank.pin_set))
                }
            }
            .onAppear {
                login = bank.login
                url = bank.url
                tanMedium = bank.tan_medium ?? ""
            }
        }
    }

    private func test() async {
        testing = true; defer { testing = false }
        do {
            approvalHint = nil
            result = try await APIClient(auth: auth).testBank(bank: bank.bank, payload) {
                approvalHint = "Bitte jetzt in der Banking-App freigeben – ich warte bis zu 10 Minuten"
            }
            approvalHint = nil
            error = nil
            if let n = result?.imported, n > 0 {
                importNote = n == 1 ? "1 Konto übernommen" : "\(n) Konten übernommen"
                await onSaved()
            } else if isNew, let r = result, !r.accounts.isEmpty {
                importNote = "Konten werden beim Sichern übernommen"
            } else if result != nil {
                importNote = "Alle Konten sind schon angelegt"
            }
        } catch {
            approvalHint = nil
            result = nil
            self.error = error.localizedDescription
        }
    }

    private func save() async {
        busy = true; defer { busy = false }
        do {
            let api = APIClient(auth: auth)
            if isNew {
                let key = try await api.createBankLogin(payload)
                // Beim Test gefundene Konten gleich übernehmen
                if let key, let r = result, !r.accounts.isEmpty { _ = try? await api.importBankAccounts(bank: key, r.accounts) }
            } else {
                try await api.saveBankLogin(bank: bank.bank, payload)
                if let r = result, !r.accounts.isEmpty { _ = try? await api.importBankAccounts(bank: bank.bank, r.accounts) }
            }
            await onSaved()
            dismiss()
        } catch { self.error = error.localizedDescription }
    }

    private func remove() async {
        do {
            try await APIClient(auth: auth).deleteBankLogin(bank: bank.bank)
            await onSaved()
            dismiss()
        } catch { self.error = error.localizedDescription }
    }
}


/// Bank suchen: Name, Ort, Bankleitzahl oder einfach die IBAN eintippen.
struct BankSearchView: View {
    @Environment(AuthService.self) private var auth
    @Environment(\.dismiss) private var dismiss
    var onPick: (DirectoryBank) -> Void
    @State private var query = ""
    @State private var results: [DirectoryBank] = []
    @State private var searching = false
    @State private var error: String?

    var body: some View {
        NavigationStack {
            List {
                ErrorBanner(text: error)
                ForEach(results) { b in
                    Button { onPick(b) } label: {
                        VStack(alignment: .leading, spacing: 2) {
                            Text(b.name).foregroundStyle(.primary)
                            Text("\(b.location) · BLZ \(b.blz)").font(.caption).foregroundStyle(.secondary)
                        }
                    }
                }
                if !searching && results.isEmpty && query.count >= 2 {
                    Text("Keine Bank mit Online-Banking-Zugang (FinTS) gefunden").foregroundStyle(.secondary)
                }
            }
            .searchable(text: $query, placement: .navigationBarDrawer(displayMode: .always), prompt: "Name, Ort, Bankleitzahl oder IBAN")
            .task(id: query) {
                guard query.trimmingCharacters(in: .whitespaces).count >= 2 else { results = []; return }
                try? await Task.sleep(for: .milliseconds(300))
                if Task.isCancelled { return }
                searching = true; defer { searching = false }
                do { results = try await APIClient(auth: auth).searchBanks(query); error = nil }
                catch { self.error = error.localizedDescription }
            }
            .hgCanvas()
            .navigationTitle("Bank hinzufügen")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button("Abbrechen") { dismiss() } } }
        }
    }
}
