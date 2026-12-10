import SwiftUI
import UIKit

/// Bilder des Agenten-Teams: liegen auf dem Hausgeist, werden auf dem Gerät zwischengespeichert
/// und nur neu geladen, wenn sich ein Bild geändert hat.
@MainActor @Observable final class TeamAvatars {
    static let shared = TeamAvatars()

    private(set) var images: [String: UIImage] = [:]
    /// Aktuelle Namen der Agenten (Schlüssel → Name); geändert vom Admin
    private(set) var names: [String: String] = (UserDefaults.standard.dictionary(forKey: Persona.namesKey) as? [String: String]) ?? [:]
    private var versions: [String: Int] = (UserDefaults.standard.dictionary(forKey: "teamAvatarVersions") as? [String: Int]) ?? [:]

    private var dir: URL {
        let d = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0].appending(path: "team-avatars")
        try? FileManager.default.createDirectory(at: d, withIntermediateDirectories: true)
        return d
    }

    private init() {
        for key in versions.keys {
            if let img = UIImage(contentsOfFile: dir.appending(path: "\(key).jpg").path) { images[key] = img }
        }
    }

    func image(_ key: String) -> UIImage? { images[key] }

    /// Mit dem Hausgeist abgleichen.
    func refresh(auth: AuthService) async {
        guard !AppConfig.isDemo else { return }
        struct R: Decodable { let avatars: [String: Int]; var names: [String: String]? = nil }
        guard let r: R = try? await APIClient(auth: auth).request("api/team") else { return }
        if let n = r.names { setNames(n) }
        let api = APIClient(auth: auth)
        for (key, version) in r.avatars where versions[key] != version || images[key] == nil {
            guard let data = try? await api.rawData("api/team/\(key)/avatar"), let img = UIImage(data: data) else { continue }
            try? data.write(to: dir.appending(path: "\(key).jpg"))
            images[key] = img
            versions[key] = version
        }
        // Entfernte Bilder vergessen
        for key in versions.keys where r.avatars[key] == nil {
            images[key] = nil
            versions[key] = nil
            try? FileManager.default.removeItem(at: dir.appending(path: "\(key).jpg"))
        }
        UserDefaults.standard.set(versions, forKey: "teamAvatarVersions")
    }

    private func setNames(_ n: [String: String]) {
        names = n
        UserDefaults.standard.set(n, forKey: Persona.namesKey)
    }

    /// Namen ändern (Admin). Leer = Standardname.
    func rename(_ key: String, to name: String, auth: AuthService) async throws {
        struct Body: Encodable { let name: String }
        struct R: Decodable { let name: String }
        let r: R = try await APIClient(auth: auth).request("api/team/\(key)/name", method: "PUT", body: Body(name: name))
        var n = names
        n[key] = r.name
        setNames(n)
    }

    /// Bild setzen (Admin): quadratisch zuschneiden, verkleinern, hochladen.
    func upload(_ image: UIImage, for key: String, auth: AuthService) async throws {
        let side = min(image.size.width, image.size.height)
        let crop = CGRect(x: (image.size.width - side) / 2, y: (image.size.height - side) / 2, width: side, height: side)
        let target = CGSize(width: 512, height: 512)
        let renderer = UIGraphicsImageRenderer(size: target)
        let square = renderer.image { _ in
            image.draw(in: CGRect(x: -crop.minX * 512 / side, y: -crop.minY * 512 / side,
                                  width: image.size.width * 512 / side, height: image.size.height * 512 / side))
        }
        guard let jpeg = square.jpegData(compressionQuality: 0.82) else { return }
        struct Body: Encodable { let jpeg_base64: String }
        struct R: Decodable { let version: Int }
        let r: R = try await APIClient(auth: auth).request("api/team/\(key)/avatar", method: "PUT", body: Body(jpeg_base64: jpeg.base64EncodedString()))
        try? jpeg.write(to: dir.appending(path: "\(key).jpg"))
        images[key] = square
        versions[key] = r.version
        UserDefaults.standard.set(versions, forKey: "teamAvatarVersions")
    }

    func remove(_ key: String, auth: AuthService) async throws {
        struct OK: Decodable { let ok: Bool }
        let _: OK = try await APIClient(auth: auth).request("api/team/\(key)/avatar", method: "DELETE")
        images[key] = nil
        versions[key] = nil
        try? FileManager.default.removeItem(at: dir.appending(path: "\(key).jpg"))
        UserDefaults.standard.set(versions, forKey: "teamAvatarVersions")
    }
}
