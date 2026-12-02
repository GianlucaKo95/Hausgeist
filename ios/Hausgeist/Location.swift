import CoreLocation
import MapKit
import UIKit

/// Standort für Orts-Erinnerungen und „Jetzt losfahren“ – direkt aus der App, ohne VPN.
/// Akkuschonend: nur größere Ortswechsel (ca. 500 m) und Geofences für eure Orte aus Home Assistant.
@MainActor
final class LocationService: NSObject, CLLocationManagerDelegate {
    static let shared = LocationService()
    static let enabledKey = "shareLocation"

    private let manager = CLLocationManager()
    private var lastSent: Date = .distantPast
    /// Wartet auf eine einzelne, frische Ortung (stille Mitteilung vom Hausgeist)
    private var pendingFix: CheckedContinuation<CLLocation?, Never>?

    var isEnabled: Bool { UserDefaults.standard.bool(forKey: Self.enabledKey) }
    var authorization: CLAuthorizationStatus { manager.authorizationStatus }

    override init() {
        super.init()
        manager.delegate = self
        manager.allowsBackgroundLocationUpdates = true
        manager.pausesLocationUpdatesAutomatically = true
    }

    /// Beim App-Start und nach dem Einschalten in den Einstellungen.
    func start() {
        guard isEnabled, !AppConfig.isDemo else { return }
        switch manager.authorizationStatus {
        case .notDetermined: manager.requestWhenInUseAuthorization()
        case .authorizedWhenInUse: manager.requestAlwaysAuthorization()
        default: break
        }
        manager.startMonitoringSignificantLocationChanges()
        Task { await refreshRegions() }
    }

    func stop() {
        manager.stopMonitoringSignificantLocationChanges()
        for r in manager.monitoredRegions { manager.stopMonitoring(for: r) }
        Task { try? await APIClient(auth: AuthService()).clearLocation() }
    }

    /// Orte (Zonen) vom Hausgeist holen und als Geofences überwachen (iOS erlaubt max. 20).
    func refreshRegions() async {
        guard isEnabled, AppConfig.serverURL != nil, CLLocationManager.isMonitoringAvailable(for: CLCircularRegion.self) else { return }
        guard let list = try? await APIClient(auth: AuthService()).places() else { return }
        for r in manager.monitoredRegions { manager.stopMonitoring(for: r) }
        for p in list.prefix(19) {
            let region = CLCircularRegion(center: CLLocationCoordinate2D(latitude: p.lat, longitude: p.lon),
                                          radius: max(100, min(p.radius, manager.maximumRegionMonitoringDistance)),
                                          identifier: p.name)
            region.notifyOnEntry = true
            region.notifyOnExit = true
            manager.startMonitoring(for: region)
        }
    }

    // MARK: Delegate

    nonisolated func locationManagerDidChangeAuthorization(_ manager: CLLocationManager) {
        Task { @MainActor in
            if manager.authorizationStatus == .authorizedWhenInUse && self.isEnabled { manager.requestAlwaysAuthorization() }
        }
    }

    nonisolated func locationManager(_ manager: CLLocationManager, didUpdateLocations locations: [CLLocation]) {
        guard let loc = locations.last else { return }
        Task { @MainActor in
            if let waiting = self.pendingFix {
                self.pendingFix = nil
                waiting.resume(returning: loc)
                return
            }
            await self.send(loc)
        }
    }

    /// Einmal genau orten und sofort an den Hausgeist schicken (höchstens ~20 Sekunden).
    func reportNow() async -> Bool {
        guard isEnabled, AppConfig.serverURL != nil, manager.authorizationStatus == .authorizedAlways else { return false }
        if let waiting = pendingFix { pendingFix = nil; waiting.resume(returning: nil) }
        manager.desiredAccuracy = kCLLocationAccuracyHundredMeters
        let loc: CLLocation? = await withCheckedContinuation { cont in
            pendingFix = cont
            manager.requestLocation()
            Task { @MainActor in
                try? await Task.sleep(nanoseconds: 20_000_000_000)
                if let waiting = self.pendingFix { self.pendingFix = nil; waiting.resume(returning: nil) }
            }
        }
        guard let loc else { return false }
        await send(loc, force: true)
        return true
    }

    nonisolated func locationManager(_ manager: CLLocationManager, didEnterRegion region: CLRegion) {
        Task { @MainActor in await self.sendZone(region.identifier, event: "enter") }
    }

    nonisolated func locationManager(_ manager: CLLocationManager, didExitRegion region: CLRegion) {
        Task { @MainActor in await self.sendZone(region.identifier, event: "leave") }
    }

    nonisolated func locationManager(_ manager: CLLocationManager, didFailWithError error: Error) {
        Task { @MainActor in
            if let waiting = self.pendingFix { self.pendingFix = nil; waiting.resume(returning: nil) }
        }
    }

    // MARK: Senden (auch im Hintergrund)

    private func send(_ loc: CLLocation, force: Bool = false) async {
        guard isEnabled, AppConfig.serverURL != nil, force || Date().timeIntervalSince(lastSent) > 60 else { return }
        lastSent = Date()
        let bg = UIApplication.shared.beginBackgroundTask(withName: "Hausgeist-Standort")
        defer { UIApplication.shared.endBackgroundTask(bg) }
        let api = APIClient(auth: AuthService())
        guard let trips = try? await api.sendLocation(lat: loc.coordinate.latitude, lon: loc.coordinate.longitude,
                                                      accuracy: loc.horizontalAccuracy), !trips.isEmpty else { return }
        // Fahrzeiten mit Apple Karten (aktueller Verkehr) rechnen und zurückschicken
        let etas = await TravelTimes.compute(trips, from: loc)
        if !etas.isEmpty { try? await api.sendEtas(etas) }
    }

    private func sendZone(_ zone: String, event: String) async {
        guard isEnabled, AppConfig.serverURL != nil else { return }
        let bg = UIApplication.shared.beginBackgroundTask(withName: "Hausgeist-Ort")
        defer { UIApplication.shared.endBackgroundTask(bg) }
        try? await APIClient(auth: AuthService()).sendZoneEvent(zone: zone, event: event)
    }
}

struct TripTarget: Decodable {
    let key: String
    let address: String
    let lat: Double?
    let lon: Double?
}

struct TripEta: Encodable {
    let key: String
    let minutes: Double
    let km: Double
    let name: String?
    let lat: Double
    let lon: Double
}

/// Fahrzeiten wie in Apple Karten: Ziel per Kartensuche finden, Fahrzeit mit aktuellem Verkehr.
enum TravelTimes {
    @MainActor
    static func compute(_ trips: [TripTarget], from loc: CLLocation) async -> [TripEta] {
        var out: [TripEta] = []
        for t in trips.prefix(6) {
            guard let dest = await destination(for: t, near: loc) else { continue }
            let req = MKDirections.Request()
            req.source = MKMapItem(placemark: MKPlacemark(coordinate: loc.coordinate))
            req.destination = dest
            req.transportType = .automobile
            req.departureDate = Date()
            guard let eta = try? await MKDirections(request: req).calculateETA() else { continue }
            let c = dest.placemark.coordinate
            out.append(TripEta(key: t.key, minutes: (eta.expectedTravelTime / 60).rounded(), km: (eta.distance / 100).rounded() / 10,
                               name: dest.name, lat: c.latitude, lon: c.longitude))
        }
        return out
    }

    /// Ziel finden: Koordinaten aus dem Kalender, sonst Apple-Kartensuche (versteht auch „Delfi, Römerstraße, Moers“).
    @MainActor
    private static func destination(for t: TripTarget, near loc: CLLocation) async -> MKMapItem? {
        if let lat = t.lat, let lon = t.lon {
            return MKMapItem(placemark: MKPlacemark(coordinate: CLLocationCoordinate2D(latitude: lat, longitude: lon)))
        }
        let lines = t.address.split(whereSeparator: \.isNewline).map { $0.trimmingCharacters(in: .whitespaces) }.filter { !$0.isEmpty }
        var queries = [lines.joined(separator: ", ")]
        if lines.count > 1 { queries.append(lines.dropFirst().joined(separator: ", ")) }
        for q in queries {
            let req = MKLocalSearch.Request()
            req.naturalLanguageQuery = q
            req.region = MKCoordinateRegion(center: loc.coordinate, latitudinalMeters: 150_000, longitudinalMeters: 150_000)
            if let item = try? await MKLocalSearch(request: req).start().mapItems.first { return item }
        }
        return nil
    }
}
