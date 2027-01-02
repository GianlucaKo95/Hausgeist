import SwiftUI

/// Hinterlegte Bankzugänge (für Namen und Auswahl) – wird beim Öffnen der Konten geladen.
@MainActor private var knownBanks: [BankLogin] = []

@MainActor private func bankName(_ id: String) -> String {
    if let b = knownBanks.first(where: { $0.bank == id }) { return b.name }
    if id.hasPrefix("blz_") { return "BLZ \(id.dropFirst(4))" }
    return id
}

private func formatIBAN(_ s: String) -> String {
    let clean = s.replacingOccurrences(of: " ", with: "").uppercased()
    return stride(from: 0, to: clean.count, by: 4).map { i -> String in
        let start = clean.index(clean.startIndex, offsetBy: i)
        let end = clean.index(start, offsetBy: min(4, clean.count - i))
        return String(clean[start..<end])
    }.joined(separator: " ")
}

struct AccountsView: View {
    @Environment(AuthService.self) private var auth
    let me: Me?
    private var isAdmin: Bool { me?.role == "admin" }
    @State private var accounts: [BankAccount] = ResponseCache.get("api/admin/accounts") ?? []
    @State private var payees: [Payee] = ResponseCache.get("api/admin/payees") ?? []
    @State private var error: String?
    @State private var editing: BankAccount?
    @State private var creating = false
    @State private var addingPayee = false
    @State private var banking: BankingModel
    @State private var overview: BankOverview? = ResponseCache.get("api/admin/bank/overview")

    init(me: Me?) {
        self.me = me
        _banking = State(initialValue: BankingModel(admin: me?.role == "admin"))
        struct Banks: Decodable { let banks: [BankLogin] }
        if knownBanks.isEmpty, let b = ResponseCache.get("api/admin/banks", as: Banks.self) { knownBanks = b.banks }
    }

    var body: some View {
        List {
            AgentHeaderSection("finance", "Ich rufe Umsätze ab, gleiche Rechnungen ab und überweise nur mit deiner Freigabe")
            ErrorBanner(text: error)
            Section {
                ForEach(accounts) { a in
                    let snap = overview?.accounts.first { $0.account_id == a.id }
                    NavigationLink {
                        if let snap {
                            AccountDetailView(account: snap, upcoming: overview?.upcoming ?? [], onEdit: { editing = a }, onRefreshed: { await loadOverview() })
                        } else {
                            AccountForm(account: a, meId: me?.id, isAdmin: isAdmin) { await load() }
                        }
                    } label: {
                        HStack {
                            VStack(alignment: .leading, spacing: 2) {
                                HStack {
                                    Text(a.label).foregroundStyle(.primary)
                                    if isAdmin && a.holder_id != nil {
                                        Image(systemName: "lock").font(.caption).foregroundStyle(.secondary).accessibilityLabel("Nur für mich")
                                    }
                                    if a.hidden != true && a.auto_sync == false { Text("Manuell").font(.caption2.weight(.medium)).foregroundStyle(.secondary).padding(.horizontal, 6).padding(.vertical, 2).background(Color(.tertiarySystemFill), in: RoundedRectangle(cornerRadius: 4)) }
                                    if a.hidden == true { Text("Ausgeblendet").font(.caption2.weight(.medium)).foregroundStyle(.secondary).padding(.horizontal, 6).padding(.vertical, 2).background(Color(.tertiarySystemFill), in: RoundedRectangle(cornerRadius: 4)) }
                                    if a.is_default { Text("Standard").font(.caption2.weight(.medium)).foregroundStyle(.secondary).padding(.horizontal, 6).padding(.vertical, 2).background(Color(.tertiarySystemFill), in: RoundedRectangle(cornerRadius: 4)) }
                                }
                                Text("\(bankName(a.bank)) · \(formatIBAN(a.iban))").font(.caption).foregroundStyle(.secondary)
                            }
                            Spacer()
                            if let c = snap?.balance_cents {
                                Text(euro(c)).monospacedDigit().foregroundStyle(c < 0 ? Color.red : Color.primary)
                            } else if snap?.status == "freigabe" {
                                Image(systemName: "exclamationmark.circle").foregroundStyle(.orange).accessibilityLabel("Freigabe nötig")
                            }
                        }
                    }
                    .swipeActions { Button("Bearbeiten") { editing = a }.tint(.accentColor) }
                }
                Button("Konto hinzufügen", systemImage: "plus") { creating = true }
            } header: {
                Text(isAdmin ? "Eigene Konten" : "Meine Konten")
            } footer: {
                Text(isAdmin
                     ? "Aus diesen Konten schlägt der Hausgeist das passende Zahlerkonto vor. Mit Schloss: nur für dich sichtbar, Zahlungen davon gibst nur du frei. Antippen zeigt die Umsätze."
                     : "Nur du siehst diese Konten. Zahlungen davon gibst nur du frei. Antippen zeigt die Umsätze.")
            }

            // Gemeinsame Konten, die man sehen, aber nicht verwalten kann (Nicht-Admins)
            let shared = (overview?.accounts ?? []).filter { o in !accounts.contains { $0.id == o.account_id } }
            if !shared.isEmpty {
                Section("Gemeinsame Konten") {
                    ForEach(shared) { o in
                        NavigationLink {
                            AccountDetailView(account: o, upcoming: overview?.upcoming ?? [], onRefreshed: { await loadOverview() })
                        } label: {
                            HStack {
                                Text(o.label)
                                Spacer()
                                if let c = o.balance_cents { Text(euro(c)).monospacedDigit() }
                            }
                        }
                    }
                }
            }

            if let overview, !overview.recurring.isEmpty {
                Section {
                    NavigationLink {
                        SpendingView()
                    } label: {
                        Text("Ausgaben nach Kategorien")
                    }
                    NavigationLink {
                        RecurringPaymentsView(items: overview.recurring)
                    } label: {
                        LabeledContent("Regelmäßige Zahlungen", value: "\(overview.recurring.count)")
                    }
                } footer: {
                    Text("Der Hausgeist liest Kontostände und Umsätze zweimal täglich (nur lesend) und meldet sich bei doppelten Abbuchungen, Preiserhöhungen, fehlenden Zahlungen oder wenn das Geld für anstehende Abbuchungen knapp wird.")
                }
            }

            OnlineBankingSection(model: banking)

            if isAdmin {
            Section {
                ForEach(payees) { p in
                    VStack(alignment: .leading, spacing: 2) {
                        Text(p.name)
                        ForEach(p.ibans, id: \.self) { Text(formatIBAN($0)).font(.caption).foregroundStyle(.secondary) }
                    }
                }
                .onDelete { idx in
                    let ids = idx.map { payees[$0].id }
                    Task { for id in ids { try? await APIClient(auth: auth).deletePayee(id: id) }; await load() }
                }
                Button("Empfänger hinzufügen", systemImage: "plus") { addingPayee = true }
            } header: {
                Text("Geprüfte Zahlungsempfänger")
            } footer: {
                Text("Rechnungen an diese IBANs gelten als bekannt. Neue oder geänderte IBANs gibt immer nur der Admin frei.")
            }
            }
        }
        .hgCanvas()
        .navigationTitle(isAdmin ? "Konten & Empfänger" : "Meine Konten")
        .task {
            banking.onAccountsChanged = { await load(); await loadOverview() }
            async let a: Void = load(); async let b: Void = banking.load(auth); async let c: Void = loadOverview()
            _ = await (a, b, c)
        }
        .refreshable { await load(); await banking.load(auth); await loadOverview() }
        .bankingSheets(banking, auth: auth)
        .sheet(item: $editing) { a in AccountForm(account: a, meId: me?.id, isAdmin: isAdmin) { await load() } }
        .sheet(isPresented: $creating) { AccountForm(account: nil, meId: me?.id, isAdmin: isAdmin) { await load() } }
        .sheet(isPresented: $addingPayee) { PayeeForm(accounts: accounts) { await load() } }
    }

    private func loadOverview() async {
        overview = try? await APIClient(auth: auth).bankOverview()
    }

    private func load() async {
        let api = APIClient(auth: auth)
        do {
            knownBanks = (try? await api.banks()) ?? knownBanks
            accounts = try await api.accounts()
            if isAdmin { payees = try await api.payees() }
            error = nil
        } catch { self.error = error.localizedDescription }
    }
}

struct AccountForm: View {
    @Environment(AuthService.self) private var auth
    @Environment(\.dismiss) private var dismiss
    let account: BankAccount?
    let meId: String?
    let isAdmin: Bool
    var onSaved: () async -> Void

    @State private var label = ""
    @State private var bank = ""
    @State private var iban = ""
    @State private var onlyMe = false
    @State private var matchNames = ""
    @State private var isDefault = false
    @State private var hidden = false
    @State private var autoSync = true
    @State private var error: String?
    @State private var busy = false

    var body: some View {
        NavigationStack {
            Form {
                ErrorBanner(text: error)
                Section {
                    TextField("Bezeichnung, z. B. Sparkasse Giro", text: $label)
                    Picker("Bankzugang", selection: $bank) {
                        Text("Automatisch (aus der IBAN)").tag("")
                        ForEach(knownBanks) { Text($0.name).tag($0.bank) }
                        if !bank.isEmpty && !knownBanks.contains(where: { $0.bank == bank }) { Text(bankName(bank)).tag(bank) }
                    }
                    TextField("IBAN", text: $iban).textInputAutocapitalization(.characters).autocorrectionDisabled()
                    if isAdmin {
                        Toggle("Nur für mich", isOn: $onlyMe)
                        Toggle(onlyMe || !isAdmin ? "Mein Standardkonto" : "Standardkonto (gemeinsam)", isOn: $isDefault)
                    }
                } footer: {
                    if isAdmin {
                        Text(onlyMe ? "Nur du siehst das Konto, und nur du gibst Zahlungen davon frei." : "Gemeinsames Konto: alle Erwachsenen sehen es, Freigaben nach den üblichen Regeln.")
                    }
                }
                Section {
                    Toggle("Vom Hausgeist ignorieren", isOn: $hidden)
                } footer: {
                    Text("Das Konto bleibt bei der Bank, aber der Hausgeist nutzt es nicht: keine Überweisungen davon, keine Umsätze und kein Kontostand.")
                }
                if !hidden {
                    Section {
                        Toggle("Automatisch aktualisieren", isOn: $autoSync)
                    } footer: {
                        Text(autoSync ? "Umsätze und Kontostand werden mehrmals täglich im Hintergrund abgerufen." : "Kein Abruf im Hintergrund. Aktualisiert wird nur, wenn du „Jetzt aktualisieren“ tippst oder den Hausgeist darum bittest – praktisch, wenn die Bank jedes Mal eine Freigabe in der Banking-App will.")
                    }
                }
                Section {
                    TextField("z. B. KoeVen GbR, Köhni", text: $matchNames)
                } header: {
                    Text("Bezahlt Rechnungen an")
                } footer: {
                    Text("Namen durch Komma trennen. Steht einer davon als Rechnungsempfänger auf der Rechnung, wird dieses Konto vorgeschlagen.")
                }
                if let account {
                    Section { Button("Konto entfernen", role: .destructive) { Task { await delete(account) } } }
                }
            }
            .hgCanvas()
            .navigationTitle(account?.label ?? "Neues Konto")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Abbrechen") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Sichern") { Task { await save() } }.disabled(busy || label.isEmpty || iban.isEmpty)
                }
            }
            .onAppear {
                if let a = account {
                    label = a.label; bank = a.bank; iban = formatIBAN(a.iban); onlyMe = a.holder_id != nil
                    matchNames = a.match_names.joined(separator: ", "); isDefault = a.is_default; hidden = a.hidden ?? false; autoSync = a.auto_sync ?? true
                }
            }
        }
    }

    private func save() async {
        busy = true; defer { busy = false }
        let names = matchNames.split(separator: ",").map { $0.trimmingCharacters(in: .whitespaces) }.filter { !$0.isEmpty }
        do {
            try await APIClient(auth: auth).saveAccount(id: account?.id, BankAccountSave(
                label: label, bank: bank, iban: iban, holder_id: (!isAdmin || onlyMe) ? meId : nil, match_names: names, is_default: isDefault && !hidden, hidden: hidden, auto_sync: autoSync))
            await onSaved()
            dismiss()
        } catch { self.error = error.localizedDescription }
    }

    private func delete(_ a: BankAccount) async {
        do {
            try await APIClient(auth: auth).deleteAccount(id: a.id)
            await onSaved()
            dismiss()
        } catch { self.error = error.localizedDescription }
    }
}

struct PayeeForm: View {
    @Environment(AuthService.self) private var auth
    @Environment(\.dismiss) private var dismiss
    let accounts: [BankAccount]
    var onSaved: () async -> Void

    @State private var name = ""
    @State private var iban = ""
    @State private var account = ""
    @State private var error: String?

    var body: some View {
        NavigationStack {
            Form {
                ErrorBanner(text: error)
                Section {
                    TextField("Name, z. B. Stadtwerke Duisburg", text: $name)
                    TextField("IBAN", text: $iban).textInputAutocapitalization(.characters).autocorrectionDisabled()
                    Picker("Bezahlen von", selection: $account) {
                        Text("automatisch").tag("")
                        ForEach(accounts) { Text($0.label).tag($0.id) }
                    }
                } footer: {
                    Text("Nur IBANs eintragen, die du selbst geprüft hast – z. B. vom Vertrag oder aus dem Kundenportal.")
                }
            }
            .hgCanvas()
            .navigationTitle("Neuer Empfänger")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Abbrechen") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Sichern") {
                        Task {
                            do {
                                try await APIClient(auth: auth).savePayee(PayeeSave(name: name, iban: iban, default_account_id: account.isEmpty ? nil : account))
                                await onSaved()
                                dismiss()
                            } catch { self.error = error.localizedDescription }
                        }
                    }
                    .disabled(name.isEmpty || iban.isEmpty)
                }
            }
        }
    }
}
