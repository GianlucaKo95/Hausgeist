import SwiftUI

/// „vor 3 Std.“ für den Stand des letzten Abrufs.
func fetchedText(_ iso: String?) -> String {
    guard let iso, let d = ISO8601DateFormatter.withFractions.date(from: iso) ?? ISO8601DateFormatter().date(from: iso) else { return "noch nie abgerufen" }
    return "Stand " + d.formatted(.relative(presentation: .named, unitsStyle: .abbreviated))
}

extension ISO8601DateFormatter {
    static let withFractions: ISO8601DateFormatter = {
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return f
    }()
}

private func shortDate(_ day: String) -> String {
    let parts = day.split(separator: "-")
    return parts.count == 3 ? "\(parts[2]).\(parts[1])." : day
}

/// Kontostand und Umsätze eines Kontos (nur lesend).
struct AccountDetailView: View {
    @Environment(AuthService.self) private var auth
    let account: BankOverview.Account
    var upcoming: [BankOverview.Upcoming] = []
    var onEdit: (() -> Void)?
    var onRefreshed: () async -> Void = {}

    @State private var transactions: [BankTx] = []
    @State private var loading = true
    private var txPath: String { "api/admin/bank/transactions?account=\(account.account_id)&days=120" }
    @State private var refreshing = false
    @State private var approvalHint: String?
    @State private var info: String?
    @State private var error: String?
    @State private var search = ""

    private var filtered: [BankTx] {
        let q = search.trimmingCharacters(in: .whitespaces).lowercased()
        guard !q.isEmpty else { return transactions }
        return transactions.filter { "\($0.name) \($0.purpose)".lowercased().contains(q) }
    }

    /// Nach Tag gruppiert, neueste zuerst.
    private var byDay: [(day: String, items: [BankTx])] {
        Dictionary(grouping: filtered, by: \.date).map { ($0.key, $0.value) }.sorted { $0.day > $1.day }
    }

    var body: some View {
        List {
            ErrorBanner(text: error)
            Section {
                VStack(alignment: .leading, spacing: 4) {
                    Text(account.balance_cents.map(euro) ?? "–")
                        .font(.largeTitle.weight(.semibold)).monospacedDigit()
                        .foregroundStyle((account.balance_cents ?? 0) < 0 ? Color.red : Color.primary)
                    if let a = account.available_cents, a != account.balance_cents {
                        Text("verfügbar \(euro(a))").font(.callout).foregroundStyle(.secondary)
                    }
                    Text(statusText).font(.caption).foregroundStyle(account.status == "ok" ? Color.secondary : Color.orange)
                }
                .padding(.vertical, 4)
                Button {
                    Task { await refresh() }
                } label: {
                    HStack { Text("Jetzt aktualisieren"); if refreshing { Spacer(); ProgressView() } }
                }
                .disabled(refreshing)
                if refreshing, let approvalHint {
                    Text(approvalHint).font(.caption).foregroundStyle(Color.accentColor)
                }
                if let info { Label(info, systemImage: "checkmark.circle").font(.callout).foregroundStyle(.secondary) }
            }

            let mine = upcoming.filter { $0.account == account.label }
            if !mine.isEmpty {
                Section("Demnächst") {
                    ForEach(mine, id: \.self) { u in
                        HStack {
                            VStack(alignment: .leading, spacing: 2) {
                                Text(u.name)
                                Text("\(shortDate(u.date)) · \(u.interval)").font(.caption).foregroundStyle(.secondary)
                            }
                            Spacer()
                            Text(euro(-u.amount_cents)).monospacedDigit()
                        }
                    }
                }
            }

            if loading {
                Section { ProgressView() }
            } else if transactions.isEmpty {
                Section { Text("Noch keine Umsätze abgerufen.").foregroundStyle(.secondary) }
            } else {
                ForEach(byDay, id: \.day) { group in
                    Section(shortDate(group.day)) {
                        ForEach(group.items) { t in TxRow(tx: t) }
                    }
                }
            }
        }
        .searchable(text: $search, prompt: "Name oder Verwendungszweck")
        .navigationTitle(account.label)
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            if let onEdit { Button("Bearbeiten", action: onEdit) }
        }
        .task { await load() }
        .refreshable { await load() }
    }

    private var statusText: String {
        switch account.status {
        case "freigabe": return "Die Bank möchte eine Freigabe – „Jetzt aktualisieren“ tippen und in der Banking-App bestätigen"
        case "fehler": return account.error ?? "Abruf fehlgeschlagen"
        case "neu": return "Noch nicht abgerufen"
        default: return fetchedText(account.fetched_at)
        }
    }

    private func load() async {
        defer { loading = false }
        // Gespeicherte Umsätze sofort zeigen
        struct R: Decodable { let transactions: [BankTx] }
        if transactions.isEmpty, let cached = ResponseCache.get(txPath, as: R.self) { transactions = cached.transactions; loading = false }
        do {
            transactions = try await APIClient(auth: auth).bankTransactions(account: account.account_id, days: 120)
            error = nil
        } catch { self.error = error.localizedDescription }
    }

    private func refresh() async {
        refreshing = true; defer { refreshing = false; approvalHint = nil }
        do {
            info = nil
            let n = try await APIClient(auth: auth).refreshBank(account: account.account_id) {
                approvalHint = "Bitte jetzt in der Banking-App freigeben – ich warte bis zu 10 Minuten"
            }
            info = n == 0 ? "Aktuell – keine neuen Buchungen" : n == 1 ? "1 neue Buchung" : "\(n) neue Buchungen"
            error = nil
            await load()
            await onRefreshed()
        } catch { self.error = error.localizedDescription }
    }
}

private struct TxRow: View {
    let tx: BankTx
    var body: some View {
        HStack(alignment: .firstTextBaseline) {
            VStack(alignment: .leading, spacing: 2) {
                Text(tx.name.isEmpty ? (tx.amount_cents < 0 ? "Abbuchung" : "Eingang") : tx.name).lineLimit(1)
                if !tx.purpose.isEmpty {
                    Text(tx.purpose).font(.caption).foregroundStyle(.secondary).lineLimit(2)
                }
            }
            Spacer(minLength: 12)
            Text(euro(tx.amount_cents))
                .monospacedDigit()
                .foregroundStyle(tx.amount_cents > 0 ? Color.green : Color.primary)
        }
        .accessibilityElement(children: .combine)
    }
}

/// Alle erkannten regelmäßigen Zahlungen (Abos, Verträge, Versicherungen).
struct RecurringPaymentsView: View {
    let items: [BankOverview.Recurring]

    private var monthly: Int {
        items.reduce(0) { sum, r in
            let f: Double = r.interval == "monatlich" ? 1 : r.interval == "wöchentlich" ? 4.33 : r.interval == "vierteljährlich" ? 1.0 / 3 : 1.0 / 12
            return sum + Int(Double(r.amount_cents) * f)
        }
    }

    var body: some View {
        List {
            Section {
                LabeledContent("Pro Monat etwa", value: euro(monthly)).monospacedDigit()
            } footer: {
                Text("Aus den Umsätzen erkannt: gleiche Firma, ähnlicher Betrag, fester Rhythmus.")
            }
            Section {
                ForEach(items, id: \.self) { r in
                    HStack(alignment: .firstTextBaseline) {
                        VStack(alignment: .leading, spacing: 2) {
                            Text(r.name)
                            Text("\(r.interval) · nächste \(shortDate(r.next_date)) · \(r.account)").font(.caption).foregroundStyle(.secondary)
                        }
                        Spacer()
                        VStack(alignment: .trailing, spacing: 2) {
                            Text(euro(r.amount_cents)).monospacedDigit()
                            if let p = r.previous_cents, p < r.amount_cents {
                                Text("vorher \(euro(p))").font(.caption).foregroundStyle(.orange)
                            }
                        }
                    }
                }
            }
        }
        .hgCanvas()
        .navigationTitle("Regelmäßige Zahlungen")
        .navigationBarTitleDisplayMode(.inline)
    }
}
