import SwiftUI

/// Liste früherer Gespräche – antippen öffnet und setzt das Gespräch fort.
struct ConversationsView: View {
    @Environment(AuthService.self) private var auth
    @Environment(\.dismiss) private var dismiss
    var onOpen: (String, [ChatMessage]) -> Void

    @State private var items: [APIClient.ConversationInfo] = APIClient.cachedConversations() ?? []
    @State private var loaded = APIClient.cachedConversations() != nil
    @State private var error: String?
    @State private var opening: String?

    var body: some View {
        NavigationStack {
            List {
                if let error { Text(error).foregroundStyle(.red) }
                if loaded && items.isEmpty && error == nil {
                    ContentUnavailableView("Noch keine Gespräche", systemImage: "bubble.left.and.bubble.right",
                                           description: Text("Gespräche erscheinen hier, sobald du dem Hausgeist schreibst"))
                }
                // Nach Bereich gegliedert (Fach-Agent), Bereiche nach letzter Aktivität
                ForEach(sections, id: \.name) { section in
                    Section {
                        ForEach(section.items) { c in row(c) }
                    } header: {
                        let p = Persona.from(category: section.name)
                        HStack(spacing: HG.s8) {
                            AgentAvatar(persona: p, size: 24)
                            Text(p.name).font(HG.title).foregroundStyle(.primary)
                            Text(p.role).font(HG.caption).foregroundStyle(.secondary)
                        }
                        .textCase(nil)
                        .padding(.bottom, 2)
                    }
                }
            }
            .hgCanvas()
            .navigationTitle("Verlauf")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button("Schließen") { dismiss() } } }
            .task { await load() }
            .refreshable { await load() }
        }
    }

    private var sections: [(name: String, items: [APIClient.ConversationInfo])] {
        var order: [String] = []
        var groups: [String: [APIClient.ConversationInfo]] = [:]
        for c in items {
            // Alte und neue Bereichsnamen zusammenführen
            let k = Persona.from(category: c.category).label
            if groups[k] == nil { order.append(k) }
            groups[k, default: []].append(c)
        }
        return order.map { ($0, groups[$0] ?? []) }
    }

    @ViewBuilder private func row(_ c: APIClient.ConversationInfo) -> some View {
        Button { Task { await open(c) } } label: {
            HStack {
                VStack(alignment: .leading, spacing: 3) {
                    Text(c.title).font(HG.body).foregroundStyle(.primary).lineLimit(2)
                    Text(subtitle(c)).font(HG.caption).foregroundStyle(.secondary)
                }
                Spacer()
                if opening == c.id { ProgressView() }
                else if c.current { Image(systemName: "checkmark").foregroundStyle(.tint) }
            }
        }
        .buttonStyle(.plain)
        .swipeActions {
            Button("Löschen", systemImage: "trash", role: .destructive) { Task { await delete(c) } }
        }
    }

    static func icon(_ category: String) -> String {
        // Neue Bezeichnungen „Name (Aufgabe)“ und frühere Bereichsnamen
        let c = category.lowercased()
        func has(_ keys: String...) -> Bool { keys.contains { c.contains($0) } }
        if has("finanzen", "trading") { return "eurosign.circle" }
        if has("dokumente") { return "doc.text" }
        if has("einkauf") { return "cart" }
        if has("post", "mail") { return "envelope" }
        if has("haushalt", "haus") { return "house" }
        if has("fernseh") { return "tv" }
        if has("familie") { return "calendar" }
        if has("projekte", "business") { return "briefcase" }
        if has("(it)", "it & computer") { return "desktopcomputer" }
        if has("recherche") { return "magnifyingglass" }
        return "bubble.left.and.bubble.right"
    }

    private func subtitle(_ c: APIClient.ConversationInfo) -> String {
        let when = c.date.map { $0.formatted(.relative(presentation: .named)) } ?? ""
        return "\(when) · \(c.messages) Nachrichten"
    }

    private func load() async {
        do {
            items = try await APIClient(auth: auth).conversations()
            error = nil
        } catch { self.error = error.localizedDescription }
        loaded = true
    }

    private func open(_ c: APIClient.ConversationInfo) async {
        opening = c.id; defer { opening = nil }
        let api = APIClient(auth: auth)
        do {
            // Beides gleichzeitig statt nacheinander
            async let msgs = api.conversationMessages(c.id)
            async let opened: Void = api.openConversation(c.id)
            let (m, _) = try await (msgs, opened)
            onOpen(c.id, m)
            dismiss()
        } catch { self.error = error.localizedDescription }
    }

    private func delete(_ c: APIClient.ConversationInfo) async {
        do {
            try await APIClient(auth: auth).deleteConversation(c.id)
            items.removeAll { $0.id == c.id }
            if c.current { UserDefaults.standard.removeObject(forKey: "conversationId") }
        } catch { self.error = error.localizedDescription }
    }
}
