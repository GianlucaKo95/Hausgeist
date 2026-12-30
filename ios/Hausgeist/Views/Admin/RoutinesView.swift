import SwiftUI

struct RoutinesView: View {
    @Environment(AuthService.self) private var auth
    @State private var dailyBrief = "07:30"
    @State private var briefOn = true
    @State private var eveningCheck = "18:00"
    @State private var calendarInsights = true
    @State private var departures = true
    @State private var bufferMin = 10
    @State private var travelMode = "car"
    @State private var mailTriage = true
    @State private var mailTimes = "07:00, 12:00, 15:00, 19:00"
    @State private var weeklyOffers = true
    @State private var proactive = ProactiveSettings(enabled: true, max_per_day: 3, quiet_start: "21:30", quiet_end: "07:00", times: ["11:30", "16:30", "19:15"])
    @State private var proactiveTimes = "11:30, 16:30, 19:15"
    @State private var autopilot = AutopilotSettings(enabled: true, purchase_limit_eur: 100)
    @State private var paperlessURL = ""
    @State private var paperlessToken = ""
    @State private var tokenSet = false
    @State private var pushEnabled = false
    @State private var error: String?
    @State private var info: String?
    @State private var loaded = false

    var body: some View {
        Form {
            AgentHeaderSection("koordinator", "Ich plane den Tag, schicke das Briefing und lege Dokumente ab")
            ErrorBanner(text: error)
            if let info { Section { Label(info, systemImage: "checkmark.circle").foregroundStyle(.green) } }

            Section {
                Toggle("Tagesbriefing", isOn: $briefOn)
                if briefOn {
                    DatePicker("Uhrzeit", selection: timeBinding($dailyBrief), displayedComponents: .hourAndMinute)
                }
                Toggle("Mail-Überblick", isOn: $mailTriage)
                if mailTriage {
                    LabeledContent("Uhrzeiten") {
                        TextField("07:00, 12:00", text: $mailTimes).multilineTextAlignment(.trailing).keyboardType(.numbersAndPunctuation)
                    }
                }
            } header: {
                Text("Morgens")
            } footer: {
                Text("Fristen, Termine des Tages, fällige Aufgaben, offene Freigaben und wichtige Mails.")
            }

            Section {
                Toggle("Aus dem Kalender vorausdenken", isOn: $calendarInsights)
                if calendarInsights {
                    DatePicker("Abendliche Prüfung", selection: timeBinding($eveningCheck), displayedComponents: .hourAndMinute)
                }
            } footer: {
                Text("Erinnert z. B. am Vorabend an die Mülltonne oder vor Geburtstagen an Geschenke.")
            }

            Section {
                Toggle("Autopilot", isOn: $autopilot.enabled)
                if autopilot.enabled {
                    Stepper("Käufe ohne Freigabe bis \(Int(autopilot.purchase_limit_eur)) €", value: $autopilot.purchase_limit_eur, in: 0...1000, step: 10)
                }
            } header: {
                Text("Selbst erledigen")
            } footer: {
                Text("Was du im Chat oder per Wecker beauftragst, erledigt der Hausgeist ohne Freigabe und meldet „Erledigt“ – Mails senden, Termine anderer, Bestellungen und Buchungen bis zum Limit, Geräte, FRITZ!Box. Immer mit Freigabe: Überweisungen, PC-Befehle, Schlösser und Alarmanlage, Autotüren und -fenster sowie alles, was aus Hintergrund-Routinen (Mail-Überblick, Post-Eingang, Mitdenk-Runden) entsteht.")
            }

            Section {
                Toggle("Von sich aus melden", isOn: $proactive.enabled)
                if proactive.enabled {
                    Stepper("Höchstens \(proactive.max_per_day) pro Tag", value: $proactive.max_per_day, in: 1...10)
                    DatePicker("Nachtruhe ab", selection: timeBinding($proactive.quiet_start), displayedComponents: .hourAndMinute)
                    DatePicker("Nachtruhe bis", selection: timeBinding($proactive.quiet_end), displayedComponents: .hourAndMinute)
                    TextField("Mitdenk-Runden, z. B. 11:30, 16:30, 19:15", text: $proactiveTimes)
                        .keyboardType(.numbersAndPunctuation)
                }
            } header: {
                Text("Mitdenken")
            } footer: {
                Text("Der Hausgeist schaut zu diesen Zeiten über Termine, Wetter, Mails, Fristen, Haus und Auto und meldet sich nur, wenn er konkret helfen kann. Dazu kommen Hinweise wie Regen vor einem Termin, Frost fürs Auto, Akku vor langen Fahrten, Geburtstage und Nachhaken offener Punkte. Mit „Hilfreich“ / „Nicht nötig“ in der Mitteilung lernt er, was dir wichtig ist. Das Limit gilt pro Person; Briefing und Erinnerungen zählen nicht mit.")
            }

            Section {
                Toggle("Rechtzeitig losfahren", isOn: $departures)
                if departures {
                    Picker("Unterwegs", selection: $travelMode) {
                        Text("Auto").tag("car"); Text("Fahrrad").tag("bike"); Text("zu Fuß").tag("foot")
                    }
                    Stepper("Puffer \(bufferMin) Min.", value: $bufferMin, in: 0...60, step: 5)
                }
            } header: {
                Text("Termine")
            } footer: {
                Text("Vor Terminen mit Ort meldet sich der Hausgeist, wann du losmusst – nach Fahrzeit von deinem aktuellen Standort (Standort in den Einstellungen einschalten).")
            }

            Section {
                Toggle("Prospekt-Angebote am Montag", isOn: $weeklyOffers)
            } header: {
                Text("Einkauf")
            }

            Section {
                TextField("http://…:8000", text: $paperlessURL).keyboardType(.URL).textInputAutocapitalization(.never).autocorrectionDisabled()
                SecureField(tokenSet ? "API-Token (unverändert lassen)" : "API-Token", text: $paperlessToken)
            } header: {
                Text("Paperless-ngx")
            } footer: {
                Text("Optional: Rechnungen, Verträge und Scans werden dort abgelegt. Das Token findest du in Paperless unter Profil.")
            }

            Section {
                LabeledContent("Push über die Hausgeist-App", value: pushEnabled ? "aktiv" : "nicht eingerichtet")
            } footer: {
                if !pushEnabled { Text("Dafür in der Add-on-Konfiguration den APNs-Schlüssel eintragen (einmalig).") }
            }
        }
        .hgCanvas()
        .navigationTitle("Routinen & Ablage")
        .toolbar { Button("Sichern") { Task { await save() } }.disabled(!loaded) }
        .task { await load() }
    }

    private func load() async {
        do {
            let s = try await APIClient(auth: auth).adminSettings()
            briefOn = !s.daily_brief.isEmpty
            dailyBrief = s.daily_brief.isEmpty ? "07:30" : s.daily_brief
            eveningCheck = s.evening_check.isEmpty ? "18:00" : s.evening_check
            calendarInsights = s.calendar_insights; mailTriage = s.mail_triage; weeklyOffers = s.weekly_offers
            if let t = s.mail_check_times { mailTimes = t.joined(separator: ", ") }
            departures = s.departure_alerts ?? true; bufferMin = s.departure_buffer_min ?? 10; travelMode = s.travel_mode ?? "car"
            if let p = s.proactive { proactive = p; proactiveTimes = p.times.joined(separator: ", ") }
            if let a = s.autopilot { autopilot = a }
            paperlessURL = s.paperless_url; tokenSet = s.paperless_token_set; pushEnabled = s.push_enabled
            loaded = true
        } catch { self.error = error.localizedDescription }
    }

    private func save() async {
        do {
            var pro = proactive
            pro.times = proactiveTimes.split(separator: ",").map { $0.trimmingCharacters(in: .whitespaces) }
                .filter { $0.range(of: #"^([01]\d|2[0-3]):[0-5]\d$"#, options: .regularExpression) != nil }
            try await APIClient(auth: auth).saveSettings(SettingsPatch(
                daily_brief: briefOn ? dailyBrief : "", evening_check: eveningCheck,
                mail_triage: mailTriage, weekly_offers: weeklyOffers, calendar_insights: calendarInsights,
                paperless_url: paperlessURL.trimmingCharacters(in: .whitespaces),
                paperless_token: paperlessToken.isEmpty ? nil : paperlessToken,
                departure_alerts: departures, departure_buffer_min: bufferMin, travel_mode: travelMode,
                mail_check_times: mailTimes.split(separator: ",").map { $0.trimmingCharacters(in: .whitespaces) }.filter { !$0.isEmpty },
                proactive: pro, autopilot: autopilot))
            if !paperlessToken.isEmpty { tokenSet = true; paperlessToken = "" }
            info = "Gespeichert"
            error = nil
        } catch { self.error = error.localizedDescription }
    }
}
