import SwiftUI

/// Einstieg in die Verwaltung. Erwachsene sehen nur ihre eigenen Postfächer.
struct AdminSection: View {
    let me: Me?

    var body: some View {
        if let me, me.role != "child" {
            if me.role == "admin" {
                Section("Haushalt") {
                    NavigationLink { PeopleView() } label: { HGIconLabel(title: "Personen", symbol: "person.2", color: Persona.harvey.color) }
                    NavigationLink { TeamView(isAdmin: true) } label: { HGIconLabel(title: "Agenten-Team", symbol: "person.3.fill", color: Persona.key("research").color) }
                    NavigationLink { CalendarsAdminView() } label: { HGIconLabel(title: "Kalender", symbol: "calendar", color: Persona.key("family").color) }
                    NavigationLink { BringView() } label: { HGIconLabel(title: "Einkaufslisten", symbol: "cart", color: Persona.key("shopping").color) }
                    NavigationLink { RoutinesView() } label: { HGIconLabel(title: "Routinen und Ablage", symbol: "clock.arrow.circlepath", color: Persona.harvey.color) }
                }
            }
            Section {
                NavigationLink { MailboxesView(me: me) } label: {
                    HGIconLabel(title: me.role == "admin" ? "Postfächer" : "Meine Postfächer", symbol: "envelope", color: Persona.key("communication").color)
                }
                if me.role == "admin" {
                    NavigationLink { AccountsView(me: me) } label: { HGIconLabel(title: "Konten und Empfänger", symbol: "eurosign.bank.building", color: Persona.key("finance").color) }
                    NavigationLink { ContractsView() } label: { HGIconLabel(title: "Verträge und Kredite", symbol: "doc.text.magnifyingglass", color: Persona.key("finance").color) }
                    NavigationLink { TradingView() } label: { HGIconLabel(title: "Trading (Spielgeld)", symbol: "chart.line.uptrend.xyaxis", color: Persona.key("finance").color) }
                } else {
                    NavigationLink { AccountsView(me: me) } label: { HGIconLabel(title: "Meine Konten", symbol: "eurosign.bank.building", color: Persona.key("finance").color) }
                }
                // Der Admin verbindet seinen iCloud-Zugang oben unter „Kalender“
                if me.role != "admin" {
                    NavigationLink { MyICloudView() } label: { HGIconLabel(title: "Mein iCloud-Kalender", symbol: "calendar.badge.clock", color: Persona.key("family").color) }
                }
                NavigationLink { SystemStatusView() } label: { HGIconLabel(title: "Systemstatus", symbol: "stethoscope", color: Persona.key("it").color) }
            } header: {
                Text(me.role == "admin" ? "Post und Geld" : "Meine Post, Konten und Kalender")
            } footer: {
                if me.role != "admin" {
                    Text("Eigene Konten und dein iCloud-Kalender sind nur für dich sichtbar.")
                }
            }
            if me.role == "admin" {
                Section {
                    NavigationLink { SmartHomeView() } label: { HGIconLabel(title: "Smart Home", symbol: "house", color: Persona.key("household").color) }
                    NavigationLink { TvView() } label: { HGIconLabel(title: "Fernseher", symbol: "tv", color: Persona.key("tv").color) }
                    NavigationLink { NetworkPcView() } label: { HGIconLabel(title: "Netzwerk und PC", symbol: "desktopcomputer", color: Persona.key("it").color) }
                } header: {
                    Text("Geräte")
                } footer: {
                    Text("Passwörter werden nur auf dem Home-Assistant-Server gespeichert und nie wieder angezeigt")
                }
            }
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
