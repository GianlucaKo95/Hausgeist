import SwiftUI
import PhotosUI

/// Das Agenten-Team mit Bildern. Der Admin kann jedem Agenten ein Bild aus der Fotomediathek geben.
struct TeamView: View {
    @Environment(AuthService.self) private var auth
    let isAdmin: Bool

    @State private var picking: Persona?
    /// Für wen das gewählte Foto ist – bleibt erhalten, wenn sich die Fotoauswahl schließt
    @State private var target: Persona?
    @State private var item: PhotosPickerItem?
    @State private var cropping: CropJob?
    @State private var busy: String?
    @State private var error: String?
    @State private var renaming: Persona?
    @State private var newName = ""
    private let avatars = TeamAvatars.shared

    var body: some View {
        List {
            if let error { Text(error).foregroundStyle(HG.critical) }
            Section {
                ForEach(avatars.names.isEmpty ? Persona.all : Persona.all) { p in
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
                                Button("Namen ändern", systemImage: "pencil") { newName = p.name; renaming = p }
                                Button("Bild wählen", systemImage: "photo") { target = p; picking = p }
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
                     ? "Namen und Bilder kannst du über das Menü ändern. Die Agenten hören dann auf den neuen Namen und schreiben mit ihm. Die Bilder erscheinen im Chat, im Verlauf, bei Freigaben und auf der Startseite – auf allen Geräten im Haushalt. Quadratisch zugeschnitten, gespeichert auf dem Hausgeist."
                     : "Die Bilder legt der Admin fest.")
            }
        }
        .hgCanvas()
        .navigationTitle("Agenten-Team")
        .alert("Name für \(renaming?.role ?? "")", isPresented: Binding(get: { renaming != nil }, set: { if !$0 { renaming = nil } })) {
            TextField("Name", text: $newName)
                .textInputAutocapitalization(.words)
                .autocorrectionDisabled()
            Button("Sichern") {
                guard let p = renaming else { return }
                Task { await rename(p, newName) }
            }
            if let p = renaming, let d = Persona.defaults.first(where: { $0.key == p.key }), d.name != p.name {
                Button("Zurück zu „\(d.name)“") { Task { await rename(p, "") } }
            }
            Button("Abbrechen", role: .cancel) {}
        } message: {
            Text("2–20 Buchstaben. Jeder Name darf im Team nur einmal vorkommen.")
        }
        .photosPicker(isPresented: Binding(get: { picking != nil }, set: { if !$0 { picking = nil } }),
                      selection: $item, matching: .images)
        .onChange(of: item) {
            guard let item, let p = target else { return }
            Task { await load(item, for: p) }
        }
        .sheet(item: $cropping) { job in
            AvatarCropView(image: job.image, persona: job.persona) { square in
                cropping = nil
                Task { await upload(square, for: job.persona) }
            } onCancel: { cropping = nil }
        }
        .task { await avatars.refresh(auth: auth) }
        .refreshable { await avatars.refresh(auth: auth) }
    }

    private func rename(_ p: Persona, _ name: String) async {
        busy = p.key
        defer { busy = nil; renaming = nil }
        do {
            try await avatars.rename(p.key, to: name.trimmingCharacters(in: .whitespacesAndNewlines), auth: auth)
            error = nil
        } catch {
            self.error = error.localizedDescription
        }
    }

    /// Foto laden und zum Zuschneiden anbieten
    private func load(_ item: PhotosPickerItem, for p: Persona) async {
        busy = p.key
        defer { busy = nil; self.item = nil }
        do {
            guard let data = try await item.loadTransferable(type: Data.self), let img = UIImage(data: data) else {
                error = "Bild konnte nicht geladen werden."
                return
            }
            cropping = CropJob(image: img.normalizedUp(), persona: p)
            error = nil
        } catch { self.error = error.localizedDescription }
    }

    private func upload(_ square: UIImage, for p: Persona) async {
        busy = p.key
        defer { busy = nil; target = nil }
        do {
            try await avatars.upload(square, for: p.key, auth: auth)
            error = nil
        } catch { self.error = "Hochladen fehlgeschlagen: \(error.localizedDescription)" }
    }

    private func remove(_ p: Persona) async {
        busy = p.key
        defer { busy = nil }
        do { try await avatars.remove(p.key, auth: auth); error = nil }
        catch { self.error = error.localizedDescription }
    }
}

struct CropJob: Identifiable {
    let id = UUID()
    let image: UIImage
    let persona: Persona
}

extension UIImage {
    /// Kamerafotos tragen oft eine Drehung als Metadaten – für das Zuschneiden aufrecht zeichnen.
    func normalizedUp() -> UIImage {
        guard imageOrientation != .up else { return self }
        return UIGraphicsImageRenderer(size: size).image { _ in draw(in: CGRect(origin: .zero, size: size)) }
    }
}

/// Ausschnitt wählen: Foto verschieben und mit zwei Fingern zoomen, der Kreis zeigt das spätere Bild.
struct AvatarCropView: View {
    let image: UIImage
    let persona: Persona
    var onDone: (UIImage) -> Void
    var onCancel: () -> Void

    private let side: CGFloat = 300
    @State private var scale: CGFloat = 1
    @State private var lastScale: CGFloat = 1
    @State private var offset: CGSize = .zero
    @State private var lastOffset: CGSize = .zero

    /// Grundmaßstab: kürzere Bildseite füllt den Kreis
    private var base: CGFloat { side / min(image.size.width, image.size.height) }

    var body: some View {
        NavigationStack {
            VStack(spacing: HG.s24) {
                Text("Verschieben und zoomen").font(HG.caption).foregroundStyle(.secondary)
                ZStack {
                    Image(uiImage: image)
                        .resizable()
                        .frame(width: image.size.width * base * scale, height: image.size.height * base * scale)
                        .offset(offset)
                    // Abdunkeln außerhalb des Kreises
                    Rectangle().fill(.black.opacity(0.5))
                        .mask {
                            Rectangle().overlay(Circle().frame(width: side, height: side).blendMode(.destinationOut))
                                .compositingGroup()
                        }
                        .allowsHitTesting(false)
                    Circle().stroke(.white, lineWidth: 2).frame(width: side, height: side).allowsHitTesting(false)
                }
                .frame(width: side + 60, height: side + 60)
                .clipped()
                .contentShape(Rectangle())
                .gesture(
                    SimultaneousGesture(
                        DragGesture()
                            .onChanged { v in offset = clamp(CGSize(width: lastOffset.width + v.translation.width, height: lastOffset.height + v.translation.height), scale: scale) }
                            .onEnded { _ in lastOffset = offset },
                        MagnifyGesture()
                            .onChanged { v in
                                scale = min(max(lastScale * v.magnification, 1), 5)
                                offset = clamp(offset, scale: scale)
                            }
                            .onEnded { _ in lastScale = scale; lastOffset = offset }
                    )
                )
                HStack(spacing: HG.s12) {
                    AgentAvatar(persona: persona, size: 40)
                    Text("Bild für \(persona.name)").font(HG.title)
                }
                Spacer()
            }
            .padding(.top, HG.s24)
            .frame(maxWidth: .infinity)
            .background(Color.black.opacity(0.92).ignoresSafeArea())
            .preferredColorScheme(.dark)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Abbrechen", action: onCancel) }
                ToolbarItem(placement: .confirmationAction) { Button("Übernehmen") { onDone(cropped()) }.bold() }
            }
        }
    }

    /// Verschieben nur so weit, dass der Kreis immer gefüllt bleibt
    private func clamp(_ o: CGSize, scale: CGFloat) -> CGSize {
        let w = image.size.width * base * scale, h = image.size.height * base * scale
        let maxX = max(0, (w - side) / 2), maxY = max(0, (h - side) / 2)
        return CGSize(width: min(max(o.width, -maxX), maxX), height: min(max(o.height, -maxY), maxY))
    }

    /// Den sichtbaren Kreis-Ausschnitt in Bildkoordinaten ausschneiden (512 × 512)
    private func cropped() -> UIImage {
        let k = base * scale
        let cropSide = side / k
        let cx = image.size.width / 2 - offset.width / k
        let cy = image.size.height / 2 - offset.height / k
        let rect = CGRect(x: cx - cropSide / 2, y: cy - cropSide / 2, width: cropSide, height: cropSide)
        let out: CGFloat = 512
        return UIGraphicsImageRenderer(size: CGSize(width: out, height: out)).image { _ in
            image.draw(in: CGRect(x: -rect.minX * out / cropSide, y: -rect.minY * out / cropSide,
                                  width: image.size.width * out / cropSide, height: image.size.height * out / cropSide))
        }
    }
}
