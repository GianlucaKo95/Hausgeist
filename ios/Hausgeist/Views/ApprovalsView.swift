import SwiftUI

struct ApprovalsView: View {
    @Environment(AuthService.self) private var auth
    var onCount: (Int) -> Void

    @State private var list: ApprovalList? = ResponseCache.get("api/approvals")
    @State private var error: String?
    @State private var info: String?
    @State private var pendingPayment: PaymentApproval?
    @State private var pendingAction: ActionApproval?
    @State private var working: String?

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: HG.s24) {
                    if let error {
                        HGCard { Label(error, systemImage: "exclamationmark.triangle").font(HG.caption).foregroundStyle(HG.critical) }
                    }
                    if let list {
                        if list.payments.isEmpty && list.actions.isEmpty {
                            VStack(spacing: HG.s12) {
                                Image(systemName: "checkmark.seal.fill").font(.system(size: 44)).foregroundStyle(HG.positive)
                                Text("Alles erledigt").font(.system(size: 22, weight: .semibold))
                                Text("Nichts wartet auf dich. Harvey meldet sich, sobald etwas deine Freigabe braucht.")
                                    .font(HG.body).foregroundStyle(.secondary).multilineTextAlignment(.center)
                            }
                            .frame(maxWidth: .infinity)
                            .padding(.top, 80)
                        }
                        if !list.payments.isEmpty {
                            VStack(alignment: .leading, spacing: HG.s12) {
                                HGSectionTitle(text: "Zahlungen")
                                ForEach(list.payments) { p in paymentRow(p) }
                            }
                        }
                        if !list.actions.isEmpty {
                            VStack(alignment: .leading, spacing: HG.s12) {
                                HGSectionTitle(text: "Weitere Aktionen")
                                ForEach(list.actions) { a in actionRow(a) }
                            }
                        }
                    } else if error == nil {
                        ProgressView().frame(maxWidth: .infinity).padding(.top, 80)
                    }
                }
                .padding(.horizontal, HG.s16)
                .padding(.bottom, HG.s32)
            }
            .background(HG.canvas.ignoresSafeArea())
            .navigationTitle("Freigaben")
            .refreshable { await load() }
            .task { await load() }
            .alert("Hausgeist", isPresented: Binding(get: { info != nil }, set: { if !$0 { info = nil } })) {
                Button("OK", role: .cancel) {}
            } message: { Text(info ?? "") }
            .confirmationDialog("Zahlung freigeben?", isPresented: Binding(get: { pendingPayment != nil }, set: { if !$0 { pendingPayment = nil } }), titleVisibility: .visible, presenting: pendingPayment) { p in
                Button("\(euro(p.amount_cents)) an \(p.issuer) freigeben") { Task { await decide(payment: p, approve: true) } }
                Button("Abbrechen", role: .cancel) {}
            } message: { p in
                Text("IBAN \(p.iban)\nVon Konto: \(p.account ?? "—")")
            }
            .confirmationDialog("Aktion freigeben?", isPresented: Binding(get: { pendingAction != nil }, set: { if !$0 { pendingAction = nil } }), titleVisibility: .visible, presenting: pendingAction) { a in
                Button("Freigeben") { Task { await decide(action: a, approve: true) } }
                Button("Abbrechen", role: .cancel) {}
            } message: { a in Text(a.summary) }
        }
    }

    private func paymentRow(_ p: PaymentApproval) -> some View {
        HGCard {
            VStack(alignment: .leading, spacing: HG.s16) {
                HStack(alignment: .top, spacing: HG.s12) {
                    AgentAvatar(persona: .key("finance"), size: 36)
                    VStack(alignment: .leading, spacing: HG.s4) {
                        Text(p.issuer).font(HG.title).lineLimit(2)
                        payeeBadge(p.payee_status)
                    }
                    Spacer(minLength: HG.s8)
                    VStack(alignment: .trailing, spacing: 2) {
                        Text(euro(p.amount_cents)).font(.system(size: 22, weight: .semibold).monospacedDigit())
                        if let due = p.due_date { Text("fällig \(germanDate(due))").font(HG.caption).foregroundStyle(.secondary) }
                    }
                }
                VStack(alignment: .leading, spacing: HG.s8) {
                    detail("Von Konto", p.account)
                    detail("An", p.recipient_name)
                    detail("Zweck", p.reference)
                    detail("IBAN", p.iban, mono: true)
                }
                if let note = p.note {
                    Label(note, systemImage: "exclamationmark.triangle.fill")
                        .font(HG.caption)
                        .foregroundStyle(HG.warning)
                        .padding(HG.s12)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(HG.warning.opacity(0.10), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                }
                decisionButtons(enabled: p.can_decide, id: p.id,
                                approve: { pendingPayment = p },
                                reject: { Task { await decide(payment: p, approve: false) } })
                if !p.can_decide {
                    Text("Das darf nur der Admin freigeben").font(HG.caption).foregroundStyle(.secondary)
                }
            }
        }
    }

    @ViewBuilder
    private func detail(_ label: String, _ value: String?, mono: Bool = false) -> some View {
        if let value, !value.isEmpty {
            HStack(alignment: .firstTextBaseline, spacing: HG.s12) {
                Text(label).font(HG.caption).foregroundStyle(.secondary).frame(width: 72, alignment: .leading)
                Text(value).font(mono ? .system(size: 15).monospaced() : .system(size: 15)).foregroundStyle(.primary.opacity(0.85))
                    .textSelection(.enabled)
            }
        }
    }

    private func actionPersona(_ kind: String) -> Persona {
        switch kind {
        case "send_mail": return .key("communication")
        case "order": return .key("shopping")
        case "ha_service": return .key("household")
        case "calendar_event": return .key("family")
        case "booking": return .key("research")
        case "pc_command", "fritz_reboot": return .key("it")
        default: return .harvey
        }
    }

    private func actionRow(_ a: ActionApproval) -> some View {
        HGCard {
            VStack(alignment: .leading, spacing: HG.s16) {
                HStack(spacing: HG.s12) {
                    AgentAvatar(persona: actionPersona(a.kind), size: 36)
                    VStack(alignment: .leading, spacing: 2) {
                        Text(kindTitle(a.kind)).font(HG.title)
                        Text("von \(actionPersona(a.kind).name)").font(HG.caption).foregroundStyle(.secondary)
                    }
                    Spacer()
                    if let c = a.amount_cents { Text(euro(c)).font(.system(size: 22, weight: .semibold).monospacedDigit()) }
                }
                Text(a.summary)
                    .font(a.kind == "pc_command" ? .system(size: 13).monospaced() : .system(size: 15))
                    .foregroundStyle(.primary.opacity(0.85))
                    .textSelection(.enabled)
                    .padding(HG.s12)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(HG.surfaceRaised, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                decisionButtons(enabled: a.can_decide, id: a.id,
                                approve: { pendingAction = a },
                                reject: { Task { await decide(action: a, approve: false) } })
                if !a.can_decide {
                    Text("Darüber entscheidet jemand anderes").font(HG.caption).foregroundStyle(.secondary)
                }
            }
        }
    }

    private func decisionButtons(enabled: Bool, id: String, approve: @escaping () -> Void, reject: @escaping () -> Void) -> some View {
        HStack(spacing: HG.s12) {
            Button("Ablehnen", action: reject)
                .buttonStyle(HGSecondaryButtonStyle(tint: HG.critical))
            Button(action: approve) {
                HStack(spacing: HG.s8) {
                    if working == id { ProgressView().tint(.white) }
                    Text("Freigeben")
                }
            }
            .buttonStyle(HGPrimaryButtonStyle())
        }
        .disabled(!enabled || working != nil)
        .opacity(enabled ? 1 : 0.5)
    }

    private func payeeBadge(_ status: String) -> some View {
        let (text, color): (String, Color) = switch status {
        case "known": ("Bekannte IBAN", HG.positive)
        case "iban_changed": ("IBAN geändert", HG.critical)
        default: ("Neuer Empfänger", HG.warning)
        }
        return HGChip(text: text, color: color)
    }

    private func kindTitle(_ k: String) -> String {
        switch k {
        case "send_mail": return "Mail senden"
        case "order": return "Bestellung"
        case "ha_service": return "Gerät schalten"
        case "calendar_event": return "Termin eintragen"
        case "booking": return "Buchung"
        case "pc_command": return "Befehl am PC"
        case "fritz_reboot": return "FRITZ!Box neu starten"
        default: return k
        }
    }

    private func kindIcon(_ k: String) -> String {
        switch k {
        case "send_mail": return "envelope"
        case "order": return "cart"
        case "ha_service": return "lock.shield"
        case "calendar_event": return "calendar"
        case "booking": return "bed.double"
        case "pc_command": return "desktopcomputer"
        case "fritz_reboot": return "wifi.router"
        default: return "questionmark.circle"
        }
    }

    private func load() async {
        do {
            let l = try await APIClient(auth: auth).approvals()
            list = l
            error = nil
            onCount(l.payments.filter(\.can_decide).count + l.actions.filter(\.can_decide).count)
        } catch {
            self.error = error.localizedDescription
        }
    }

    private func decide(payment p: PaymentApproval, approve: Bool) async {
        working = p.id
        defer { working = nil }
        do {
            let r = try await APIClient(auth: auth).decide(payment: p.id, approve: approve)
            info = r.message
        } catch { info = error.localizedDescription }
        await load()
    }

    @Environment(\.openURL) private var openURL

    private func decide(action a: ActionApproval, approve: Bool) async {
        working = a.id
        defer { working = nil }
        do {
            let r = try await APIClient(auth: auth).decide(action: a.id, approve: approve)
            info = r.message
            // Bestellung freigegeben: vorbereiteten Warenkorb direkt öffnen – dort nur noch abschließen
            if let link = r.url, let url = URL(string: link) { openURL(url) }
        } catch { info = error.localizedDescription }
        await load()
    }
}

func euro(_ cents: Int) -> String {
    (Double(cents) / 100).formatted(.currency(code: "EUR").locale(Locale(identifier: "de_DE")))
}

func germanDate(_ iso: String) -> String {
    let parts = iso.prefix(10).split(separator: "-")
    guard parts.count == 3 else { return iso }
    return "\(parts[2]).\(parts[1]).\(parts[0])"
}
