import SwiftUI
import UIKit

// MARK: - Grundlagen

/// Gestaltungsregeln der App: ruhige, warme Fläche, Karten mit weichem Schatten, eine Akzentfarbe,
/// und das Team (Harvey & Co.) als wiedererkennbare Gesichter.
enum HG {
    // Farben
    static let canvas = Color(UIColor { $0.userInterfaceStyle == .dark
        ? UIColor(red: 0.055, green: 0.063, blue: 0.086, alpha: 1)      // #0E1016
        : UIColor(red: 0.957, green: 0.949, blue: 0.933, alpha: 1) })   // #F4F2EE warmes Papier
    static let surface = Color(UIColor { $0.userInterfaceStyle == .dark
        ? UIColor(red: 0.098, green: 0.110, blue: 0.145, alpha: 1)      // #191C25
        : .white })
    static let surfaceRaised = Color(UIColor { $0.userInterfaceStyle == .dark
        ? UIColor(red: 0.133, green: 0.149, blue: 0.192, alpha: 1)
        : UIColor(red: 0.980, green: 0.976, blue: 0.965, alpha: 1) })
    static let hairline = Color.primary.opacity(0.07)
    static let cardShadow = Color(UIColor { $0.userInterfaceStyle == .dark ? .clear : UIColor.black.withAlphaComponent(0.05) })
    static let accent = Color.accentColor
    static let positive = Color(red: 0.18, green: 0.55, blue: 0.36)
    static let warning = Color(red: 0.80, green: 0.47, blue: 0.10)
    static let critical = Color(red: 0.78, green: 0.20, blue: 0.22)

    // Abstände (8er-Raster)
    static let s4: CGFloat = 4, s8: CGFloat = 8, s12: CGFloat = 12, s16: CGFloat = 16, s24: CGFloat = 24, s32: CGFloat = 32
    static let radius: CGFloat = 20

    // Schrift: vier Größen, zwei Gewichte
    static let display = Font.system(size: 28, weight: .semibold)
    static let title = Font.system(size: 17, weight: .semibold)
    static let body = Font.system(size: 17)
    static let caption = Font.system(size: 13, weight: .medium)
    static let number = Font.system(size: 28, weight: .semibold).monospacedDigit()
}

// MARK: - Karten

struct HGCard<Content: View>: View {
    var padding: CGFloat = HG.s16
    @ViewBuilder var content: Content

    var body: some View {
        // VStack, damit mehrere Zeilen eine gemeinsame Karte bilden (nicht je Zeile eine)
        VStack(alignment: .leading, spacing: 0) { content }
            .padding(padding)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(HG.surface, in: RoundedRectangle(cornerRadius: HG.radius, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: HG.radius, style: .continuous).stroke(HG.hairline, lineWidth: 0.5))
            // Hell: kleiner neutraler Schatten. Dunkel: Tiefe nur über Fläche und Haarlinie.
            .shadow(color: HG.cardShadow, radius: 12, x: 0, y: 4)
    }
}

/// Überschrift über einer Kartengruppe: Text links, optional eine Aktion rechts.
struct HGSectionTitle: View {
    let text: String
    var action: (title: String, run: () -> Void)? = nil

    var body: some View {
        HStack(alignment: .firstTextBaseline) {
            Text(text).font(HG.title)
            Spacer()
            if let action {
                Button(action.title, action: action.run).font(HG.caption)
            }
        }
        .padding(.horizontal, HG.s4)
    }
}

/// Ruhiges Etikett („Neuer Empfänger“, „Bekannte IBAN“ …): farbiger Punkt trägt die Bedeutung, der Text bleibt neutral.
struct HGChip: View {
    let text: String
    var color: Color = .secondary
    var icon: String? = nil

    var body: some View {
        HStack(spacing: 6) {
            if let icon {
                Image(systemName: icon).font(.system(size: 11, weight: .medium)).foregroundStyle(color)
            } else {
                Circle().fill(color).frame(width: 6, height: 6)
            }
            Text(text).foregroundStyle(.secondary)
        }
        .font(HG.caption)
    }
}

/// Hauptknopf (Akzentfarbe, volle Breite) und Nebenknopf (getönt).
struct HGPrimaryButtonStyle: ButtonStyle {
    var tint: Color = HG.accent
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(HG.title)
            .foregroundStyle(.white)
            .frame(maxWidth: .infinity, minHeight: 48)
            .background(tint, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
            .opacity(configuration.isPressed ? 0.85 : 1)
            .scaleEffect(configuration.isPressed ? 0.98 : 1)
            .animation(.snappy(duration: 0.15), value: configuration.isPressed)
    }
}

struct HGSecondaryButtonStyle: ButtonStyle {
    var tint: Color = HG.accent
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(HG.title)
            .foregroundStyle(tint)
            .frame(maxWidth: .infinity, minHeight: 48)
            .background(tint.opacity(0.10), in: RoundedRectangle(cornerRadius: 14, style: .continuous))
            .opacity(configuration.isPressed ? 0.7 : 1)
            .scaleEffect(configuration.isPressed ? 0.98 : 1)
            .animation(.snappy(duration: 0.15), value: configuration.isPressed)
    }
}

extension View {
    /// Warme Grundfläche statt Systemgrau – für Listen und Formulare.
    func hgCanvas() -> some View {
        self.scrollContentBackground(.hidden).background(HG.canvas.ignoresSafeArea())
    }
}

// MARK: - Das Team

/// Die Agenten mit Namen, Aufgabe, Farbe und Symbol – wie auf dem Hausgeist (agent-names.ts).
struct Persona: Hashable, Identifiable {
    let key: String
    let name: String
    let role: String
    let color: Color
    let symbol: String
    var id: String { key }
    var label: String { "\(name) (\(role))" }

    /// Standardnamen; eigene Namen legt der Admin im Agenten-Team fest (zwischengespeichert auf dem Gerät).
    static let defaults: [Persona] = [
        Persona(key: "koordinator", name: "Harvey", role: "Koordinator", color: Color(red: 0.13, green: 0.23, blue: 0.48), symbol: "person.crop.circle"),
        Persona(key: "communication", name: "Donna", role: "Post", color: Color(red: 0.70, green: 0.23, blue: 0.28), symbol: "envelope"),
        Persona(key: "finance", name: "Louis", role: "Finanzen", color: Color(red: 0.18, green: 0.49, blue: 0.36), symbol: "eurosign"),
        Persona(key: "document", name: "Mike", role: "Dokumente", color: Color(red: 0.72, green: 0.50, blue: 0.10), symbol: "doc.text"),
        Persona(key: "research", name: "Rachel", role: "Recherche", color: Color(red: 0.42, green: 0.31, blue: 0.73), symbol: "magnifyingglass"),
        Persona(key: "it", name: "Benjamin", role: "IT", color: Color(red: 0.29, green: 0.35, blue: 0.42), symbol: "desktopcomputer"),
        Persona(key: "business", name: "Jessica", role: "Projekte", color: Color(red: 0.55, green: 0.23, blue: 0.43), symbol: "briefcase"),
        Persona(key: "shopping", name: "Katrina", role: "Einkaufen", color: Color(red: 0.12, green: 0.54, blue: 0.54), symbol: "cart"),
        Persona(key: "family", name: "Scottie", role: "Familie", color: Color(red: 0.82, green: 0.39, blue: 0.23), symbol: "calendar"),
        Persona(key: "household", name: "Gretchen", role: "Haushalt", color: Color(red: 0.43, green: 0.50, blue: 0.16), symbol: "house"),
        Persona(key: "tv", name: "Alex", role: "Fernsehen", color: Color(red: 0.23, green: 0.34, blue: 0.77), symbol: "tv"),
    ]

    static let namesKey = "agentNames"
    /// Alle Agenten mit ihren aktuellen Namen
    static var all: [Persona] {
        let custom = UserDefaults.standard.dictionary(forKey: namesKey) as? [String: String] ?? [:]
        return defaults.map { p in
            guard let n = custom[p.key], !n.isEmpty, n != p.name else { return p }
            return Persona(key: p.key, name: n, role: p.role, color: p.color, symbol: p.symbol)
        }
    }
    static var harvey: Persona { all[0] }
    static func key(_ k: String) -> Persona { all.first { $0.key == k } ?? harvey }

    /// Wer in den ersten Worten angesprochen wird – grob phonetisch wie auf dem Server (Catrina → Katrina).
    static func addressed(in text: String) -> Persona? {
        func norm(_ w: String) -> String {
            var s = w.lowercased().folding(options: .diacriticInsensitive, locale: .current)
                .replacingOccurrences(of: "ph", with: "f").replacingOccurrences(of: "th", with: "t")
                .replacingOccurrences(of: "c", with: "k").replacingOccurrences(of: "y", with: "i")
            s = s.filter(\.isLetter)
            var out = ""; for ch in s where out.last != ch { out.append(ch) }
            return out
        }
        let words = text.split(whereSeparator: { !$0.isLetter }).prefix(4).map { norm(String($0)) }
        for w in words where w.count >= 3 {
            if let p = all.first(where: { norm($0.name) == w }) { return p }
            if let d = defaults.first(where: { norm($0.name) == w }) { return key(d.key) }
        }
        return nil
    }

    /// Aus einer Verlaufs-Kategorie („Louis (Finanzen)“ oder alte Namen wie „Finanzen“) die Person bestimmen.
    static func from(category: String?) -> Persona {
        guard let c = category?.lowercased(), !c.isEmpty else { return harvey }
        if let p = all.first(where: { c.hasPrefix($0.name.lowercased()) }) { return p }
        if let d = defaults.first(where: { c.hasPrefix($0.name.lowercased()) }) { return key(d.key) }
        let legacy: [(String, String)] = [("finanz", "finance"), ("trading", "finance"), ("dokument", "document"), ("einkauf", "shopping"),
                                          ("mail", "communication"), ("post", "communication"), ("haus", "household"), ("fernseh", "tv"),
                                          ("familie", "family"), ("business", "business"), ("projekt", "business"), ("it ", "it"),
                                          ("it&", "it"), ("recherche", "research")]
        if let hit = legacy.first(where: { c.contains($0.0) }) { return key(hit.1) }
        return harvey
    }

    /// Wer hat eine Antwort hauptsächlich bearbeitet? (Liste der beteiligten Agenten vom Hausgeist)
    /// Absender einer Antwort: genau ein Fachagent beteiligt → er; sonst Harvey (so schreibt Harvey auch die Antwort).
    static func lead(of agents: [String]?) -> Persona {
        let specialists = Set((agents ?? []).filter { $0 != "koordinator" && $0 != "master" })
        return specialists.count == 1 ? key(specialists.first!) : harvey
    }
}

/// Gesicht eines Agenten: eigenes Bild (falls hinterlegt), sonst Anfangsbuchstabe auf getöntem Kreis.
struct AgentAvatar: View {
    let persona: Persona
    var size: CGFloat = 32

    var body: some View {
        Group {
            if let img = TeamAvatars.shared.image(persona.key) {
                Image(uiImage: img)
                    .resizable()
                    .scaledToFill()
                    .frame(width: size, height: size)
                    .clipShape(Circle())
                    .overlay(Circle().stroke(persona.color.opacity(0.5), lineWidth: max(1, size / 28)))
            } else {
                Text(String(persona.name.prefix(1)))
                    .font(.system(size: size * 0.44, weight: .semibold, design: .rounded))
                    .foregroundStyle(persona.color)
                    .frame(width: size, height: size)
                    .background(persona.color.opacity(0.14), in: Circle())
                    .overlay(Circle().stroke(persona.color.opacity(0.22), lineWidth: 0.5))
            }
        }
        .accessibilityLabel(persona.label)
    }
}

/// Zeile in Einstellungen: Symbol auf farbigem Quadrat (Farbe des zuständigen Agenten) und Titel.
struct HGIconLabel: View {
    let title: String
    let symbol: String
    var color: Color = HG.accent

    var body: some View {
        // Linien-Symbol in Textfarbe, feste Spalte – die Farbe bleibt den Inhalten vorbehalten
        HStack(spacing: HG.s12) {
            Image(systemName: symbol)
                .font(.system(size: 17, weight: .regular))
                .foregroundStyle(.secondary)
                .frame(width: 28, height: 28)
            Text(title)
        }
    }
}
