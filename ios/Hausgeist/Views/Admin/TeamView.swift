import SwiftUI
import PhotosUI

/// Das Agenten-Team mit Bildern. Der Admin kann jedem Agenten ein Bild aus der Fotomediathek geben.
struct TeamView: View {
    @Environment(AuthService.self) private var auth
    let isAdmin: Bool

    @State private var picking: Persona?
    @State private var item: PhotosPickerItem?
    @State private var busy: String?
    @State private var error: String?
    private let avatars = TeamAvatars.shared

    var body: some View {
        List {
            if let error { Text(error).foregroundStyle(HG.critical) }
            Section {
                ForEach(Persona.all) { p in
                    HStack(spacing: HG.s16) {
                        AgentAvatar(persona: p, size: 56)
                            .overlay { if busy == p.key { ProgressView() } }
                        VStack(alignment: .leading, spacing: 2) {
                            Text(p.name).font(HG.title)
                            Text(p.role).font(HG.caption).foregroundStyle(.secondary)
                        }
                        Spacer()
                        if isAdmin {
                            Menu {
                                Button("Bild wählen", systemImage: "photo") { picking = p }
                                if avatars.image(p.key) != nil {
                                    Button("Bild entfernen", systemImage: "trash", role: .destructive) {
                                        Task { await remove(p) }
                                    }
                                }
                            } label: {
                                Image(systemName: avatars.image(p.key) == nil ? "camera.circle" : "ellipsis.circle")
                                    .font(.title2)
                                    .foregroundStyle(p.color)
                            }
                        }
                    }
                    .padding(.vertical, HG.s4)
                }
            } footer: {
                Text(isAdmin
                     ? "Die Bilder erscheinen im Chat, im Verlauf, bei Freigaben und auf der Startseite – auf allen Geräten im Haushalt. Quadratisch zugeschnitten, gespeichert auf dem Hausgeist."
                     : "Die Bilder legt der Admin fest.")
            }
        }
        .hgCanvas()
        .navigationTitle("Agenten-Team")
        .photosPicker(isPresented: Binding(get: { picking != nil }, set: { if !$0 { picking = nil } }),
                      selection: $item, matching: .images)
        .onChange(of: item) {
            guard let item, let p = picking else { return }
            Task { await upload(item, for: p) }
        }
        .task { await avatars.refresh(auth: auth) }
        .refreshable { await avatars.refresh(auth: auth) }
    }

    private func upload(_ item: PhotosPickerItem, for p: Persona) async {
        busy = p.key
        defer { busy = nil; self.item = nil; picking = nil }
        do {
            guard let data = try await item.loadTransferable(type: Data.self), let img = UIImage(data: data) else {
                error = "Bild konnte nicht geladen werden."
                return
            }
            try await avatars.upload(img, for: p.key, auth: auth)
            error = nil
        } catch { self.error = error.localizedDescription }
    }

    private func remove(_ p: Persona) async {
        busy = p.key
        defer { busy = nil }
        do { try await avatars.remove(p.key, auth: auth); error = nil }
        catch { self.error = error.localizedDescription }
    }
}
