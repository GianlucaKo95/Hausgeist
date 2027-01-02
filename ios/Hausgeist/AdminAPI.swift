import Foundation

// MARK: - Modelle der Verwaltung

struct CalendarOwner: Codable, Hashable {
    var name: String
    var owner: String
    /// Vom Hausgeist nicht beachten (keine Termine, Hinweise, Losfahr-Erinnerungen)
    var ignored: Bool? = nil
}

struct CalendarFeed: Codable, Hashable, Identifiable {
    var id: String { url }
    var name: String
    var url: String
    var owner: String
}

struct BringListConfig: Codable, Hashable, Identifiable {
    var id: String { list_uuid ?? entity_id ?? name }
    var name: String
    var list_uuid: String?
    var entity_id: String?
    var stores: [String]
    var `default`: Bool
}

struct BringAccountInfo: Codable, Hashable { var email: String; var password_set: Bool }
struct AlpacaInfo: Codable, Hashable { var key_id: String; var secret_set: Bool }
struct AlpacaSave: Encodable { var key_id: String; var secret: String? }
struct BringAccountSave: Encodable { var email: String; var password: String? }
struct BringRemoteList: Decodable, Hashable, Identifiable { var id: String { listUuid }; let listUuid: String; let name: String }

struct HaCalendar: Codable, Hashable, Identifiable {
    var id: String { entity_id }
    var name: String
    var entity_id: String
    var owner: String
}

struct EnergySensors: Codable, Hashable {
    var pv_power: String?
    var battery_soc: String?
    var battery_power: String?
    var grid_power: String?
    var house_power: String?
}

struct AdminSettings: Codable {
    var icloud_user: String
    var icloud_password_set: Bool
    var calendars: [CalendarOwner]
    var calendar_feeds: [CalendarFeed]
    var ha_calendars: [HaCalendar]
    var ha_entities: [String]
    var energy: EnergySensors
    var daily_brief: String
    var evening_check: String
    var mail_triage: Bool
    var weekly_offers: Bool
    var calendar_insights: Bool
    var paperless_url: String
    var paperless_token_set: Bool
    var push_enabled: Bool
    // ab Server 0.9.0
    var payment_mode: String?
    var fints_product_id: String?
    var banks: [BankLogin]?
    var bring_lists: [BringListConfig]?
    var fritzbox: FritzInfo?
    var pc: PcConfig?
    var pc_public_key: String?
    var departure_alerts: Bool?
    var departure_buffer_min: Int?
    var travel_mode: String?
    var bring: BringAccountInfo?
    var mail_check_times: [String]?
    var pcs: [PcConfig]?
    var alpaca: AlpacaInfo?
    var proactive: ProactiveSettings?
    var bank_sync: Bool?
    var autopilot: AutopilotSettings?
}

/// Autopilot: selbst beauftragte Aktionen ohne Freigabe (außer Überweisungen, PC-Befehle, Schlösser, Autotüren/-fenster).
struct AutopilotSettings: Codable, Hashable {
    var enabled: Bool
    var purchase_limit_eur: Double
}

/// Kontostände und Umsätze (vom Hausgeist zweimal täglich gelesen).
struct BankOverview: Decodable {
    struct Account: Decodable, Identifiable, Hashable {
        var id: String { account_id }
        let account_id: String
        let label: String
        let iban: String
        let personal: Bool
        let balance_cents: Int?
        let available_cents: Int?
        let fetched_at: String?
        let status: String
        let error: String?
    }
    struct Upcoming: Decodable, Hashable {
        let name: String; let amount_cents: Int; let date: String; let account: String; let interval: String
    }
    struct Recurring: Decodable, Hashable {
        let name: String; let amount_cents: Int; let previous_cents: Int?; let interval: String
        let last_date: String; let next_date: String; let account: String
    }
    let enabled: Bool
    let accounts: [Account]
    let upcoming: [Upcoming]
    let recurring: [Recurring]
}

/// Ausgaben eines Monats mit Kategorie je Buchung.
struct SpendingMonth: Decodable {
    struct Tx: Decodable, Identifiable, Hashable {
        let id: String
        let date: String
        let amount_cents: Int
        let name: String
        let purpose: String
        let account: String
        let category: String
        /// du · gelernt · regel · ki
        let source: String?
    }
    struct Row: Decodable, Hashable { let category: String; let cents: Int; let count: Int }
    let month: String
    let months: [String]
    let categories: [String]
    let transactions: [Tx]
    let summary: [Row]
}

struct BankTx: Decodable, Identifiable, Hashable {
    let id: String
    let date: String
    let amount_cents: Int
    let name: String
    let purpose: String
    let debit_order: Bool
}

/// Von sich aus melden: Mitdenk-Runden, Hinweise, Nachhaken – mit Tagesbudget und Nachtruhe.
struct ProactiveSettings: Codable, Hashable {
    var enabled: Bool
    var max_per_day: Int
    var quiet_start: String
    var quiet_end: String
    var times: [String]
}

struct FritzInfo: Codable, Hashable { var host: String; var user: String; var password_set: Bool }
struct FritzSave: Encodable { var host: String; var user: String; var password: String? }
struct PcConfig: Codable, Hashable, Identifiable { var id: String { name + host }; var name: String; var host: String; var port: Int; var user: String; var mac: String }
struct DiscoveredPc: Decodable, Hashable, Identifiable {
    var id: String { mac + ip }
    let name: String; let ip: String; let mac: String; let active: Bool; let connection: String
    let windows: Bool?; let ssh: Bool; let configuredAs: String?
}
struct TestResult: Decodable { let ok: Bool; let message: String?; let model: String?; let firmware: String?; let devices: Int? }

struct BankLogin: Codable, Identifiable, Hashable {
    var id: String { bank }
    var bank: String
    var name: String
    var default_url: String
    var login: String
    var url: String
    var pin_set: Bool
    var blz: String? = nil
    /// Persönlicher Zugang (nur für diese Person sichtbar)
    var personal: Bool? = nil
    var tan_medium: String? = nil
}

struct BankLoginSave: Encodable {
    var login: String
    var pin: String?
    var url: String?
    var fints_product_id: String?
    var name: String? = nil
    var blz: String? = nil
    var async: Bool? = nil
    /// Nur beim Anlegen durch den Admin: Zugang nur für mich
    var personal: Bool? = nil
    var tan_medium: String? = nil
}

/// Eigener iCloud-Kalender (nur für mich sichtbar).
struct MyICloud: Decodable {
    let user: String
    let password_set: Bool
    let prefix: String?
    let calendars: [String]
    /// Geteilte Kalender, die schon über den Haushalts-Zugang kommen (ausgeblendet)
    var shared: [String]? = nil
    /// Eigene Kalender, die der Hausgeist nicht beachtet
    var ignored: [String]? = nil
}

/// Eintrag aus dem Institutsverzeichnis (jede deutsche Bank mit FinTS).
struct DirectoryBank: Decodable, Identifiable, Hashable {
    var id: String { blz }
    let blz: String
    let name: String
    let bic: String
    let url: String
    let location: String
}

struct BankTestResult: Decodable {
    struct Account: Codable, Hashable { let iban: String; let name: String? }
    let accounts: [Account]
    let tanMethods: [String]
    /// Konten, die der Hausgeist gleich übernommen hat
    var imported: Int? = nil
}

/// Nur gesetzte Felder werden geschickt (JSONEncoder lässt nil weg).
struct SettingsPatch: Encodable {
    var icloud_user: String?
    var icloud_app_password: String?
    var calendars: [CalendarOwner]?
    var calendar_feeds: [CalendarFeed]?
    var ha_calendars: [HaCalendar]?
    var ha_entities: [String]?
    var energy: EnergySensors?
    var daily_brief: String?
    var evening_check: String?
    var mail_triage: Bool?
    var weekly_offers: Bool?
    var calendar_insights: Bool?
    var paperless_url: String?
    var paperless_token: String?
    var payment_mode: String?
    var fints_product_id: String?
    var bring_lists: [BringListConfig]?
    var fritzbox: FritzSave?
    var pc: PcConfig?
    var departure_alerts: Bool?
    var departure_buffer_min: Int?
    var travel_mode: String?
    var bring: BringAccountSave?
    var mail_check_times: [String]?
    var pcs: [PcConfig]?
    var alpaca: AlpacaSave?
    var proactive: ProactiveSettings?
    var bank_sync: Bool?
    var autopilot: AutopilotSettings?
}

struct Mailbox: Codable, Identifiable, Hashable {
    var id: String { name }
    var name: String
    var host: String
    var port: Int
    var tls: Bool
    var user: String
    var folder: String?
    var smtp_host: String?
    var smtp_port: Int?
    var from_name: String?
    var password_set: Bool
    var owner_id: String?
    var visibility: String
    var scope: String
}

/// Ordner eines Postfachs und ob der Hausgeist ihn liest
struct MailFolderChoice: Decodable, Identifiable, Hashable {
    var id: String { path }
    let path: String
    let name: String
    let system: Bool
    let selected: Bool
}

struct MailboxSave: Encodable {
    var original_name: String?
    var name: String
    var host: String
    var port: Int
    var tls: Bool
    var user: String
    var password: String?
    var folder: String?
    var smtp_host: String?
    var smtp_port: Int?
    var from_name: String?
    var owner_id: String?
    var visibility: String
    var scope: String
    /// Ordner, die der Hausgeist liest (nil = Auswahl unverändert lassen)
    var watch_folders: [String]? = nil
}

struct MailboxTestResult: Decodable {
    let ok: Bool
    let folders: [String]
    let smtp: String
}

struct Person: Codable, Identifiable, Hashable {
    var id: String
    var name: String
    var role: String
    var email: String?
    var approval_limit_cents: Int
    var has_login: Bool

    init(id: String, name: String, role: String, email: String?, approval_limit_cents: Int, has_login: Bool) {
        self.id = id; self.name = name; self.role = role; self.email = email
        self.approval_limit_cents = approval_limit_cents; self.has_login = has_login
    }

    // Tolerant dekodieren: fehlende oder anders getypte Felder dürfen die Liste nicht leeren.
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        name = (try? c.decode(String.self, forKey: .name)) ?? "?"
        role = (try? c.decode(String.self, forKey: .role)) ?? "adult"
        email = try? c.decodeIfPresent(String.self, forKey: .email)
        approval_limit_cents = (try? c.decode(Int.self, forKey: .approval_limit_cents))
            ?? (try? c.decode(Double.self, forKey: .approval_limit_cents)).map { Int($0) } ?? 0
        has_login = (try? c.decode(Bool.self, forKey: .has_login)) ?? false
    }
}

struct PersonSave: Encodable {
    var name: String
    var role: String
    var email: String?
    var approval_limit_euro: Double
}

struct BankAccount: Codable, Identifiable, Hashable {
    var id: String
    var label: String
    var bank: String
    var iban: String
    var holder_id: String?
    var match_names: [String]
    var is_default: Bool
    var hidden: Bool? = nil
    /// Im Hintergrund automatisch aktualisieren (nil = ältere Add-on-Version → an)
    var auto_sync: Bool? = nil
}

struct BankAccountSave: Encodable {
    var label: String
    var bank: String
    var iban: String
    var holder_id: String?
    var match_names: [String]
    var is_default: Bool
    var hidden: Bool
    var auto_sync: Bool
}

struct Payee: Codable, Identifiable, Hashable {
    var id: String
    var name: String
    var ibans: [String]
    var default_account_id: String?
}

struct PayeeSave: Encodable {
    var name: String
    var iban: String
    var default_account_id: String?
}

struct HAEntity: Codable, Identifiable, Hashable {
    var id: String { entity_id }
    var entity_id: String
    var domain: String
    var state: String
    var name: String
    var unit: String?
}

private struct OK: Decodable { let ok: Bool }
private struct ICloudTest: Decodable { let ok: Bool; let calendars: [String] }

// MARK: - Aufrufe

extension APIClient {
    func adminSettings() async throws -> AdminSettings {
        if AppConfig.isDemo { return DemoAdmin.settings }
        return try await request("api/admin/settings")
    }

    func saveSettings(_ patch: SettingsPatch) async throws {
        if AppConfig.isDemo { return }
        let _: OK = try await request("api/admin/settings", method: "PUT", body: patch)
    }

    func testICloud(user: String, password: String) async throws -> [String] {
        if AppConfig.isDemo { return ["Familie", "Gianluca", "Annika", "Arbeit"] }
        let r: ICloudTest = try await request("api/admin/icloud/test", method: "POST",
                                              body: ["icloud_user": user, "icloud_app_password": password])
        return r.calendars
    }

    func saveBankLogin(bank: String, _ b: BankLoginSave) async throws {
        if AppConfig.isDemo { return }
        let _: OK = try await request("api/admin/banks/\(bank)", method: "PUT", body: b)
    }

    /// Neuen Bankzugang anlegen (beliebige Bank, über die Bankleitzahl). Liefert den Schlüssel des Zugangs.
    @discardableResult
    func createBankLogin(_ b: BankLoginSave) async throws -> String? {
        if AppConfig.isDemo { return nil }
        struct R: Decodable { let bank: String? }
        let r: R = try await request("api/admin/banks", method: "POST", body: b)
        return r.bank
    }

    /// Bankzugänge, die ich sehe (Admin: gemeinsame und eigene, sonst nur eigene).
    func banks() async throws -> [BankLogin] {
        if AppConfig.isDemo { return DemoAdmin.settings.banks ?? [] }
        struct R: Decodable { let banks: [BankLogin] }
        let r: R = try await request("api/admin/banks")
        return r.banks
    }

    /// Beim Verbindungstest gefundene Konten übernehmen. Liefert die Zahl neu angelegter Konten.
    func importBankAccounts(bank: String, _ accounts: [BankTestResult.Account]) async throws -> Int {
        if AppConfig.isDemo { return accounts.count }
        struct Body: Encodable { let accounts: [BankTestResult.Account] }
        struct R: Decodable { let imported: Int }
        let r: R = try await request("api/admin/banks/\(bank)/import", method: "POST", body: Body(accounts: accounts))
        return r.imported
    }

    func myICloud() async throws -> MyICloud {
        if AppConfig.isDemo { return MyICloud(user: "", password_set: false, prefix: nil, calendars: []) }
        return try await request("api/admin/me/icloud")
    }

    func saveMyICloud(user: String, password: String) async throws -> [String] {
        if AppConfig.isDemo { return ["Privat", "Sport"] }
        struct Body: Encodable { let user: String; let app_password: String? }
        struct R: Decodable { let calendars: [String] }
        let r: R = try await request("api/admin/me/icloud", method: "PUT", body: Body(user: user, app_password: password.isEmpty ? nil : password))
        return r.calendars
    }

    func setMyICloudIgnored(_ names: [String]) async throws {
        if AppConfig.isDemo { return }
        struct Body: Encodable { let ignored: [String] }
        let _: OK = try await request("api/admin/me/icloud/ignored", method: "PUT", body: Body(ignored: names))
    }

    func deleteMyICloud() async throws {
        if AppConfig.isDemo { return }
        let _: OK = try await request("api/admin/me/icloud", method: "DELETE")
    }

    /// Bank im Verzeichnis suchen: Name, Ort, BIC, Bankleitzahl oder IBAN.
    func searchBanks(_ q: String) async throws -> [DirectoryBank] {
        if AppConfig.isDemo { return [DirectoryBank(blz: "35050000", name: "Sparkasse Duisburg", bic: "DUISDE33XXX", url: "https://banking-rl4.s-fints-pt-rl.de/fints30", location: "Duisburg")] }
        struct R: Decodable { let banks: [DirectoryBank] }
        let enc = q.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) ?? q
        let r: R = try await request("api/admin/banks/search?q=\(enc)")
        return r.banks
    }

    func deleteBankLogin(bank: String) async throws {
        if AppConfig.isDemo { return }
        let _: OK = try await request("api/admin/banks/\(bank)", method: "DELETE")
    }

    func testBank(bank: String, _ b: BankLoginSave, onApproval: (@MainActor () -> Void)? = nil) async throws -> BankTestResult {
        if AppConfig.isDemo {
            return BankTestResult(accounts: [.init(iban: "DE02120300000000202051", name: "Girokonto")], tanMethods: ["DKB-App", "chipTAN"])
        }
        // Test läuft auf dem Hausgeist im Hintergrund; die App fragt nach. So reißt nichts ab,
        // während man in der Banking-App freigibt.
        struct Started: Decodable { let job: String }
        struct JobState: Decodable { let status: String; let approval: Bool; let result: BankTestResult?; let error: String? }
        var body = b
        body.async = true
        let started: Started = try await request("api/admin/banks/\(bank)/test", method: "POST", body: body)
        var announced = false
        for _ in 0..<400 {
            try await Task.sleep(nanoseconds: 2_000_000_000)
            let state: JobState
            do { state = try await request("api/admin/banks/test-jobs/\(started.job)") }
            catch APIError.offline { continue }
            if state.approval && !announced { announced = true; await onApproval?() }
            switch state.status {
            case "done":
                if let r = state.result { return r }
                throw APIError.http(500, "Leere Antwort")
            case "error":
                throw APIError.http(400, state.error ?? "Test fehlgeschlagen")
            default: continue
            }
        }
        throw APIError.http(408, "Der Test dauert ungewöhnlich lange – bitte später erneut versuchen")
    }

    func systemStatus() async throws -> SystemStatus {
        if AppConfig.isDemo { return SystemStatus(version: "demo", started_at: ISO8601DateFormatter().string(from: Date()), cost_today_usd: 0.12, budget_usd: 1, banks: [], areas: []) }
        return try await request("api/admin/status")
    }

    func bankOverview() async throws -> BankOverview {
        if AppConfig.isDemo { return BankOverview(enabled: true, accounts: [], upcoming: [], recurring: []) }
        return try await request("api/admin/bank/overview")
    }

    func spending(month: String?) async throws -> SpendingMonth {
        let q = month.map { "?month=\($0)" } ?? ""
        return try await request("api/admin/bank/spending\(q)")
    }

    /// Buchung selbst einordnen; similar = auch alle Buchungen desselben Händlers. nil setzt zurück.
    func setSpendingCategory(tx: String, category: String?, similar: Bool) async throws {
        struct Body: Encodable { let tx_id: String; let category: String?; let scope: String }
        let _: OK = try await request("api/admin/bank/spending/category", method: "PUT", body: Body(tx_id: tx, category: category, scope: similar ? "similar" : "one"))
    }

    func bankTransactions(account: String, days: Int = 90) async throws -> [BankTx] {
        if AppConfig.isDemo { return [] }
        struct R: Decodable { let transactions: [BankTx] }
        let r: R = try await request("api/admin/bank/transactions?account=\(account)&days=\(days)")
        return r.transactions
    }

    /// Umsätze jetzt abrufen (läuft auf dem Hausgeist; bei Bedarf Freigabe in der Banking-App).
    func refreshBank(account: String, onApproval: (@MainActor () -> Void)? = nil) async throws -> Int {
        if AppConfig.isDemo { return 0 }
        struct Body: Encodable { let account_id: String }
        struct Started: Decodable { let job: String }
        struct Result: Decodable { let fresh: Int }
        struct JobState: Decodable { let status: String; let approval: Bool; let result: Result?; let error: String? }
        let started: Started = try await request("api/admin/bank/refresh", method: "POST", body: Body(account_id: account))
        var announced = false
        for _ in 0..<400 {
            try await Task.sleep(nanoseconds: 2_000_000_000)
            let state: JobState
            do { state = try await request("api/admin/banks/test-jobs/\(started.job)") }
            catch APIError.offline { continue }
            if state.approval && !announced { announced = true; await onApproval?() }
            switch state.status {
            case "done": return state.result?.fresh ?? 0
            case "error": throw APIError.http(400, state.error ?? "Abruf fehlgeschlagen")
            default: continue
            }
        }
        throw APIError.http(408, "Der Abruf dauert ungewöhnlich lange – bitte später erneut versuchen")
    }

    struct EnergyDetection: Decodable { let pick: EnergySensors; let fromDashboard: Bool }

    func detectEnergy() async throws -> EnergyDetection {
        if AppConfig.isDemo { return EnergyDetection(pick: EnergySensors(pv_power: "sensor.inverter_input_power", battery_soc: "sensor.battery_soc", battery_power: "sensor.battery_power", grid_power: "sensor.grid_power", house_power: "sensor.house_power"), fromDashboard: true) }
        return try await request("api/admin/energy/detect", method: "POST", body: [String: String]())
    }

    func testBring(email: String, password: String?) async throws -> [BringRemoteList] {
        if AppConfig.isDemo { return [BringRemoteList(listUuid: "11111111-1111-1111-1111-111111111111", name: "Zuhause"), BringRemoteList(listUuid: "22222222-2222-2222-2222-222222222222", name: "Party")] }
        struct B: Encodable { let email: String; let password: String? }
        struct R: Decodable { let lists: [BringRemoteList] }
        let r: R = try await request("api/admin/bring/test", method: "POST", body: B(email: email, password: password))
        return r.lists
    }

    func testFritz() async throws -> TestResult {
        if AppConfig.isDemo { return TestResult(ok: true, message: nil, model: "FRITZ!Box 7590 AX", firmware: "8.02", devices: 23) }
        return try await request("api/admin/fritzbox/test", method: "POST", body: [String: String]())
    }

    func testPc(name: String? = nil) async throws -> TestResult {
        if AppConfig.isDemo { return TestResult(ok: true, message: "luca-pc\\luca\nLUCA-PC\nMicrosoft Windows 11 Pro", model: nil, firmware: nil, devices: nil) }
        return try await request("api/admin/pc/test", method: "POST", body: ["name": name ?? ""])
    }

    func discoverPcs() async throws -> [DiscoveredPc] {
        if AppConfig.isDemo {
            return [DiscoveredPc(name: "DESKTOP-4KQ7P2L", ip: "192.168.178.20", mac: "AA:BB:CC:DD:EE:FF", active: true, connection: "Ethernet", windows: true, ssh: true, configuredAs: "PC"),
                    DiscoveredPc(name: "LAPTOP-AB12CD", ip: "192.168.178.31", mac: "11:22:33:44:55:66", active: true, connection: "802.11", windows: true, ssh: false, configuredAs: nil)]
        }
        struct R: Decodable { let computers: [DiscoveredPc] }
        let r: R = try await request("api/admin/pc/discover", method: "POST", body: [String: String]())
        return r.computers
    }

    func forgetPcHost(host: String? = nil) async throws {
        if AppConfig.isDemo { return }
        let _: OK = try await request("api/admin/pc/forget-host", method: "POST", body: ["host": host ?? ""])
    }

    func mailboxes() async throws -> [Mailbox] {
        if AppConfig.isDemo { return DemoAdmin.mailboxes }
        return try await request("api/admin/mailboxes")
    }

    func saveMailbox(_ m: MailboxSave) async throws {
        if AppConfig.isDemo { return }
        let _: OK = try await request("api/admin/mailboxes", method: "PUT", body: m)
    }

    func mailboxFolders(name: String) async throws -> [MailFolderChoice] {
        if AppConfig.isDemo { return [] }
        struct R: Decodable { let folders: [MailFolderChoice] }
        let enc = name.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed.subtracting(CharacterSet(charactersIn: "/"))) ?? name
        let r: R = try await request("api/admin/mailboxes/\(enc)/folders")
        return r.folders
    }

    func deleteMailbox(name: String) async throws {
        if AppConfig.isDemo { return }
        let _: OK = try await request("api/admin/mailboxes/\(name)", method: "DELETE")
    }

    func testMailbox(_ m: MailboxSave) async throws -> MailboxTestResult {
        if AppConfig.isDemo { return MailboxTestResult(ok: true, folders: ["INBOX", "Gesendet"], smtp: "ok") }
        return try await request("api/admin/mailboxes/test", method: "POST", body: m)
    }

    func people() async throws -> [Person] {
        if AppConfig.isDemo { return DemoAdmin.people }
        return try await request("api/admin/users")
    }

    func savePerson(id: String?, _ p: PersonSave) async throws {
        if AppConfig.isDemo { return }
        let _: OK = try await request(id.map { "api/admin/users/\($0)" } ?? "api/admin/users", method: id == nil ? "POST" : "PUT", body: p)
    }

    func deletePerson(id: String) async throws {
        if AppConfig.isDemo { return }
        let _: OK = try await request("api/admin/users/\(id)", method: "DELETE")
    }

    func accounts() async throws -> [BankAccount] {
        if AppConfig.isDemo { return DemoAdmin.accounts }
        return try await request("api/admin/accounts")
    }

    func saveAccount(id: String?, _ a: BankAccountSave) async throws {
        if AppConfig.isDemo { return }
        let _: OK = try await request(id.map { "api/admin/accounts/\($0)" } ?? "api/admin/accounts", method: id == nil ? "POST" : "PUT", body: a)
    }

    func deleteAccount(id: String) async throws {
        if AppConfig.isDemo { return }
        let _: OK = try await request("api/admin/accounts/\(id)", method: "DELETE")
    }

    func payees() async throws -> [Payee] {
        if AppConfig.isDemo { return [] }
        return try await request("api/admin/payees")
    }

    func savePayee(_ p: PayeeSave) async throws {
        if AppConfig.isDemo { return }
        let _: OK = try await request("api/admin/payees", method: "POST", body: p)
    }

    func deletePayee(id: String) async throws {
        if AppConfig.isDemo { return }
        let _: OK = try await request("api/admin/payees/\(id)", method: "DELETE")
    }

    func haEntities() async throws -> [HAEntity] {
        if AppConfig.isDemo { return DemoAdmin.entities }
        return try await request("api/admin/ha/entities")
    }
}

// MARK: - Beispieldaten für den Demo-Modus

enum DemoAdmin {
    static let people = [
        Person(id: "u1", name: "Gianluca", role: "admin", email: "gk@koeven.de", approval_limit_cents: 0, has_login: true),
        Person(id: "u2", name: "Annika", role: "adult", email: "annika@example.de", approval_limit_cents: 50000, has_login: true),
        Person(id: "u3", name: "Nelio", role: "child", email: nil, approval_limit_cents: 0, has_login: false),
    ]
    static let mailboxes = [
        Mailbox(name: "Privat", host: "imap.example.de", port: 993, tls: true, user: "gk@koeven.de", folder: nil,
                smtp_host: "smtp.example.de", smtp_port: 587, from_name: "Gianluca Köhni", password_set: true,
                owner_id: "u1", visibility: "private", scope: "private"),
        Mailbox(name: "Familie", host: "imap.gmail.com", port: 993, tls: true, user: "familie@example.de", folder: nil,
                smtp_host: "smtp.gmail.com", smtp_port: 587, from_name: nil, password_set: true,
                owner_id: nil, visibility: "shared", scope: "private"),
    ]
    static let accounts = [
        BankAccount(id: "a1", label: "Sparkasse Giro", bank: "sparkasse_duisburg", iban: "DE89370400440532013000",
                    holder_id: "u1", match_names: ["Köhni"], is_default: true),
        BankAccount(id: "a2", label: "DKB Giro", bank: "dkb", iban: "DE02120300000000202051",
                    holder_id: "u1", match_names: ["KoeVen"], is_default: false),
    ]
    static let entities = [
        HAEntity(entity_id: "climate.wohnzimmer", domain: "climate", state: "heat", name: "Heizung Wohnzimmer", unit: nil),
        HAEntity(entity_id: "light.kueche", domain: "light", state: "off", name: "Küche", unit: nil),
        HAEntity(entity_id: "lock.haustuer", domain: "lock", state: "locked", name: "Haustür", unit: nil),
        HAEntity(entity_id: "sensor.pv_leistung", domain: "sensor", state: "2140", name: "PV-Leistung", unit: "W"),
        HAEntity(entity_id: "sensor.speicher_soc", domain: "sensor", state: "76", name: "Speicher Ladestand", unit: "%"),
        HAEntity(entity_id: "todo.zuhause", domain: "todo", state: "4", name: "Zuhause (Bring!)", unit: nil),
        HAEntity(entity_id: "switch.waschmaschine", domain: "switch", state: "off", name: "Waschmaschine", unit: nil),
    ]
    static let settings = AdminSettings(
        icloud_user: "gk@koeven.de", icloud_password_set: true,
        calendars: [CalendarOwner(name: "Familie", owner: "shared"), CalendarOwner(name: "Gianluca", owner: "Gianluca")],
        calendar_feeds: [CalendarFeed(name: "Abfall", url: "https://example.de/abfall.ics", owner: "shared")],
        ha_calendars: [], ha_entities: ["climate.*", "light.kueche", "switch.waschmaschine", "sensor.pv_leistung"],
        energy: EnergySensors(pv_power: "sensor.pv_leistung", battery_soc: "sensor.speicher_soc"),
        daily_brief: "07:30", evening_check: "18:00", mail_triage: true, weekly_offers: true, calendar_insights: true,
        paperless_url: "", paperless_token_set: false, push_enabled: true,
        payment_mode: "dryrun", fints_product_id: "",
        banks: [
            BankLogin(bank: "sparkasse_duisburg", name: "Sparkasse Duisburg", default_url: "https://banking-rl4.s-fints-pt-rl.de/fints30", login: "gk1234", url: "", pin_set: true),
            BankLogin(bank: "deutsche_bank", name: "Deutsche Bank", default_url: "https://fints.deutsche-bank.de/", login: "", url: "", pin_set: false),
            BankLogin(bank: "dkb", name: "DKB", default_url: "https://fints.dkb.de/fints", login: "", url: "", pin_set: false),
        ],
        bring_lists: [BringListConfig(name: "Zuhause", list_uuid: "11111111-1111-1111-1111-111111111111", entity_id: nil, stores: ["Rewe", "Aldi", "dm"], default: true)],
        fritzbox: FritzInfo(host: "fritz.box", user: "hausgeist", password_set: true),
        pc: PcConfig(name: "Luca-PC", host: "192.168.178.20", port: 22, user: "luca", mac: "AA:BB:CC:DD:EE:FF"),
        pc_public_key: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIDemoSchluesselNurFuerDieVorschau hausgeist",
        pcs: [PcConfig(name: "PC", host: "192.168.178.20", port: 22, user: "luca", mac: "AA:BB:CC:DD:EE:FF")])
}
