import SwiftUI

/// Stand je Bereich (nur Zahlen) für die Zeilen der Einstellungen.
struct SettingsSummary: Decodable {
    var mailboxes: Int = 0
    var accounts: Int = 0
    var contracts: Int?
    var calendars: Int = 0
    var people: Int?
    var problems: Int = 0

    static let cacheKey = "settingsSummary"
}

/// Eine Einstellungsseite eines Agenten.
struct AreaPage: Identifiable {
    let id: String
    let title: String
    let symbol: String
    let destination: AnyView
}

/// Ein Bereich der Einstellungen: der zuständige Agent, was er damit tut, seine Seiten.
struct AgentArea: Identifiable {
    let persona: Persona
    let title: String
    let sentence: String
    let pages: [AreaPage]
    var id: String { persona.key }
}

/// Einstieg in die Verwaltung, geordnet nach Zuständigkeit: Jeder Bereich gehört einem Agenten.
/// Erwachsene sehen nur ihre eigenen Postfächer, Konten und Kalender.
struct AdminSection: View {
    @Environment(AuthService.self) private var auth
    let me: Me?
    @State private var summary: SettingsSummary? = {
        guard let d = UserDefaults.standard.data(forKey: SettingsSummary.cacheKey) else { return nil }
        return try? JSONDecoder().decode(SettingsSummary.self, from: d)
    }()

    var body: some View {
        if let me, me.role != "child" {
            Section {
                ForEach(areas(me)) { area in
                    NavigationLink {
                        if area.pages.count == 1 { area.pages[0].destination } else { AgentAreaView(area: area) }
                    } label: {
                        AreaRow(area: area, status: status(area.persona.key, me: me), problem: area.persona.key == "it" && (summary?.problems ?? 0) > 0)
                    }
                }
                if me.role == "admin" {
                    NavigationLink { TeamView(isAdmin: true) } label: {
                        HGIconLabel(title: "Namen und Bilder des Teams", symbol: "person.3")
                    }
                }
            } header: {
                Text("Wer kümmert sich um was")
            }
            .task { await load() }
        }
    }

    private func areas(_ me: Me) -> [AgentArea] {
        let admin = me.role == "admin"
        var out: [AgentArea] = []
        func page(_ id: String, _ t: String, _ sym: String, _ v: some View) -> AreaPage { AreaPage(id: id, title: t, symbol: sym, destination: AnyView(v)) }

        out.append(AgentArea(persona: .key("communication"), title: admin ? "Postfächer" : "Meine Postfächer",
            sentence: "Ich lese neue Mails sofort, sortiere sie ein und melde mich nur, wenn du etwas tun musst",
            pages: [page("mail", admin ? "Postfächer" : "Meine Postfächer", "envelope", MailboxesView(me: me))]))

        var money = [page("konten", admin ? "Konten und Empfänger" : "Meine Konten", "eurosign.bank.building", AccountsView(me: me))]
        if admin {
            money.append(page("vertraege", "Verträge und Kredite", "doc.text.magnifyingglass", ContractsView()))
            money.append(page("depot", "Depot (Spielgeld)", "chart.line.uptrend.xyaxis", TradingView()))
        }
        out.append(AgentArea(persona: .key("finance"), title: admin ? "Konten, Verträge, Depot" : "Meine Konten",
            sentence: "Ich rufe Umsätze ab, gleiche Rechnungen ab und überweise nur mit deiner Freigabe", pages: money))

        var family: [AreaPage] = []
        if admin {
            family.append(page("kalender", "Kalender", "calendar", CalendarsAdminView()))
            family.append(page("personen", "Personen", "person.2", PeopleView()))
        } else {
            family.append(page("icloud", "Mein iCloud-Kalender", "calendar.badge.clock", MyICloudView()))
        }
        out.append(AgentArea(persona: .key("family"), title: admin ? "Kalender und Personen" : "Mein Kalender",
            sentence: "Ich lese die Kalender, erinnere rechtzeitig und sage, wann ihr losfahren müsst", pages: family))

        var shop: [AreaPage] = []
        if admin { shop.append(page("bring", "Einkaufslisten", "cart", BringView())) }
        shop.append(page("zugaenge", "Zugänge für Websites", "key", ShopLoginsView()))
        out.append(AgentArea(persona: .key("shopping"), title: admin ? "Einkauf und Zugänge" : "Zugänge für Websites",
            sentence: "Ich führe die Einkaufsliste, vergleiche Preise und bestelle nach deiner Freigabe", pages: shop))

        if admin {
            out.append(AgentArea(persona: .key("household"), title: "Smart Home",
                sentence: "Ich behalte Energie, Heizung und Geräte im Blick", pages: [page("smarthome", "Smart Home", "house", SmartHomeView())]))
            out.append(AgentArea(persona: .key("tv"), title: "Fernseher",
                sentence: "Ich steuere die Fernseher und finde, was ihr sehen wollt", pages: [page("tv", "Fernseher", "tv", TvView())]))
            out.append(AgentArea(persona: .harvey, title: "Routinen und Ablage",
                sentence: "Ich plane den Tag, schicke das Briefing und lege Dokumente ab", pages: [page("routinen", "Routinen und Ablage", "clock.arrow.circlepath", RoutinesView())]))
        }

        var it: [AreaPage] = []
        if admin { it.append(page("netz", "Netzwerk und PC", "desktopcomputer", NetworkPcView())) }
        it.append(page("status", "Systemstatus", "stethoscope", SystemStatusView()))
        out.append(AgentArea(persona: .key("it"), title: admin ? "Netzwerk und Systemstatus" : "Systemstatus",
            sentence: "Ich prüfe alle 15 Minuten, ob alles läuft, und melde mich, wenn nicht", pages: it))
        return out
    }

    /// Stand in einer Zeile – nur, was die Zahlen hergeben.
    private func status(_ key: String, me: Me) -> String? {
        guard let s = summary else { return nil }
        func n(_ v: Int, _ one: String, _ many: String) -> String { v == 1 ? "1 \(one)" : "\(v) \(many)" }
        switch key {
        case "communication": return s.mailboxes == 0 ? "Noch kein Postfach" : n(s.mailboxes, "Postfach", "Postfächer")
        case "finance":
            var p = [s.accounts == 0 ? "Noch kein Konto" : n(s.accounts, "Konto", "Konten")]
            if let c = s.contracts, c > 0 { p.append(n(c, "Vertrag", "Verträge")) }
            return p.joined(separator: " · ")
        case "family":
            var p = [s.calendars == 0 ? "Kein Kalender" : n(s.calendars, "Kalender", "Kalender")]
            if let ppl = s.people, ppl > 0 { p.append(n(ppl, "Person", "Personen")) }
            return p.joined(separator: " · ")
        case "it": return s.problems == 0 ? "Alles läuft" : n(s.problems, "Problem", "Probleme")
        default: return nil
        }
    }

    private func load() async {
        guard !AppConfig.isDemo else {
            summary = SettingsSummary(mailboxes: 2, accounts: 3, contracts: 9, calendars: 4, people: 3, problems: 0)
            return
        }
        if let s: SettingsSummary = try? await APIClient(auth: auth).request("api/admin/settings-summary") {
            summary = s
            if let raw = try? JSONEncoder().encode(SettingsSummaryCodable(s)) { UserDefaults.standard.set(raw, forKey: SettingsSummary.cacheKey) }
        }
    }
}

/// Zum Zwischenspeichern (SettingsSummary ist nur Decodable, damit fehlende Felder nichts brechen)
private struct SettingsSummaryCodable: Encodable {
    let mailboxes: Int, accounts: Int, contracts: Int?, calendars: Int, people: Int?, problems: Int
    init(_ s: SettingsSummary) { mailboxes = s.mailboxes; accounts = s.accounts; contracts = s.contracts; calendars = s.calendars; people = s.people; problems = s.problems }
}

/// Zeile: Gesicht mit Farbsaum, Name · Bereich, Stand.
struct AreaRow: View {
    let area: AgentArea
    let status: String?
    var problem = false

    var body: some View {
        HStack(spacing: HG.s12) {
            AgentAvatar(persona: area.persona, size: 40)
            VStack(alignment: .leading, spacing: 2) {
                Text(area.title).font(HG.body).foregroundStyle(.primary).lineLimit(1)
                HStack(spacing: 6) {
                    if problem { Circle().fill(HG.warning).frame(width: 6, height: 6) }
                    Text([area.persona.name, status].compactMap { $0 }.joined(separator: " · "))
                        .font(HG.caption).foregroundStyle(.secondary).monospacedDigit().lineLimit(1)
                }
            }
        }
        .padding(.vertical, 2)
    }
}

/// Seite eines Agenten: sein Gesicht, ein Satz, was er damit macht, darunter seine Einstellungsseiten.
struct AgentAreaView: View {
    let area: AgentArea

    var body: some View {
        List {
            AgentHeaderSection(persona: area.persona, text: area.sentence)
            Section {
                ForEach(area.pages) { p in
                    NavigationLink { p.destination } label: { HGIconLabel(title: p.title, symbol: p.symbol) }
                }
            }
        }
        .hgCanvas()
        .navigationTitle(area.persona.name)
        .navigationBarTitleDisplayMode(.inline)
    }
}

/// Kopf jeder Verwaltungsseite: wer damit arbeitet und wofür.
struct AgentHeaderSection: View {
    let persona: Persona
    let text: String

    init(persona: Persona, text: String) { self.persona = persona; self.text = text }
    init(_ key: String, _ text: String) { self.persona = key == "koordinator" ? .harvey : .key(key); self.text = text }

    var body: some View {
        Section {
            HStack(alignment: .center, spacing: HG.s12) {
                AgentAvatar(persona: persona, size: 44)
                VStack(alignment: .leading, spacing: 2) {
                    Text(persona.name).font(HG.title)
                    Text(text).font(HG.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                }
            }
            .listRowBackground(Color.clear)
            .listRowInsets(EdgeInsets(top: HG.s8, leading: HG.s4, bottom: HG.s8, trailing: HG.s4))
        }
    }
}

/// Kleine Helfer für alle Verwaltungs-Formulare.
struct ErrorBanner: View {
    let text: String?
    var body: some View {
        if let text {
            Section { Label(text, systemImage: "exclamationmark.triangle").foregroundStyle(.red) }
        }
    }
}

/// Uhrzeit als "HH:mm"-Text ↔ Date für den DatePicker.
func timeBinding(_ text: Binding<String>) -> Binding<Date> {
    Binding<Date>(
        get: {
            let parts = text.wrappedValue.split(separator: ":").compactMap { Int($0) }
            var c = DateComponents()
            c.hour = parts.first ?? 7
            c.minute = parts.count > 1 ? parts[1] : 0
            return Calendar.current.date(from: c) ?? Date()
        },
        set: { date in
            let c = Calendar.current.dateComponents([.hour, .minute], from: date)
            text.wrappedValue = String(format: "%02d:%02d", c.hour ?? 0, c.minute ?? 0)
        }
    )
}

func roleName(_ r: String) -> String {
    switch r {
    case "admin": return "Admin"
    case "adult": return "Erwachsen"
    case "child": return "Kind"
    default: return r
    }
}

/// Besitzer-Auswahl für Kalender: "Gemeinsam" oder eine Person.
struct OwnerPicker: View {
    let title: String
    @Binding var owner: String
    let people: [Person]

    var body: some View {
        Picker(title, selection: $owner) {
            Text("Gemeinsam").tag("shared")
            ForEach(people) { p in Text(p.name).tag(p.name) }
        }
    }
}
