import UserNotifications
import Intents
import UIKit

/// Mitteilungen wie Nachrichten eines Kollegen zeigen: großes Bild des Agenten statt App-Symbol
/// (Apple „Communication Notifications“). Das Bild kommt aus dem Push (öffentliche Supabase-Adresse),
/// sonst ein Monogramm in der Farbe des Agenten.
final class NotificationService: UNNotificationServiceExtension {
    private var handler: ((UNNotificationContent) -> Void)?
    private var best: UNMutableNotificationContent?

    override func didReceive(_ request: UNNotificationRequest, withContentHandler contentHandler: @escaping (UNNotificationContent) -> Void) {
        handler = contentHandler
        guard let content = request.content.mutableCopy() as? UNMutableNotificationContent else { contentHandler(request.content); return }
        best = content
        guard let s = content.userInfo["hg_sender"] as? [String: Any], let key = s["key"] as? String, let name = s["name"] as? String else {
            contentHandler(content); return
        }
        let role = s["role"] as? String ?? ""
        Task {
            let data = await Self.avatar(key: key, name: name, url: (s["avatar"] as? String).flatMap(URL.init(string:)))
            let result = Self.asMessage(content, key: key, name: name, role: role, image: data,
                                        conversation: s["conversation"] as? String)
            self.finish(result)
        }
    }

    override func serviceExtensionTimeWillExpire() {
        if let best { finish(best) }
    }

    private func finish(_ c: UNNotificationContent) {
        guard let h = handler else { return }
        handler = nil
        h(c)
    }

    /// Titel „Louis · Abo erhöht“ → Absender Louis, Betreff als Untertitel.
    private static func asMessage(_ content: UNMutableNotificationContent, key: String, name: String, role: String,
                                  image: Data?, conversation: String?) -> UNNotificationContent {
        let parts = content.title.components(separatedBy: " · ")
        if parts.count > 1 { content.subtitle = parts.dropFirst().joined(separator: " · ") }
        let handle = INPersonHandle(value: "hausgeist-\(key)", type: .unknown)
        let sender = INPerson(personHandle: handle, nameComponents: nil, displayName: role.isEmpty ? name : "\(name) (\(role))",
                              image: image.map { INImage(imageData: $0) }, contactIdentifier: nil, customIdentifier: "hausgeist-\(key)")
        let intent = INSendMessageIntent(recipients: nil, outgoingMessageType: .outgoingMessageText, content: content.body,
                                         speakableGroupName: nil, conversationIdentifier: conversation ?? "hausgeist-\(key)",
                                         serviceName: nil, sender: sender, attachments: nil)
        if let image { intent.setImage(INImage(imageData: image), forParameterNamed: \.sender) }
        let interaction = INInteraction(intent: intent, response: nil)
        interaction.direction = .incoming
        interaction.donate(completion: nil)
        return (try? content.updating(from: intent)) ?? content
    }

    // MARK: Bild

    private static func avatar(key: String, name: String, url: URL?) async -> Data? {
        let cache = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0].appendingPathComponent("avatars", isDirectory: true)
        try? FileManager.default.createDirectory(at: cache, withIntermediateDirectories: true)
        if let url {
            // Dateiname enthält den Zeitstempel → neues Bild = neue Adresse
            let file = cache.appendingPathComponent(url.lastPathComponent)
            if let d = try? Data(contentsOf: file) { return d }
            var req = URLRequest(url: url)
            req.timeoutInterval = 8
            if let (d, r) = try? await URLSession.shared.data(for: req), (r as? HTTPURLResponse)?.statusCode == 200, UIImage(data: d) != nil {
                try? d.write(to: file)
                return d
            }
        }
        return monogram(key: key, name: name)
    }

    private static let colors: [String: (CGFloat, CGFloat, CGFloat)] = [
        "koordinator": (0.13, 0.23, 0.48), "communication": (0.70, 0.23, 0.28), "finance": (0.18, 0.49, 0.36),
        "document": (0.72, 0.50, 0.10), "research": (0.42, 0.31, 0.73), "it": (0.29, 0.35, 0.42),
        "business": (0.55, 0.23, 0.43), "shopping": (0.12, 0.54, 0.54), "family": (0.82, 0.39, 0.23),
        "household": (0.43, 0.50, 0.16), "tv": (0.23, 0.34, 0.77),
    ]

    private static func monogram(key: String, name: String) -> Data? {
        let (r, g, b) = colors[key] ?? colors["koordinator"]!
        let size = CGSize(width: 180, height: 180)
        let img = UIGraphicsImageRenderer(size: size).image { _ in
            UIColor(red: r, green: g, blue: b, alpha: 1).setFill()
            UIBezierPath(ovalIn: CGRect(origin: .zero, size: size)).fill()
            let text = String(name.prefix(1)) as NSString
            let attrs: [NSAttributedString.Key: Any] = [.font: UIFont.systemFont(ofSize: 84, weight: .semibold), .foregroundColor: UIColor.white]
            let t = text.size(withAttributes: attrs)
            text.draw(at: CGPoint(x: (size.width - t.width) / 2, y: (size.height - t.height) / 2), withAttributes: attrs)
        }
        return img.pngData()
    }
}
