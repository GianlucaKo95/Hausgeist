import SwiftUI

// MARK: - Modelle

struct ContractPayment: Decodable, Hashable {
    let key: String
    let name: String
    let amount_cents: Int
    let interval: String
    let last_date: String?
    let next_date: String?
    let account: String?
}

struct Contract: Decodable, Identifiable, Hashable {
    let id: String
    let kind: String?
    let title: String
    let provider: String
    let monthly_cents: Int?
    let start_date: String?
    let end_date: String?
    let notice_period_days: Int?
    let auto_renew_months: Int?
    let interest_rate: Double?
    let loan_cents: Int?
    let remaining_cents: Int?
    let remaining_at: String?
    let recurring_key: String?
    let auto_matched: Bool?
    let payment: ContractPayment?
    let notice_deadline: String?
    var isLoan: Bool { kind == "kredit" }
}

struct ContractSuggestion: Decodable, Identifiable, Hashable {
    var id: String { key }
    let key: String
    let name: String
    let amount_cents: Int
    let interval: String
    let monthly_cents: Int
    let last_date: String?
    let next_date: String?
    let account: String?
}

private struct ContractOK: Decodable { let ok: Bool }

struct ContractsResponse: Decodable {
    let contracts: [Contract]
    let suggestions: [ContractSuggestion]
}

struct ContractSave: Encodable {
    var kind: String
    var title: String
    var provider: String
    var monthly_cents: Int?
    var start_date: String?
    var end_date: String?
    var notice_period_days: Int?
    var auto_renew_months: Int?
    var interest_rate: Double?
    var loan_cents: Int?
    var remaining_cents: Int?
    /// nil im JSON = keine Zahlung; Feld fehlt = Louis ordnet zu
    var recurring_key: String??

    func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: K.self)
        try c.encode(kind, forKey: .kind); try c.encode(title, forKey: .title); try c.encode(provider, forKey: .provider)
        try c.encode(monthly_cents, forKey: .monthly_cents); try c.encode(start_date, forKey: .start_date); try c.encode(end_date, forKey: .end_date)
        try c.encode(notice_period_days, forKey: .notice_period_days); try c.encode(auto_renew_months, forKey: .auto_renew_months)
        try c.encode(interest_rate, forKey: .interest_rate); try c.encode(loan_cents, forKey: .loan_cents); try c.encode(remaining_cents, forKey: .remaining_cents)
        if let r = recurring_key { try c.encode(r, forKey: .recurring_key) }
    }
    enum K: String, CodingKey { case kind, title, provider, monthly_cents, start_date, end_date, notice_period_days, auto_renew_months, interest_rate, loan_cents, remaining_cents, recurring_key }
}

extension APIClient {
    func contracts() async throws -> ContractsResponse {
        if AppConfig.isDemo { return ContractsResponse(contracts: [], suggestions: []) }
        return try await request("api/admin/contracts")
    }
    func saveContract(id: String?, _ c: ContractSave) async throws {
        if AppConfig.isDemo { return }
        let _: ContractOK = try await request(id.map { "api/admin/contracts/\($0)" } ?? "api/admin/contracts", method: id == nil ? "POST" : "PUT", body: c)
    }
    func deleteContract(id: String) async throws {
        if AppConfig.isDemo { return }
        let _: ContractOK = try await request("api/admin/contracts/\(id)", method: "DELETE")
    }
}

private func euro(_ cents: Int?) -> String {
    guard let cents else { return "–" }
    return (Double(cents) / 100).formatted(.currency(code: "EUR").locale(Locale(identifier: "de_DE")))
}
private func dateDE(_ iso: String?) -> String? {
    guard let iso, iso.count >= 10 else { return nil }
    let p = iso.prefix(10).split(separator: "-")
    return p.count == 3 ? "\(p[2]).\(p[1]).\(p[0])" : nil
}

// MARK: - Liste

/// Verträge und Kredite: selbst anlegen, Louis ordnet regelmäßige Zahlungen zu oder schlägt neue vor.
struct ContractsView: View {
    @Environment(AuthService.self) private var auth
    @State private var data: ContractsResponse?
    @State private var error: String?
    @State private var editing: Contract?
    @State private var creating: ContractSuggestion?
    @State private var creatingBlank = false

    var body: some View {
        List {
            AgentHeaderSection("finance", "Ich ordne Abbuchungen den Verträgen zu und erinnere rechtzeitig an Kündigungsfristen")
            ErrorBanner(text: error)
            if let d = data {
                let loans = d.contracts.filter(\.isLoan)
                let contracts = d.contracts.filter { !$0.isLoan }
                Section("Verträge") {
                    if contracts.isEmpty { Text("Noch keine Verträge.").foregroundStyle(.secondary) }
                    ForEach(contracts) { c in Button { editing = c } label: { ContractRow(c: c) } }
                }
                if !loans.isEmpty {
                    Section("Kredite") {
                        ForEach(loans) { c in Button { editing = c } label: { ContractRow(c: c) } }
                    }
                }
                if !d.suggestions.isEmpty {
                    Section {
                        ForEach(d.suggestions) { s in
                            Button { creating = s } label: {
                                HStack {
                                    VStack(alignment: .leading, spacing: 2) {
                                        Text(s.name).foregroundStyle(.primary)
                                        Text("\(euro(s.amount_cents)) \(s.interval)\(s.account.map { " · \($0)" } ?? "")").font(.caption).foregroundStyle(.secondary)
                                    }
                                    Spacer()
                                    Image(systemName: "plus.circle").foregroundStyle(.tint)
                                }
                            }
                        }
                    } header: {
                        Text("Vorschläge von Louis")
                    } footer: {
                        Text("Regelmäßige Abbuchungen ohne Vertrag. Antippen, um daraus einen Vertrag oder Kredit zu machen.")
                    }
                }
            } else if error == nil {
                ProgressView()
            }
        }
        .navigationTitle("Verträge und Kredite")
        .toolbar { ToolbarItem(placement: .primaryAction) { Button { creatingBlank = true } label: { Image(systemName: "plus") } } }
        .task { await load() }
        .refreshable { await load() }
        .sheet(item: $editing) { c in NavigationStack { ContractForm(contract: c, suggestion: nil, payments: payments(for: c)) { await load() } } }
        .sheet(item: $creating) { s in NavigationStack { ContractForm(contract: nil, suggestion: s, payments: payments(for: nil)) { await load() } } }
        .sheet(isPresented: $creatingBlank) { NavigationStack { ContractForm(contract: nil, suggestion: nil, payments: payments(for: nil)) { await load() } } }
    }

    /// Wählbare Zahlungen: freie Vorschläge plus die schon zugeordnete.
    private func payments(for c: Contract?) -> [ContractSuggestion] {
        var list = data?.suggestions ?? []
        if let p = c?.payment {
            list.insert(ContractSuggestion(key: p.key, name: p.name, amount_cents: p.amount_cents, interval: p.interval, monthly_cents: p.amount_cents, last_date: p.last_date, next_date: p.next_date, account: p.account), at: 0)
        }
        return list
    }

    private func load() async {
        do { data = try await APIClient(auth: auth).contracts(); error = nil }
        catch { self.error = error.localizedDescription }
    }
}

private struct ContractRow: View {
    let c: Contract
    var body: some View {
        VStack(alignment: .leading, spacing: 3) {
            HStack {
                Text(c.title).foregroundStyle(.primary)
                Spacer()
                Text(euro(c.monthly_cents ?? c.payment?.amount_cents)).foregroundStyle(.secondary)
            }
            Text(details).font(.caption).foregroundStyle(.secondary)
            if let p = c.payment {
                Label("\(p.name) · \(euro(p.amount_cents)) \(p.interval)\(c.auto_matched == true ? " · von Louis zugeordnet" : "")", systemImage: "arrow.triangle.2.circlepath")
                    .font(.caption2).foregroundStyle(.secondary)
            } else {
                Label("Keine regelmäßige Zahlung zugeordnet", systemImage: "questionmark.circle").font(.caption2).foregroundStyle(.orange)
            }
        }
    }
    private var details: String {
        var parts = [c.provider]
        if c.isLoan {
            if let z = c.interest_rate { parts.append("\(z.formatted(.number.precision(.fractionLength(0...2)))) % Zins") }
            if let r = c.remaining_cents { parts.append("Rest \(euro(r))") }
            if let e = dateDE(c.end_date) { parts.append("bis \(e)") }
        } else {
            if let e = dateDE(c.end_date) { parts.append("Laufzeit bis \(e)") }
            if let k = dateDE(c.notice_deadline) { parts.append("kündigen bis \(k)") }
        }
        return parts.joined(separator: " · ")
    }
}

// MARK: - Formular

private struct ContractForm: View {
    @Environment(AuthService.self) private var auth
    @Environment(\.dismiss) private var dismiss
    let contract: Contract?
    let suggestion: ContractSuggestion?
    let payments: [ContractSuggestion]
    let onSaved: () async -> Void

    @State private var isLoan = false
    @State private var title = ""
    @State private var provider = ""
    @State private var monthly = ""
    @State private var hasStart = false
    @State private var start = Date()
    @State private var hasEnd = false
    @State private var end = Date()
    @State private var noticeDays = ""
    @State private var renewMonths = ""
    @State private var interest = ""
    @State private var loan = ""
    @State private var remaining = ""
    /// "" = Louis ordnet zu, "-" = keine, sonst Schlüssel
    @State private var paymentKey = ""
    @State private var error: String?
    @State private var saving = false
    @State private var confirmDelete = false

    var body: some View {
        Form {
            ErrorBanner(text: error)
            Section {
                Picker("Art", selection: $isLoan) { Text("Vertrag").tag(false); Text("Kredit").tag(true) }.pickerStyle(.segmented)
                TextField("Bezeichnung, z. B. Handyvertrag", text: $title)
                TextField("Anbieter / Bank", text: $provider)
                TextField(isLoan ? "Rate pro Monat (€)" : "Betrag pro Monat (€)", text: $monthly).keyboardType(.decimalPad)
            }
            Section("Laufzeit") {
                Toggle("Beginn bekannt", isOn: $hasStart)
                if hasStart { DatePicker("Beginn", selection: $start, displayedComponents: .date) }
                Toggle(isLoan ? "Ende (Zinsbindung) bekannt" : "Laufzeitende bekannt", isOn: $hasEnd)
                if hasEnd { DatePicker(isLoan ? "Ende" : "Laufzeitende", selection: $end, displayedComponents: .date) }
                if !isLoan {
                    TextField("Kündigungsfrist in Tagen", text: $noticeDays).keyboardType(.numberPad)
                    TextField("Verlängert sich um … Monate", text: $renewMonths).keyboardType(.numberPad)
                }
            }
            if isLoan {
                Section("Kredit") {
                    TextField("Zinssatz (% p. a.)", text: $interest).keyboardType(.decimalPad)
                    TextField("Kreditsumme (€)", text: $loan).keyboardType(.decimalPad)
                    TextField("Restschuld heute (€)", text: $remaining).keyboardType(.decimalPad)
                }
            }
            Section {
                Picker("Regelmäßige Zahlung", selection: $paymentKey) {
                    Text("Louis ordnet zu").tag("")
                    Text("Keine").tag("-")
                    ForEach(payments) { p in Text("\(p.name) · \(euro(p.amount_cents)) \(p.interval)").tag(p.key) }
                }
            } footer: {
                Text("Louis sucht die passende Abbuchung nach Anbieter und Betrag. So sieht er, ob Raten und Preise stimmen.")
            }
            if contract != nil {
                Section { Button("Löschen", role: .destructive) { confirmDelete = true } }
            }
        }
        .navigationTitle(contract == nil ? (isLoan ? "Neuer Kredit" : "Neuer Vertrag") : contract!.title)
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .cancellationAction) { Button("Abbrechen") { dismiss() } }
            ToolbarItem(placement: .confirmationAction) { Button("Sichern") { Task { await save() } }.disabled(saving || title.trimmingCharacters(in: .whitespaces).isEmpty || provider.trimmingCharacters(in: .whitespaces).isEmpty) }
        }
        .confirmationDialog("Wirklich löschen?", isPresented: $confirmDelete, titleVisibility: .visible) {
            Button("Löschen", role: .destructive) { Task { await remove() } }
        }
        .onAppear(perform: fill)
    }

    private func fill() {
        if let c = contract {
            isLoan = c.isLoan; title = c.title; provider = c.provider
            monthly = c.monthly_cents.map { Self.money($0) } ?? ""
            if let s = c.start_date.flatMap(Self.date) { hasStart = true; start = s }
            if let e = c.end_date.flatMap(Self.date) { hasEnd = true; end = e }
            noticeDays = c.notice_period_days.map(String.init) ?? ""
            renewMonths = c.auto_renew_months.map(String.init) ?? ""
            interest = c.interest_rate.map { $0.formatted(.number.precision(.fractionLength(0...3)).locale(Locale(identifier: "de_DE"))) } ?? ""
            loan = c.loan_cents.map { Self.money($0) } ?? ""
            remaining = c.remaining_cents.map { Self.money($0) } ?? ""
            paymentKey = c.recurring_key ?? ""
        } else if let s = suggestion {
            title = s.name; provider = s.name; monthly = Self.money(s.monthly_cents); paymentKey = s.key
        }
    }

    private func save() async {
        saving = true; defer { saving = false }
        let body = ContractSave(
            kind: isLoan ? "kredit" : "vertrag", title: title.trimmingCharacters(in: .whitespaces), provider: provider.trimmingCharacters(in: .whitespaces),
            monthly_cents: Self.cents(monthly), start_date: hasStart ? Self.iso(start) : nil, end_date: hasEnd ? Self.iso(end) : nil,
            notice_period_days: isLoan ? nil : Int(noticeDays), auto_renew_months: isLoan ? nil : Int(renewMonths),
            interest_rate: isLoan ? Double(interest.replacingOccurrences(of: ",", with: ".")) : nil,
            loan_cents: isLoan ? Self.cents(loan) : nil, remaining_cents: isLoan ? Self.cents(remaining) : nil,
            recurring_key: paymentKey.isEmpty ? .none : .some(paymentKey == "-" ? nil : paymentKey))
        do {
            try await APIClient(auth: auth).saveContract(id: contract?.id, body)
            await onSaved(); dismiss()
        } catch { self.error = error.localizedDescription }
    }

    private func remove() async {
        guard let c = contract else { return }
        do { try await APIClient(auth: auth).deleteContract(id: c.id); await onSaved(); dismiss() }
        catch { self.error = error.localizedDescription }
    }

    static func money(_ cents: Int) -> String { (Double(cents) / 100).formatted(.number.precision(.fractionLength(2)).locale(Locale(identifier: "de_DE")).grouping(.never)) }
    static func cents(_ s: String) -> Int? {
        let t = s.replacingOccurrences(of: ".", with: "").replacingOccurrences(of: ",", with: ".").trimmingCharacters(in: .whitespaces)
        return Double(t).map { Int(($0 * 100).rounded()) }
    }
    static func iso(_ d: Date) -> String { let f = DateFormatter(); f.calendar = Calendar(identifier: .gregorian); f.locale = Locale(identifier: "en_US_POSIX"); f.dateFormat = "yyyy-MM-dd"; return f.string(from: d) }
    static func date(_ s: String) -> Date? { let f = DateFormatter(); f.calendar = Calendar(identifier: .gregorian); f.locale = Locale(identifier: "en_US_POSIX"); f.dateFormat = "yyyy-MM-dd"; return f.date(from: String(s.prefix(10))) }
}
