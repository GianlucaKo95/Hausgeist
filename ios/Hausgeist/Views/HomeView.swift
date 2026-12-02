import SwiftUI

// MARK: - Daten

struct Overview: Codable {
    struct Event: Codable, Hashable {
        let title: String
        let start: String
        let end: String?
        let all_day: Bool
        let location: String?
        let calendar: String
        /// Farbe des Kalenders aus iCloud (#RRGGBB), sonst eine feste Farbe je Kalendername
        var color: String? = nil
    }
    struct Figure: Codable, Hashable {
        let value: Double
        let unit: String?
    }
    struct Recent: Codable, Hashable, Identifiable {
        let id: String
        let title: String
        let category: String?
        let updated_at: String
    }
    let approvals: Int
    let events: [Event]?
    let energy: [String: Figure]?
    let recent: [Recent]
}

/// Letzte Übersicht auf dem Gerät – die Startseite zeigt sie sofort und lädt im Hintergrund nach.
enum OverviewCache {
    private static let key = "overviewCache"
    static func load() -> Overview? {
        guard let d = UserDefaults.standard.data(forKey: key) else { return nil }
        return try? JSONDecoder().decode(Overview.self, from: d)
    }
    static func save(_ o: Overview) {
        if let d = try? JSONEncoder().encode(o) { UserDefaults.standard.set(d, forKey: key) }
    }
}

extension APIClient {
    func overview() async throws -> Overview {
        if AppConfig.isDemo { return DemoData.overview }
        return try await request("api/overview")
    }
}

// MARK: - Startseite

/// „Zuhause“: was heute ansteht, was auf eine Entscheidung wartet, wie es ums Haus steht.
struct HomeView: View {
    @Environment(AuthService.self) private var auth
    let me: Me?
    var onVoice: () -> Void
    var onChat: () -> Void
    var onApprovals: () -> Void
    var onConversation: (String) -> Void

    @State private var data: Overview? = AppConfig.isDemo ? nil : OverviewCache.load()
    @State private var error: String?

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: HG.s24) {
                    hero

                    if let error {
                        HGCard { Label(error, systemImage: "exclamationmark.triangle").font(HG.caption).foregroundStyle(.secondary) }
                    }

                    if let n = data?.approvals, n > 0 { waiting(n) }

                    team

                    if let events = data?.events {
                        VStack(alignment: .leading, spacing: HG.s12) {
                            HGSectionTitle(text: "Als Nächstes")
                            HGCard(padding: 0) {
                                if events.isEmpty {
                                    Text("Keine Termine in den nächsten zwei Tagen")
                                        .font(HG.body).foregroundStyle(.secondary).padding(HG.s16)
                                }
                                ForEach(Array(events.enumerated()), id: \.offset) { i, e in
                                    eventRow(e).padding(.horizontal, HG.s16).padding(.vertical, HG.s12)
                                    if i < events.count - 1 { Divider().padding(.leading, HG.s16) }
                                }
                            }
                        }
                    }

                    if let energy = data?.energy, !energy.isEmpty {
                        VStack(alignment: .leading, spacing: HG.s12) {
                            HGSectionTitle(text: "Energie")
                            energyGrid(energy)
                        }
                    }

                    if let recent = data?.recent, !recent.isEmpty {
                        VStack(alignment: .leading, spacing: HG.s12) {
                            HGSectionTitle(text: "Zuletzt besprochen")
                            HGCard(padding: 0) {
                                ForEach(Array(recent.enumerated()), id: \.element.id) { i, c in
                                    Button { onConversation(c.id) } label: {
                                        HStack(spacing: HG.s12) {
                                            AgentAvatar(persona: Persona.from(category: c.category), size: 32)
                                            VStack(alignment: .leading, spacing: 2) {
                                                Text(c.title).font(HG.body).foregroundStyle(.primary).lineLimit(1)
                                                Text("\(Persona.from(category: c.category).name) · \(relative(c.updated_at))")
                                                    .font(HG.caption).foregroundStyle(.secondary)
                                            }
                                            Spacer()
                                            Image(systemName: "chevron.right").font(HG.caption).foregroundStyle(.tertiary)
                                        }
                                        .padding(.horizontal, HG.s16).padding(.vertical, HG.s12)
                                        .contentShape(Rectangle())
                                    }
                                    .buttonStyle(.plain)
                                    if i < recent.count - 1 { Divider().padding(.leading, 60) }
                                }
                            }
                        }
                    }
                }
                .padding(.horizontal, HG.s16)
                .padding(.bottom, HG.s32)
            }
            .background(HG.canvas.ignoresSafeArea())
            .navigationTitle("Zuhause")
            .toolbarTitleDisplayMode(.inlineLarge)
            .refreshable { await load(); await TeamAvatars.shared.refresh(auth: auth) }
            .task {
                async let a: Void = load()
                async let b: Void = TeamAvatars.shared.refresh(auth: auth)
                _ = await (a, b)
            }
        }
    }

    private var greeting: String {
        let h = Calendar.current.component(.hour, from: .now)
        let part = h < 11 ? "Guten Morgen" : h < 18 ? "Hallo" : "Guten Abend"
        if let name = me?.name.split(separator: " ").first { return "\(part), \(name)" }
        return part
    }

    // Der eine farbige Moment: Harvey im Nachtblau, zwei Wege zum Auftrag
    private var hero: some View {
        VStack(alignment: .leading, spacing: HG.s24) {
            HStack(alignment: .center, spacing: HG.s16) {
                Ghost(width: 36)
                VStack(alignment: .leading, spacing: HG.s4) {
                    Text(Date.now.formatted(.dateTime.weekday(.wide).day().month(.wide)))
                        .font(HG.caption)
                        .foregroundStyle(.white.opacity(0.65))
                    Text(greeting)
                        .font(.system(size: 22, weight: .bold))
                        .foregroundStyle(.white)
                    Text("Harvey und das Team sind bereit.")
                        .font(HG.caption)
                        .foregroundStyle(.white.opacity(0.65))
                }
            }
            HStack(spacing: HG.s12) {
                Button(action: onVoice) {
                    Label("Sprechen", systemImage: "waveform")
                        .font(HG.title)
                        .frame(maxWidth: .infinity, minHeight: 48)
                        .foregroundStyle(HGColor.night)
                        .background(.white, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
                }
                Button(action: onChat) {
                    Label("Schreiben", systemImage: "square.and.pencil")
                        .font(HG.title)
                        .frame(maxWidth: .infinity, minHeight: 48)
                        .foregroundStyle(.white)
                        .background(.white.opacity(0.14), in: RoundedRectangle(cornerRadius: 14, style: .continuous))
                }
            }
            .buttonStyle(.plain)
        }
        .padding(HG.s24)
        .background(
            ZStack(alignment: .topTrailing) {
                HGColor.night
                Circle().fill(HGColor.house.opacity(0.35)).frame(width: 220).blur(radius: 60).offset(x: 80, y: -90)
            }
        )
        .clipShape(RoundedRectangle(cornerRadius: 24, style: .continuous))
        .shadow(color: HGColor.night.opacity(0.25), radius: 20, x: 0, y: 10)
    }

    /// Was auf eine Entscheidung wartet – groß, gleich nach dem Gruß.
    private func waiting(_ n: Int) -> some View {
        Button(action: onApprovals) {
            HGCard {
                HStack(spacing: HG.s16) {
                    Text("\(n)")
                        .font(HG.number)
                        .foregroundStyle(HG.accent)
                        .frame(minWidth: 44)
                    VStack(alignment: .leading, spacing: 2) {
                        Text(n == 1 ? "Freigabe wartet auf dich" : "Freigaben warten auf dich").font(HG.title).foregroundStyle(.primary)
                        Text("Alles vorbereitet").font(HG.caption).foregroundStyle(.secondary)
                    }
                    Spacer()
                    Image(systemName: "chevron.right").font(HG.caption).foregroundStyle(.tertiary)
                }
            }
        }
        .buttonStyle(.plain)
    }

    /// Das Team als Gesichter – Antippen spricht den Agenten direkt an.
    private var team: some View {
        VStack(alignment: .leading, spacing: HG.s12) {
            HGSectionTitle(text: "Dein Team")
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: HG.s16) {
                    ForEach(Persona.all.filter { me?.role != "child" || ["koordinator", "shopping", "family"].contains($0.key) }) { p in
                        Button {
                            onChat()
                            DispatchQueue.main.asyncAfter(deadline: .now() + 0.35) {
                                NotificationCenter.default.post(name: .hgPrefillChat, object: p.key == "koordinator" ? "" : "\(p.name), ")
                            }
                        } label: {
                            VStack(spacing: 6) {
                                AgentAvatar(persona: p, size: 52)
                                Text(p.name).font(HG.caption).foregroundStyle(.primary)
                                Text(p.role).font(.system(size: 11)).foregroundStyle(.secondary).lineLimit(1)
                            }
                            .frame(width: 68)
                        }
                        .buttonStyle(.plain)
                    }
                }
                .padding(.horizontal, HG.s4)
                .padding(.vertical, HG.s4)
            }
        }
    }

    private func eventRow(_ e: Overview.Event) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: HG.s12) {
            VStack(alignment: .leading, spacing: 2) {
                Text(dayText(e)).font(HG.caption).foregroundStyle(.secondary)
                Text(timeText(e)).font(HG.title.monospacedDigit())
            }
            .frame(width: 76, alignment: .leading)
            RoundedRectangle(cornerRadius: 2).fill(CalendarColor.of(e.calendar, hex: e.color)).frame(width: 4, height: 32)
            VStack(alignment: .leading, spacing: 2) {
                Text(e.title).font(HG.body).lineLimit(2)
                Text([e.location, e.calendar].compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: " · "))
                    .font(HG.caption)
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
            }
            Spacer(minLength: 0)
        }
    }

    private func energyGrid(_ energy: [String: Overview.Figure]) -> some View {
        let order: [(String, String)] = [("pv_power", "Solar"), ("battery_soc", "Speicher"), ("house_power", "Haus"), ("grid_power", "Netz")]
        let items = order.compactMap { key, label in energy[key].map { (label, $0) } }
        return LazyVGrid(columns: [GridItem(.flexible(), spacing: HG.s12), GridItem(.flexible(), spacing: HG.s12)], spacing: HG.s12) {
            ForEach(items.indices, id: \.self) { i in figure(items[i]) }
        }
    }

    private func figure(_ item: (String, Overview.Figure)) -> some View {
        let icon: String = switch item.0 {
        case "Solar": "sun.max.fill"
        case "Speicher": "battery.75percent"
        case "Haus": "house.fill"
        default: "bolt.fill"
        }
        let tint: Color = switch item.0 {
        case "Solar": .orange
        case "Speicher": HG.positive
        case "Haus": HG.accent
        default: item.1.value < 0 ? HG.positive : .secondary
        }
        return HGCard {
            VStack(alignment: .leading, spacing: HG.s8) {
                Label(item.0, systemImage: icon).font(HG.caption).foregroundStyle(tint)
                Text(format(item.1)).font(.system(size: 22, weight: .bold).monospacedDigit())
                if item.0 == "Netz" {
                    Text(item.1.value < 0 ? "Einspeisung" : "Bezug").font(HG.caption).foregroundStyle(.secondary)
                }
            }
        }
    }

    // MARK: Formatierung

    private func format(_ f: Overview.Figure) -> String {
        let unit = f.unit ?? ""
        if unit == "W", abs(f.value) >= 1000 {
            return (f.value / 1000).formatted(.number.precision(.fractionLength(1))) + " kW"
        }
        if unit == "%" { return Int(f.value.rounded()).formatted() + " %" }
        return f.value.formatted(.number.precision(.fractionLength(0))) + (unit.isEmpty ? "" : " \(unit)")
    }

    private func parse(_ s: String) -> Date? {
        if let d = ISO8601DateFormatter.flexible.date(from: s) ?? ISO8601DateFormatter().date(from: s) { return d }
        let f = DateFormatter()
        f.locale = Locale(identifier: "en_US_POSIX")
        f.timeZone = .current
        f.dateFormat = "yyyy-MM-dd"
        return f.date(from: String(s.prefix(10)))
    }

    private func dayText(_ e: Overview.Event) -> String {
        guard let d = parse(e.start) else { return "" }
        let cal = Calendar.current
        return cal.isDateInToday(d) ? "Heute" : cal.isDateInTomorrow(d) ? "Morgen" : d.formatted(.dateTime.weekday(.abbreviated))
    }

    private func timeText(_ e: Overview.Event) -> String {
        guard let d = parse(e.start) else { return "" }
        return e.all_day ? "ganztags" : d.formatted(date: .omitted, time: .shortened)
    }

    private func when(_ e: Overview.Event) -> String {
        guard let d = parse(e.start) else { return "" }
        let cal = Calendar.current
        let day: String = cal.isDateInToday(d) ? "Heute" : cal.isDateInTomorrow(d) ? "Morgen" : d.formatted(.dateTime.weekday(.abbreviated))
        if e.all_day { return day }
        return "\(day) \(d.formatted(date: .omitted, time: .shortened))"
    }

    private func relative(_ s: String) -> String {
        guard let d = parse(s) else { return "" }
        return d.formatted(.relative(presentation: .named))
    }

    private func load() async {
        guard AppConfig.serverURL != nil || AppConfig.isDemo else {
            error = "Noch kein Server eingetragen – unter Einstellungen"
            return
        }
        do {
            let fresh = try await APIClient(auth: auth).overview()
            data = fresh
            if !AppConfig.isDemo { OverviewCache.save(fresh) }
            error = nil
        } catch {
            // Mit gespeicherter Übersicht nur dezent melden statt alles leer zu zeigen
            self.error = data == nil ? "Übersicht nicht erreichbar – Add-on aktuell?" : nil
        }
    }
}

/// Farbe je Kalender: die aus iCloud, sonst eine feste aus einer Palette (gleicher Name → gleiche Farbe).
enum CalendarColor {
    private static let palette: [Color] = [
        Color(red: 0.20, green: 0.47, blue: 0.96), Color(red: 0.95, green: 0.42, blue: 0.20), Color(red: 0.20, green: 0.70, blue: 0.40),
        Color(red: 0.62, green: 0.35, blue: 0.85), Color(red: 0.93, green: 0.26, blue: 0.42), Color(red: 0.95, green: 0.70, blue: 0.10),
        Color(red: 0.10, green: 0.65, blue: 0.75), Color(red: 0.55, green: 0.42, blue: 0.30),
    ]

    static func of(_ calendar: String, hex: String?) -> Color {
        if let hex, let c = Color(hex: hex) { return c }
        // stabiler Hash (hashValue ändert sich bei jedem Start)
        let h = calendar.lowercased().unicodeScalars.reduce(UInt32(5381)) { ($0 &* 33) &+ $1.value }
        return palette[Int(h % UInt32(palette.count))]
    }
}

extension Color {
    init?(hex: String) {
        let s = hex.trimmingCharacters(in: CharacterSet(charactersIn: "#"))
        guard s.count >= 6, let v = UInt32(s.prefix(6), radix: 16) else { return nil }
        self.init(red: Double((v >> 16) & 0xFF) / 255, green: Double((v >> 8) & 0xFF) / 255, blue: Double(v & 0xFF) / 255)
    }
}
