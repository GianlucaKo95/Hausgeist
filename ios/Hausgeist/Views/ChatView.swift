import SwiftUI
import VisionKit
import PhotosUI
import UniformTypeIdentifiers

struct ChatMessage: Identifiable, Equatable, Codable {
    enum Sender: String, Codable { case me, ghost, error }
    var id = UUID()
    let sender: Sender
    let text: String
    /// Agent, der die Antwort hauptsächlich bearbeitet hat (Schlüssel wie „finance“)
    var agent: String? = nil
    /// Zeitpunkt der Nachricht (ältere gespeicherte Nachrichten haben keinen)
    var date: Date? = Date()
}

/// Zeitangaben im Chat wie bei iMessage
enum ChatTime {
    private static func f(_ format: String) -> DateFormatter {
        let d = DateFormatter(); d.locale = Locale(identifier: "de_DE"); d.dateFormat = format; return d
    }
    private static let time = f("HH:mm"), weekday = f("EEEE"), day = f("EEE, d. MMM"), full = f("EEE, d. MMM yyyy, HH:mm")

    /// „Heute 08:02“, „Gestern 21:15“, „Montag 14:30“, „Mo., 7. Dez. 14:30“
    static func separator(_ d: Date) -> String {
        let cal = Calendar.current
        let t = time.string(from: d)
        if cal.isDateInToday(d) { return "Heute \(t)" }
        if cal.isDateInYesterday(d) { return "Gestern \(t)" }
        if let days = cal.dateComponents([.day], from: cal.startOfDay(for: d), to: cal.startOfDay(for: Date())).day, days < 7 { return "\(weekday.string(from: d)) \(t)" }
        return "\(day.string(from: d)) \(t)"
    }
    static func short(_ d: Date) -> String { time.string(from: d) }
    static func long(_ d: Date) -> String { full.string(from: d) }

    /// Trenner vor Nachricht i: neuer Tag oder mehr als 15 Minuten Pause
    static func needsSeparator(_ msgs: [ChatMessage], _ i: Int) -> Date? {
        guard let d = msgs[i].date else { return nil }
        guard let prev = msgs[..<i].last(where: { $0.date != nil })?.date else { return d }
        if !Calendar.current.isDate(prev, inSameDayAs: d) || d.timeIntervalSince(prev) > 15 * 60 { return d }
        return nil
    }

    /// Server-Zeitstempel (ISO 8601, auch mit Mikrosekunden)
    static func parse(_ s: String?) -> Date? {
        guard var s else { return nil }
        if let r = s.range(of: #"\.\d+"#, options: .regularExpression) { s.replaceSubrange(r, with: String(s[r].prefix(4))) }
        let iso = ISO8601DateFormatter()
        iso.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        if let d = iso.date(from: s) { return d }
        iso.formatOptions = [.withInternetDateTime]
        return iso.date(from: s)
    }
}

/// Chatverlauf und offene Aufträge überleben das Beenden der App.
enum ChatStore {
    /// Pro App-Start nur einmal: frischer Chat (alte Gespräche bleiben im Verlauf).
    @MainActor static var startedFresh = false

    private static let historyKey = "chatHistory"
    private static let jobsKey = "pendingChatJobs"

    static func load() -> [ChatMessage] {
        guard let d = UserDefaults.standard.data(forKey: historyKey),
              let m = try? JSONDecoder().decode([ChatMessage].self, from: d) else { return [] }
        return m
    }
    static func save(_ messages: [ChatMessage]) {
        let tail = Array(messages.suffix(100))
        if let d = try? JSONEncoder().encode(tail) { UserDefaults.standard.set(d, forKey: historyKey) }
    }
    static var pendingJobs: [String] {
        get { UserDefaults.standard.stringArray(forKey: jobsKey) ?? [] }
        set { UserDefaults.standard.set(Array(Set(newValue)), forKey: jobsKey) }
    }
}

struct ChatView: View {
    @Environment(AuthService.self) private var auth
    let me: Me?

    @State private var messages: [ChatMessage] = AppConfig.isDemo ? DemoData.chat : ChatStore.load()
    @Environment(\.scenePhase) private var scenePhase
    @State private var input = ""
    @State private var busy = false
    @FocusState private var focused: Bool

    @State private var attachments: [ChatAttachment] = []
    @State private var photoItems: [PhotosPickerItem] = []
    @State private var showPhotos = false
    @State private var showScanner = false
    @State private var showFiles = false
    @State private var attachError: String?
    @State private var showHistory = false

    @State private var speech = SpeechInput()
    @State private var conversation = false
    @State private var showVoice = false
    @AppStorage("speakReplies") private var speakReplies = false
    @State private var reveal: CGFloat = 0
    /// Aufträge, auf die gerade gewartet wird – nie zweimal gleichzeitig (sonst doppelte Antwort)
    @State private var following: Set<String> = []

    var body: some View {
        NavigationStack {
            ScrollViewReader { proxy in
                ScrollView {
                    LazyVStack(alignment: .leading, spacing: HG.s16) {
                        if messages.isEmpty {
                            emptyState
                        }
                        ForEach(Array(messages.enumerated()), id: \.element.id) { i, msg in
                            if let d = ChatTime.needsSeparator(messages, i) {
                                Text(ChatTime.separator(d))
                                    .font(HG.caption).foregroundStyle(.secondary)
                                    .frame(maxWidth: .infinity)
                                    .padding(.top, i == 0 ? 0 : HG.s8)
                            }
                            bubble(msg)
                                .offset(x: reveal)
                                .overlay(alignment: .trailing) {
                                    if let d = msg.date {
                                        Text(ChatTime.short(d))
                                            .font(.caption2).monospacedDigit().foregroundStyle(.secondary)
                                            .offset(x: 56 + reveal)
                                            .opacity(Double(min(1, -reveal / 40)))
                                    }
                                }
                                .id(msg.id)
                        }
                        if busy {
                            HStack(spacing: HG.s8) {
                                GhostWorking(width: 12)
                                Text("\(chatPartner.name) kümmert sich darum …").foregroundStyle(.secondary)
                            }
                            .font(HG.caption)
                            .padding(.vertical, 4)
                            .id("busy")
                        }
                    }
                    .padding()
                }
                .simultaneousGesture(
                    // Nach links wischen zeigt die Uhrzeit jeder Nachricht (wie bei iMessage)
                    DragGesture(minimumDistance: 16)
                        .onChanged { v in
                            guard abs(v.translation.width) > abs(v.translation.height) * 1.5 else { return }
                            reveal = max(-64, min(0, v.translation.width))
                        }
                        .onEnded { _ in withAnimation(.spring(duration: 0.3)) { reveal = 0 } }
                )
                .scrollDismissesKeyboard(.immediately)
                .contentShape(Rectangle())
                .onTapGesture { focused = false }
                .onChange(of: messages) {
                    if let last = messages.last?.id { withAnimation { proxy.scrollTo(last, anchor: .bottom) } }
                }
                .onChange(of: busy) {
                    if busy { withAnimation { proxy.scrollTo("busy", anchor: .bottom) } }
                }
            }
            .background(HG.canvas.ignoresSafeArea())
            .safeAreaInset(edge: .bottom) { composer }
            .safeAreaInset(edge: .top) {
                if conversation {
                    HStack(spacing: 8) {
                        Image(systemName: speech.isListening ? "ear" : (busy ? "hourglass" : "speaker.wave.2"))
                        Text(speech.isListening ? (speech.transcript.isEmpty ? "Ich höre zu …" : speech.transcript)
                             : (busy ? "Hausgeist denkt nach …" : "Hausgeist spricht …"))
                            .lineLimit(2)
                        Spacer()
                    }
                    .font(.subheadline)
                    .padding(10)
                    .background(.thinMaterial, in: RoundedRectangle(cornerRadius: 12))
                    .padding(.horizontal)
                }
            }
            .task(id: conversation) { await conversationLoop() }
            .task {
                if AppConfig.isDemo && AppConfig.launchArg("-history") != nil { showHistory = true }
                // App über eine Mitteilung geöffnet: dieses Gespräch zeigen – nicht durch ein neues ersetzen
                if let id = PushRouting.pendingConversation {
                    PushRouting.pendingConversation = nil
                    ChatStore.startedFresh = true
                    await openConversation(id)
                    return
                }
                // Beim Start der App immer ein neues Gespräch – frühere findest du unter „Verlauf“.
                if !ChatStore.startedFresh && !AppConfig.isDemo {
                    ChatStore.startedFresh = true
                    if !messages.isEmpty { await reset() }
                    return
                }
                await resumePending()
            }
            .sheet(isPresented: $showHistory) {
                ConversationsView { _, msgs in
                    Speaker.shared.stop()
                    messages = msgs
                }
            }
            .onChange(of: scenePhase) { if scenePhase == .active { Task { await resumePending() } } }
            .onChange(of: messages) { if !AppConfig.isDemo { ChatStore.save(messages) } }
            .onChange(of: speech.transcript) {
                if !conversation && speech.isListening { input = speech.transcript }
            }
            .onDisappear {
                speech.stop()
                Speaker.shared.stop()
                conversation = false
            }
            .photosPicker(isPresented: $showPhotos, selection: $photoItems, maxSelectionCount: 5, matching: .images)
            .onChange(of: photoItems) { Task { await loadPhotos() } }
            .onReceive(NotificationCenter.default.publisher(for: .hgPrefillChat)) { note in
                if let text = note.object as? String {
                    Task {
                        if !messages.isEmpty && !busy { await reset() }
                        input = text
                        focused = true
                    }
                }
            }
            .onReceive(NotificationCenter.default.publisher(for: .hgOpenVoice)) { _ in
                if !busy { showVoice = true }
            }
            .onReceive(NotificationCenter.default.publisher(for: .hgOpenConversation)) { note in
                guard let id = note.object as? String else { return }
                if PushRouting.pendingConversation == id { PushRouting.pendingConversation = nil }
                ChatStore.startedFresh = true // kein „neues Gespräch“ mehr darüberlegen
                Task { await openConversation(id) }
            }
            .fullScreenCover(isPresented: $showVoice) {
                VoiceChatView { turns in messages.append(contentsOf: turns) }
            }
            .fullScreenCover(isPresented: $showScanner) {
                DocumentScanner(onFinish: { pages in
                    showScanner = false
                    guard !pages.isEmpty else { return }
                    add(ChatAttachment(name: AttachmentTools.timestampName("Scan", ext: "pdf"), mime: "application/pdf", data: AttachmentTools.pdf(from: pages)))
                }, onCancel: { showScanner = false })
                .ignoresSafeArea()
            }
            .fileImporter(isPresented: $showFiles, allowedContentTypes: [.pdf, .jpeg, .png], allowsMultipleSelection: true) { result in
                importFiles(result)
            }
            .alert("Anhang", isPresented: Binding(get: { attachError != nil }, set: { if !$0 { attachError = nil } })) {
                Button("OK", role: .cancel) {}
            } message: { Text(attachError ?? "") }
            .navigationTitle(chatPartner.name)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItemGroup(placement: .topBarTrailing) {
                    Button("Verlauf", systemImage: "clock.arrow.circlepath") { showHistory = true }
                        .disabled(busy)
                    Button("Neu", systemImage: "square.and.pencil") { Task { await reset() } }
                        .disabled(busy)
                }
            }
        }
    }

    private var emptyState: some View {
        VStack(alignment: .leading, spacing: HG.s24) {
            HStack(spacing: HG.s12) {
                AgentAvatar(persona: .harvey, size: 44)
                VStack(alignment: .leading, spacing: 2) {
                    Text("Was soll ich erledigen?").font(.system(size: 22, weight: .semibold))
                    Text("Ich verteile es an das richtige Teammitglied.").font(HG.caption).foregroundStyle(.secondary)
                }
            }
            VStack(alignment: .leading, spacing: HG.s8) {
                ForEach(examples, id: \.self) { ex in
                    Button {
                        input = ex.text
                        focused = true
                    } label: {
                        HStack(spacing: HG.s12) {
                            AgentAvatar(persona: .key(ex.agent), size: 28)
                            Text(ex.text)
                                .font(HG.body)
                                .foregroundStyle(.primary)
                                .multilineTextAlignment(.leading)
                            Spacer(minLength: HG.s8)
                            Image(systemName: "arrow.up.left").font(HG.caption).foregroundStyle(.tertiary)
                        }
                        .padding(HG.s12)
                        .background(HG.surface, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
                        .overlay(RoundedRectangle(cornerRadius: 16, style: .continuous).stroke(HG.hairline, lineWidth: 0.5))
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                }
            }
            Button {
                showHistory = true
            } label: {
                Label("Früheres Gespräch fortsetzen", systemImage: "clock.arrow.circlepath").font(HG.caption)
            }
        }
        .padding(.top, HG.s24)
    }

    private struct Example: Hashable { let text: String; let agent: String }

    private var examples: [Example] {
        if me?.role == "child" {
            return [Example(text: "Setz Milch auf die Einkaufsliste", agent: "shopping"), Example(text: "Welche Termine habe ich diese Woche?", agent: "family")]
        }
        return [
            Example(text: "Welche Rechnungen sind diesen Monat offen?", agent: "finance"),
            Example(text: "Welche Verträge kann ich bald kündigen?", agent: "document"),
            Example(text: "Wann lohnt sich heute die Waschmaschine mit PV-Strom?", agent: "household"),
            Example(text: "Was steht morgen im Familienkalender?", agent: "family"),
            Example(text: "Was ist heute Wichtiges in der Post?", agent: "communication"),
        ]
    }

    /// Gesprächspartner oben im Titel: der Agent, der zuletzt geantwortet hat
    /// – wurde in der letzten eigenen Nachricht jemand angesprochen („Benjamin, …“), gilt der schon vor der Antwort.
    private var chatPartner: Persona {
        let lastGhost = messages.lastIndex(where: { $0.sender == .ghost })
        if let lastMe = messages.lastIndex(where: { $0.sender == .me }), lastMe > (lastGhost ?? -1),
           let named = Persona.addressed(in: messages[lastMe].text) { return named }
        return Persona.key(lastGhost.flatMap { messages[$0].agent } ?? "koordinator")
    }

    @ViewBuilder
    private func bubble(_ msg: ChatMessage) -> some View {
        if msg.sender == .ghost {
            // Antwort mit Gesicht und Namen des Agenten
            let p = Persona.key(msg.agent ?? "koordinator")
            HStack(alignment: .top, spacing: HG.s8) {
                AgentAvatar(persona: p, size: 28)
                VStack(alignment: .leading, spacing: HG.s4) {
                    Text(p.name).font(HG.caption).foregroundStyle(p.color)
                    bubbleText(msg)
                }
                Spacer(minLength: 24)
            }
        } else {
            bubbleText(msg)
        }
    }

    private func bubbleText(_ msg: ChatMessage) -> some View {
        HStack {
            if msg.sender == .me { Spacer(minLength: 48) }
            Text(LocalizedStringKey(msg.text))
                .font(HG.body)
                .lineSpacing(2)
                .padding(.horizontal, 14)
                .padding(.vertical, 10)
                .background(background(for: msg.sender), in: UnevenRoundedRectangle(
                    topLeadingRadius: msg.sender == .me ? 18 : 6, bottomLeadingRadius: 18,
                    bottomTrailingRadius: msg.sender == .me ? 6 : 18, topTrailingRadius: 18, style: .continuous))
                .overlay {
                    if msg.sender == .ghost {
                        UnevenRoundedRectangle(topLeadingRadius: 6, bottomLeadingRadius: 18, bottomTrailingRadius: 18, topTrailingRadius: 18, style: .continuous)
                            .stroke(HG.hairline, lineWidth: 0.5)
                    }
                }
                .foregroundStyle(msg.sender == .me ? .white : .primary)
                .contentShape(.contextMenuPreview, RoundedRectangle(cornerRadius: 18))
                .contextMenu {
                    if let d = msg.date { Text(ChatTime.long(d)) }
                    Button("Kopieren", systemImage: "doc.on.doc") { UIPasteboard.general.string = Self.plain(msg.text) }
                    ShareLink(item: Self.plain(msg.text)) { Label("Teilen", systemImage: "square.and.arrow.up") }
                    if msg.sender == .ghost {
                        Button("Vorlesen", systemImage: "speaker.wave.2") { Task { await speakAndWait(msg.text) } }
                    }
                }
            if msg.sender == .error { Spacer(minLength: 48) }
        }
    }

    /// Markdown-Zeichen (**fett** usw.) fürs Kopieren entfernen.
    static func plain(_ markdown: String) -> String {
        let opts = AttributedString.MarkdownParsingOptions(interpretedSyntax: .inlineOnlyPreservingWhitespace)
        guard let a = try? AttributedString(markdown: markdown, options: opts) else { return markdown }
        return String(a.characters)
    }

    private func background(for sender: ChatMessage.Sender) -> Color {
        switch sender {
        case .me: return .accentColor
        case .ghost: return HG.surface
        case .error: return HG.critical.opacity(0.12)
        }
    }

    private var composer: some View {
        VStack(spacing: 6) {
            if !attachments.isEmpty {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack {
                        ForEach(attachments) { a in
                            HStack(spacing: 4) {
                                Image(systemName: a.icon)
                                Text(a.name).lineLimit(1)
                                Button {
                                    attachments.removeAll { $0.id == a.id }
                                } label: {
                                    Image(systemName: "xmark.circle.fill").foregroundStyle(.secondary)
                                }
                                .accessibilityLabel("Anhang entfernen")
                            }
                            .font(.footnote)
                            .padding(.horizontal, 10).padding(.vertical, 6)
                            .background(Color(.secondarySystemBackground), in: Capsule())
                        }
                    }
                    .padding(.horizontal)
                }
            }
            inputRow
        }
        .padding(.vertical, 8)
        .background(.bar)
    }

    private var inputRow: some View {
        HStack(alignment: .bottom, spacing: 4) {
            Menu {
                if VNDocumentCameraViewControllerSupported {
                    Button("Dokument scannen", systemImage: "doc.viewfinder") { showScanner = true }
                }
                Button("Foto auswählen", systemImage: "photo.on.rectangle") { showPhotos = true }
                Button("Datei (PDF) auswählen", systemImage: "folder") { showFiles = true }
            } label: {
                Image(systemName: "plus.circle.fill").font(.system(size: 28))
                    .frame(width: 44, height: 44)
            }
            .disabled(busy || me?.role == "child")
            .accessibilityLabel("Anhang hinzufügen")
            TextField("Nachricht", text: $input, axis: .vertical)
                .lineLimit(1...6)
                .focused($focused)
                .padding(.horizontal, 12)
                .padding(.vertical, 10)
                .frame(minHeight: 44)
                .background(Color(.secondarySystemBackground), in: RoundedRectangle(cornerRadius: 22))
                .padding(.horizontal, 4)
            if focused && !speech.isListening {
                // Beim Tippen: Tastatur einklappen statt Mikrofon
                Button { focused = false } label: {
                    Image(systemName: "keyboard.chevron.compact.down")
                        .font(.system(size: 22))
                        .frame(width: 44, height: 44)
                }
                .accessibilityLabel("Tastatur ausblenden")
            } else {
                Button {
                    Task { await toggleDictation() }
                } label: {
                    Image(systemName: speech.isListening && !conversation ? "mic.fill" : "mic")
                        .font(.system(size: 20))
                        .frame(width: 44, height: 44)
                        .foregroundStyle(speech.isListening && !conversation ? Color.red : Color.secondary)
                }
                .disabled(busy || conversation)
                .accessibilityLabel(speech.isListening ? "Diktat beenden" : "Diktieren")
            }
            if canSend {
                Button {
                    speech.stop()
                    Task { await send() }
                } label: {
                    Image(systemName: "arrow.up.circle.fill").font(.system(size: 28))
                        .frame(width: 44, height: 44)
                }
                .disabled(busy)
                .accessibilityLabel("Senden")
            } else {
                // Leeres Eingabefeld: direkt in den Sprachchat
                Button { showVoice = true } label: {
                    Image(systemName: "waveform")
                        .font(.system(size: 15, weight: .semibold))
                        .foregroundStyle(.white)
                        .frame(width: 32, height: 32)
                        .background(Color.accentColor, in: Circle())
                        .frame(width: 44, height: 44)
                }
                .disabled(busy)
                .accessibilityLabel("Sprachchat")
            }
        }
        .padding(.horizontal)
    }

    private var canSend: Bool {
        !input.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || !attachments.isEmpty
    }

    /// Früheres Gespräch von der Startseite öffnen.
    private func openConversation(_ id: String) async {
        let api = APIClient(auth: auth)
        // Gespeicherten Stand sofort zeigen, dann auffrischen
        if let cached = APIClient.cachedMessages(id) { Speaker.shared.stop(); messages = cached }
        do {
            async let fetched = api.conversationMessages(id)
            async let opened: Void = api.openConversation(id)
            let (msgs, _) = try await (fetched, opened)
            Speaker.shared.stop()
            messages = msgs
        } catch {
            messages.append(ChatMessage(sender: .error, text: error.localizedDescription))
        }
    }

    private var VNDocumentCameraViewControllerSupported: Bool { VNDocumentCameraViewController.isSupported }

    private func add(_ a: ChatAttachment) {
        guard attachments.count < 5 else { attachError = "Höchstens 5 Anhänge pro Nachricht."; return }
        guard a.data.count <= 10_000_000 else { attachError = "\(a.name) ist größer als 10 MB."; return }
        attachments.append(a)
    }

    private func loadPhotos() async {
        let items = photoItems
        photoItems = []
        for item in items {
            guard let data = try? await item.loadTransferable(type: Data.self),
                  let image = UIImage(data: data),
                  let jpeg = AttachmentTools.jpeg(from: image) else {
                attachError = "Ein Foto konnte nicht geladen werden."
                continue
            }
            add(ChatAttachment(name: AttachmentTools.timestampName("Foto", ext: "jpg"), mime: "image/jpeg", data: jpeg))
        }
    }

    private func importFiles(_ result: Result<[URL], Error>) {
        switch result {
        case .failure(let e):
            attachError = e.localizedDescription
        case .success(let urls):
            for url in urls {
                let access = url.startAccessingSecurityScopedResource()
                defer { if access { url.stopAccessingSecurityScopedResource() } }
                guard let data = try? Data(contentsOf: url) else { attachError = "\(url.lastPathComponent) konnte nicht gelesen werden."; continue }
                let ext = url.pathExtension.lowercased()
                let mime = ext == "pdf" ? "application/pdf" : (ext == "png" ? "image/png" : "image/jpeg")
                add(ChatAttachment(name: url.lastPathComponent, mime: mime, data: data))
            }
        }
    }

    private func send() async {
        let text = input.trimmingCharacters(in: .whitespacesAndNewlines)
        let files = attachments
        guard !text.isEmpty || !files.isEmpty else { return }
        input = ""
        attachments = []
        let shown = ([text] + files.map { "Anhang: \($0.name)" }).filter { !$0.isEmpty }.joined(separator: "\n")
        messages.append(ChatMessage(sender: .me, text: shown))
        busy = true
        defer { busy = false }
        // Ein paar Sekunden Schonfrist, falls die App gleich in den Hintergrund geht.
        let bg = UIApplication.shared.beginBackgroundTask(withName: "Hausgeist-Chat")
        defer { UIApplication.shared.endBackgroundTask(bg) }
        do {
            let r = try await APIClient(auth: auth).chatStart(text, attachments: files)
            // Thema gab es schon: im bestehenden Gespräch weiter (bisherigen Verlauf laden)
            if let existing = r.mergedInto { await openConversation(existing) }
            if let reply = r.reply {
                await show(reply, agents: r.agents)
            } else if let id = r.jobId {
                ChatStore.pendingJobs.append(id)
                await follow(id)
            }
        } catch {
            // Abbruch durch den Hintergrund: Der Pi arbeitet weiter – Antwort kommt per Push bzw. beim Zurückkehren.
            if scenePhase != .active || Self.isInterruption(error) { return }
            messages.append(ChatMessage(sender: .error, text: error.localizedDescription))
        }
    }

    private func show(_ reply: String, agents: [String]? = nil, at: Date? = nil) async {
        // Dieselbe Antwort steht schon da (z. B. Gespräch über die Mitteilung geöffnet und Auftrag noch offen)
        let norm = { (t: String) in t.trimmingCharacters(in: .whitespacesAndNewlines) }
        if messages.suffix(6).contains(where: { $0.sender == .ghost && norm($0.text) == norm(reply) }) { return }
        messages.append(ChatMessage(sender: .ghost, text: reply, agent: Persona.lead(of: agents).key, date: at ?? Date()))
        if speakReplies || conversation { await speakAndWait(reply) }
    }

    /// Wartet per Long-Polling auf einen Auftrag, bis er fertig ist oder die App in den Hintergrund geht.
    private func follow(_ id: String) async {
        guard !following.contains(id) else { return }
        following.insert(id)
        defer { following.remove(id) }
        let api = APIClient(auth: auth)
        while !Task.isCancelled {
            do {
                let s = try await api.chatJob(id, wait: 25)
                switch s.status {
                case "done":
                    ChatStore.pendingJobs.removeAll { $0 == id }
                    await show(s.reply ?? "", agents: s.agents, at: ChatTime.parse(s.at))
                    return
                case "error":
                    ChatStore.pendingJobs.removeAll { $0 == id }
                    messages.append(ChatMessage(sender: .error, text: s.error ?? "Unbekannter Fehler"))
                    return
                default:
                    continue
                }
            } catch APIError.http(404, _) {
                ChatStore.pendingJobs.removeAll { $0 == id }
                return
            } catch {
                return // Hintergrund/Netz weg: beim nächsten Öffnen weiter
            }
        }
    }

    /// Beim Öffnen: offene Aufträge (lokal gemerkt oder auf dem Pi bekannt) abholen.
    private func resumePending() async {
        guard !AppConfig.isDemo, AppConfig.serverURL != nil, !busy else { return }
        let api = APIClient(auth: auth)
        var ids = ChatStore.pendingJobs
        if let open = try? await api.openChatJobs() { ids.append(contentsOf: open) }
        ids = Array(Set(ids))
        guard !ids.isEmpty else { return }
        busy = true
        defer { busy = false }
        for id in ids { await follow(id) }
    }

    private static func isInterruption(_ error: Error) -> Bool {
        guard let e = error as? URLError else { return false }
        return [.cancelled, .networkConnectionLost, .notConnectedToInternet, .timedOut, .backgroundSessionWasDisconnected].contains(e.code)
    }

    // MARK: Sprache

    private func toggleDictation() async {
        if speech.isListening { speech.stop(); return }
        guard await SpeechInput.requestPermissions() else {
            attachError = "Bitte erlaube Mikrofon und Spracherkennung in den Einstellungen."
            return
        }
        Speaker.shared.stop()
        do { try speech.start() } catch { attachError = error.localizedDescription }
    }

    private func toggleConversation() async {
        if conversation {
            conversation = false
            speech.stop()
            Speaker.shared.stop()
            return
        }
        guard await SpeechInput.requestPermissions() else {
            attachError = "Bitte erlaube Mikrofon und Spracherkennung in den Einstellungen."
            return
        }
        conversation = true
    }

    private func speakAndWait(_ text: String) async {
        await withCheckedContinuation { (c: CheckedContinuation<Void, Never>) in
            Speaker.shared.speak(text) { c.resume() }
        }
    }

    /// Gesprächsmodus: zuhören → nach 1,5 s Pause senden → Antwort vorlesen → wieder zuhören.
    private func conversationLoop() async {
        guard conversation else { return }
        while conversation && !Task.isCancelled {
            if !speech.isListening && !busy && !Speaker.shared.isSpeaking {
                do { try speech.start() } catch {
                    attachError = error.localizedDescription
                    conversation = false
                    return
                }
            }
            try? await Task.sleep(for: .milliseconds(300))
            let text = speech.transcript.trimmingCharacters(in: .whitespacesAndNewlines)
            if speech.isListening && !text.isEmpty && Date().timeIntervalSince(speech.lastChange) > 1.5 {
                speech.stop()
                let lower = text.lowercased()
                if ["stopp", "stop", "ende", "danke das wars", "danke, das war's", "tschüss"].contains(where: { lower.hasPrefix($0) }) {
                    conversation = false
                    Speaker.shared.speak("Bis später!")
                    return
                }
                input = text
                await send()
            }
        }
        speech.stop()
    }

    private func reset() async {
        Speaker.shared.stop()
        messages.removeAll()
        ChatStore.pendingJobs = []
        UserDefaults.standard.removeObject(forKey: "conversationId")
        try? await APIClient(auth: auth).reset()
    }
}
