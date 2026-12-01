import Foundation
import CryptoKit

/// Letzte Antworten des Hausgeists auf dem Gerät (nur Abfragen). Bildschirme zeigen sie sofort an
/// und laden im Hintergrund nach – so muss nichts „leer“ warten. Beim Abmelden wird alles gelöscht.
enum ResponseCache {
    private static var dir: URL {
        let d = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0].appending(path: "hausgeist-api")
        try? FileManager.default.createDirectory(at: d, withIntermediateDirectories: true)
        return d
    }

    private static func file(_ path: String) -> URL {
        let hash = SHA256.hash(data: Data(path.utf8)).map { String(format: "%02x", $0) }.joined()
        return dir.appending(path: String(hash.prefix(32)))
    }

    static func store(_ path: String, _ data: Data) {
        guard !AppConfig.isDemo else { return }
        try? data.write(to: file(path), options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
    }

    static func data(_ path: String) -> Data? {
        guard !AppConfig.isDemo else { return nil }
        return try? Data(contentsOf: file(path))
    }

    static func get<T: Decodable>(_ path: String, as: T.Type = T.self) -> T? {
        guard let d = data(path) else { return nil }
        return try? JSONDecoder().decode(T.self, from: d)
    }

    static func clear() {
        try? FileManager.default.removeItem(at: dir)
    }
}
