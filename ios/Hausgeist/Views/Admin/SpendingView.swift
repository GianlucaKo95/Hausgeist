import SwiftUI

private let monthNames = ["Januar", "Februar", "März", "April", "Mai", "Juni", "Juli", "August", "September", "Oktober", "November", "Dezember"]

private func monthLabel(_ m: String) -> String {
    let p = m.split(separator: "-")
    guard p.count == 2, let mo = Int(p[1]), (1...12).contains(mo) else { return m }
    return "\(monthNames[mo - 1]) \(p[0])"
}

private func dayLabel(_ d: String) -> String {
    let p = d.split(separator: "-")
    return p.count == 3 ? "\(p[2]).\(p[1])." : d
}

/// Ausgaben eines Monats nach Kategorien – jede Buchung lässt sich selbst einordnen, Louis lernt daraus.
struct SpendingView: View {
    @Environment(AuthService.self) private var auth
    @State private var data: SpendingMonth?
    @State private var month: String?
    @State private var filter: String?
    @State private var editing: SpendingMonth.Tx?
    @State private var error: String?
    @State private var search = ""

    private var shown: [SpendingMonth.Tx] {
        let q = search.trimmingCharacters(in: .whitespaces).lowercased()
        return (data?.transactions ?? []).filter { t in
            (filter == nil || t.category == filter) && (q.isEmpty || "\(t.name) \(t.purpose) \(t.category)".lowercased().contains(q))
        }
    }

    var body: some View {
        List {
            ErrorBanner(text: error)
            if let data {
                Section {
                    let total = data.summary.reduce(0) { $0 + $1.cents }
                    VStack(alignment: .leading, spacing: 2) {
                        Text(euro(-total)).font(.title.weight(.semibold)).monospacedDigit()
                        Text("ausgegeben im \(monthLabel(data.month))").font(.callout).foregroundStyle(.secondary)
                    }
                    .padding(.vertical, 2)
                    ForEach(data.summary, id: \.self) { r in
                        Button {
                            filter = filter == r.category ? nil : r.category
                        } label: {
                            HStack {
                                Text(r.category).foregroundStyle(.primary)
                                Text("\(r.count)").font(.caption).foregroundStyle(.secondary)
                                Spacer()
                                Text(euro(-r.cents)).monospacedDigit().foregroundStyle(.primary)
                                if filter == r.category { Image(systemName: "checkmark").font(.caption).foregroundStyle(Color.accentColor) }
                            }
                        }
                    }
                } footer: {
                    Text("Tippe eine Kategorie zum Filtern, eine Buchung zum Einordnen. Louis übernimmt deine Zuordnung für ähnliche Buchungen und orientiert sich auch bei neuen Händlern daran.")
                }

                Section(filter.map { "Buchungen · \($0)" } ?? "Buchungen") {
                    if shown.isEmpty { Text("Keine Buchungen").foregroundStyle(.secondary) }
                    ForEach(shown) { t in
                        Button { editing = t } label: { SpendRow(tx: t) }
                    }
                }
            } else {
                Section { ProgressView() }
            }
        }
        .searchable(text: $search, prompt: "Name, Zweck oder Kategorie")
        .navigationTitle("Ausgaben")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            if let data, !data.months.isEmpty {
                Menu {
                    Picker("Monat", selection: Binding(get: { data.month }, set: { m in month = m; filter = nil; Task { await load() } })) {
                        ForEach(data.months, id: \.self) { Text(monthLabel($0)).tag($0) }
                    }
                } label: {
                    Text(monthLabel(data.month)).font(.callout)
                }
            }
        }
        .sheet(item: $editing) { t in
            CategorySheet(tx: t, categories: data?.categories ?? []) { cat, similar in
                Task {
                    do {
                        try await APIClient(auth: auth).setSpendingCategory(tx: t.id, category: cat, similar: similar)
                        await load()
                    } catch { self.error = error.localizedDescription }
                }
            }
            .presentationDetents([.medium, .large])
        }
        .task { await load() }
        .refreshable { await load() }
    }

    private func load() async {
        do {
            data = try await APIClient(auth: auth).spending(month: month ?? defaultMonth())
            error = nil
        } catch { self.error = error.localizedDescription }
    }

    /// Bis zum 7. eines Monats den Vormonat zeigen – dann ist er gerade abgeschlossen.
    private func defaultMonth() -> String? {
        guard month == nil else { return month }
        let cal = Calendar(identifier: .gregorian)
        let now = Date()
        let d = cal.component(.day, from: now) <= 7 ? cal.date(byAdding: .month, value: -1, to: now) ?? now : now
        let c = cal.dateComponents([.year, .month], from: d)
        return String(format: "%04d-%02d", c.year ?? 0, c.month ?? 0)
    }
}

private struct SpendRow: View {
    let tx: SpendingMonth.Tx
    var body: some View {
        HStack(alignment: .firstTextBaseline) {
            VStack(alignment: .leading, spacing: 3) {
                Text(tx.name.isEmpty ? "Abbuchung" : tx.name).lineLimit(1).foregroundStyle(.primary)
                if !tx.purpose.isEmpty {
                    Text(tx.purpose).font(.caption).foregroundStyle(.secondary).lineLimit(1)
                }
                HStack(spacing: 6) {
                    Text(tx.category).font(.caption.weight(.medium)).foregroundStyle(tx.source == "du" || tx.source == "gelernt" ? Color.accentColor : .secondary)
                    Text("· \(dayLabel(tx.date)) · \(tx.account)").font(.caption).foregroundStyle(.secondary).lineLimit(1)
                }
            }
            Spacer(minLength: 12)
            Text(euro(tx.amount_cents)).monospacedDigit().foregroundStyle(.primary)
        }
        .accessibilityElement(children: .combine)
    }
}

/// Kategorie wählen – vorhandene oder eigene neue.
private struct CategorySheet: View {
    let tx: SpendingMonth.Tx
    let categories: [String]
    let onPick: (String?, Bool) -> Void
    @Environment(\.dismiss) private var dismiss
    @State private var similar = true
    @State private var newName = ""

    var body: some View {
        NavigationStack {
            List {
                Section {
                    VStack(alignment: .leading, spacing: 2) {
                        Text(tx.name.isEmpty ? "Abbuchung" : tx.name)
                        if !tx.purpose.isEmpty { Text(tx.purpose).font(.caption).foregroundStyle(.secondary).lineLimit(3) }
                        Text("\(euro(tx.amount_cents)) · \(dayLabel(tx.date))").font(.caption).foregroundStyle(.secondary).monospacedDigit()
                    }
                    Toggle("Auch für ähnliche Buchungen", isOn: $similar)
                } footer: {
                    Text(similar ? "Gilt für alle Buchungen dieses Händlers, auch künftige. Bei Zahlungen über Adyen, PayPal oder Kartenabrechnung zählt der Händler im Verwendungszweck." : "Gilt nur für diese eine Buchung.")
                }
                Section("Kategorie") {
                    ForEach(categories, id: \.self) { c in
                        Button { pick(c) } label: {
                            HStack {
                                Text(c).foregroundStyle(.primary)
                                Spacer()
                                if c == tx.category { Image(systemName: "checkmark").foregroundStyle(Color.accentColor) }
                            }
                        }
                    }
                }
                Section {
                    HStack {
                        TextField("Eigene Kategorie", text: $newName).submitLabel(.done).onSubmit(addNew)
                        Button("Anlegen", action: addNew).disabled(newName.trimmingCharacters(in: .whitespaces).isEmpty)
                    }
                } footer: {
                    Text("„Nicht mitzählen“ nimmt eine Buchung aus der Auswertung, zum Beispiel Geld an die Partnerin oder Umbuchungen.")
                }
                if tx.source == "du" {
                    Section {
                        Button("Eigene Zuordnung zurücknehmen", role: .destructive) { onPick(nil, false); dismiss() }
                    }
                }
            }
            .navigationTitle("Einordnen")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button("Abbrechen") { dismiss() } } }
        }
    }

    private func addNew() {
        let n = newName.trimmingCharacters(in: .whitespaces)
        guard !n.isEmpty else { return }
        pick(n)
    }

    private func pick(_ c: String) {
        onPick(c, similar)
        dismiss()
    }
}
