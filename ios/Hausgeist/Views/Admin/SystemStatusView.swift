import SwiftUI

struct SystemStatus: Decodable {
    struct Bank: Decodable, Identifiable { var id: String { label }; let label: String; let status: String; let fetched_at: String?; let error: String? }
    struct Area: Decodable, Identifiable { var id: String { key }; let key: String; let label: String; let last_active: String; let errors_48h: Int; let last_error: String?; let last_error_at: String? }
    let version: String
    let started_at: String
    let cost_today_usd: Double
    let budget_usd: Double
    let banks: [Bank]
    let areas: [Area]
    struct Check: Decodable, Identifiable { var id: String { key }; let key: String; let label: String; let ok: Bool; let detail: String; let at: String; let failing_since: String? }
    /// Selbsttest (ältere Add-on-Versionen liefern keinen)
    var checks: [Check]? = nil
}

/// Was läuft, was hakt – ohne Screenshots hin und her.
struct SystemStatusView: View {
    @Environment(AuthService.self) private var auth
    @State private var status: SystemStatus?
    @State private var error: String?
    @State private var testing = false

    var body: some View {
        List {
            AgentHeaderSection("it", "Ich prüfe alle 15 Minuten, ob alles läuft, und melde mich, wenn nicht")
            if let s = status {
                Section {
                    LabeledContent("Version", value: s.version)
                    LabeledContent("Läuft seit", value: Self.relative(s.started_at))
                    LabeledContent("Modellkosten heute", value: String(format: "%.2f $ von %.2f $", s.cost_today_usd, s.budget_usd))
                }
                if let checks = s.checks, !checks.isEmpty {
                    Section {
                        ForEach(checks) { c in
                            row(title: c.label, ok: c.ok, detail: c.ok ? c.detail : "\(c.detail) – seit \(Self.relative(c.failing_since ?? c.at))")
                        }
                        Button {
                            Task { await runTest() }
                        } label: {
                            HStack { Text("Jetzt prüfen"); if testing { Spacer(); ProgressView() } }
                        }
                        .disabled(testing)
                    } header: {
                        Text("Selbsttest")
                    } footer: {
                        Text("Läuft alle 15 Minuten. Fällt etwas zweimal hintereinander aus, meldet sich der Hausgeist von selbst – bei Push-Problemen zusätzlich in Home Assistant.")
                    }
                }
                if !s.banks.isEmpty {
                    Section("Bankkonten") {
                        ForEach(s.banks) { b in
                            row(title: b.label, ok: b.status == "ok",
                                detail: b.status == "ok" ? "Abgerufen \(Self.relative(b.fetched_at))" : (b.status == "freigabe" ? "Wartet auf Freigabe in der Banking-App" : (b.error ?? "Noch nicht abgerufen")))
                        }
                    }
                }
                Section {
                    ForEach(s.areas) { a in
                        row(title: a.label, ok: a.errors_48h == 0,
                            detail: a.errors_48h == 0 ? "Zuletzt aktiv \(Self.relative(a.last_active))" : "\(a.errors_48h)× Problem, zuletzt \(Self.relative(a.last_error_at)): \(a.last_error ?? "")")
                    }
                } header: {
                    Text("Bereiche")
                } footer: {
                    Text("Probleme der letzten 48 Stunden seit dem letzten Neustart. Bereiche ohne Aktivität seit dem Start fehlen.")
                }
            } else if let error {
                Text(error).foregroundStyle(.secondary)
            } else {
                ProgressView()
            }
        }
        .navigationTitle("Systemstatus")
        .navigationBarTitleDisplayMode(.inline)
        .task { await load() }
        .refreshable { await load() }
    }

    private func runTest() async {
        testing = true
        defer { testing = false }
        struct R: Decodable { let checks: [SystemStatus.Check] }
        if let r: R = try? await APIClient(auth: auth).request("api/admin/status/selftest", method: "POST") {
            status?.checks = r.checks
        }
    }

    private func row(title: String, ok: Bool, detail: String) -> some View {
        HStack(alignment: .top, spacing: 10) {
            Image(systemName: ok ? "checkmark.circle.fill" : "exclamationmark.triangle.fill")
                .foregroundStyle(ok ? .green : .orange)
            VStack(alignment: .leading, spacing: 2) {
                Text(title)
                Text(detail).font(.caption).foregroundStyle(.secondary).lineLimit(4)
            }
        }
    }

    private func load() async {
        do { status = try await APIClient(auth: auth).systemStatus(); error = nil }
        catch { self.error = error.localizedDescription }
    }

    static func relative(_ iso: String?) -> String {
        guard let iso, let d = ISO8601DateFormatter.flexible(iso) else { return "–" }
        let f = RelativeDateTimeFormatter(); f.locale = Locale(identifier: "de_DE"); f.unitsStyle = .short
        return f.localizedString(for: d, relativeTo: Date())
    }
}

extension ISO8601DateFormatter {
    static func flexible(_ s: String) -> Date? {
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        if let d = f.date(from: s) { return d }
        f.formatOptions = [.withInternetDateTime]
        return f.date(from: s)
    }
}
