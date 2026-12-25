import SwiftUI
import UserNotifications
import AuthenticationServices
import CryptoKit

private extension Connection {
    var receivesPush: Bool { !custom && token != nil && alerts == nil }
}

@MainActor
final class Notifications: NSObject, UIApplicationDelegate, UNUserNotificationCenterDelegate, ObservableObject {
    @Published var token: String?
    @Published var failure: String?
    @Published var tapped: String?

    func application(_ application: UIApplication, didFinishLaunchingWithOptions options: [UIApplication.LaunchOptionsKey: Any]? = nil) -> Bool {
        UNUserNotificationCenter.current().delegate = self
        return true
    }

    func application(_ application: UIApplication, didRegisterForRemoteNotificationsWithDeviceToken deviceToken: Data) {
        failure = nil
        token = deviceToken.map { String(format: "%02x", $0) }.joined()
    }

    func application(_ application: UIApplication, didFailToRegisterForRemoteNotificationsWithError error: Error) {
        failure = error.localizedDescription
    }

    nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification,
                                            withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void) {
        let info = notification.request.content.userInfo
        let connection = try? Credential.connection()
        let link = (info["url"] as? String).flatMap { URL(string: $0) }
        let shown = connection?.preview(info) != nil || (connection?.receivesPush == true && link?.isWebLink == true)
        onMain { completionHandler(shown ? [.banner, .list, .sound] : []) }
    }

    // UIKit can abort if this completes off the main thread, which the async form does.
    nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse,
                                            withCompletionHandler completionHandler: @escaping () -> Void) {
        let opened = response.actionIdentifier == UNNotificationDefaultActionIdentifier
        let info = response.notification.request.content.userInfo
        let sealed = info["sealed"] as? String
        let link = (info["url"] as? String).flatMap { URL(string: $0) }
        onMain {
            defer { completionHandler() }
            guard opened else { return }
            if let sealed {
                self.tapped = sealed
            } else if let link, link.isWebLink, (try? Credential.connection())?.receivesPush == true {
                UIApplication.shared.open(link)
            }
        }
    }

    private nonisolated func onMain(_ action: @escaping @MainActor () -> Void) {
        if Thread.isMainThread { MainActor.assumeIsolated(action) }
        else { DispatchQueue.main.async { action() } }
    }
}

@main
struct OpenTab: App {
    @UIApplicationDelegateAdaptor(Notifications.self) private var notifications
    var body: some Scene {
        WindowGroup { Home(notifications: notifications) }
    }
}

struct Home: View {
    @ObservedObject var notifications: Notifications
    @Environment(\.webAuthenticationSession) private var authentication
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.scenePhase) private var phase
    @State private var server = Connection.defaultServer
    @State private var editingServer = false
    @State private var relayEnabled = false
    @State private var requestingRelay = false
    @State private var deferredToken: String?
    @State private var pending: [PendingTab] = []
    private var custom: Bool { server != Connection.defaultServer }
    @State private var returningFromSettings = false
    @State private var profile: Profile?
    @State private var message: String?
    @State private var busy = false
    @State private var hasSession = false
    @State private var removal: Device?
    @State private var deleting = false
    @State private var help = false
    @State private var review = false
    @State private var draft: Draft?

    var body: some View {
        GeometryReader { geometry in
            let width = min(geometry.size.width, 560)
            let height = max(314, width * 0.875)
            ScrollView {
                VStack(spacing: -28) {
                    ZStack {
                        Image("Sky").resizable().accessibilityHidden(true)
                        if let profile {
                            VStack {
                                header(profile)
                                    .padding(.horizontal, 22)
                                    .padding(.top, geometry.safeAreaInsets.top + 6)
                                Spacer()
                                let ready = !profile.destinations.isEmpty
                                Button {
                                    if ready { draft = Draft() } else { refresh() }
                                } label: {
                                    Label(ready ? "Send a tab" : "Refresh devices", systemImage: ready ? "paperplane" : "arrow.clockwise")
                                        .font(.headline).padding(.horizontal, 14).padding(.vertical, 5)
                                        .foregroundStyle(Color(red: 0.14, green: 0.27, blue: 0.67))
                                }
                                .buttonStyle(.glassProminent).tint(.white).controlSize(.large)
                                .padding(.bottom, 55)
                            }
                        }
                    }
                    .frame(width: width, height: height)
                    VStack(spacing: 14) {
                        if let error = message ?? notifications.failure {
                            Text(error).font(.callout).foregroundStyle(.red)
                        }
                        if let profile {
                            devices(profile)
                        } else if hasSession {
                            if !busy {
                                Button("Try again") { refresh() }.buttonStyle(.glass)
                                Button("Disconnect locally") { perform { try clear() } }
                            }
                        } else if !busy {
                            login
                        }
                    }
                    .animation(reduceMotion ? nil : .easeOut(duration: 0.2), value: profile?.devices.map { $0.id })
                    .frame(maxWidth: 520)
                    .padding(.horizontal, 22).padding(.vertical, 22)
                    .frame(maxWidth: .infinity)
                    .background(Color(.systemBackground), in: .rect(cornerRadius: 28))
                }
            }
            .frame(width: width)
            .frame(maxWidth: .infinity)
            .ignoresSafeArea(edges: .top)
            .disabled(busy)
            .overlay { if busy { ProgressView().padding().glassEffect() } }
        }
        .tint(.blue)
        .onOpenURL { url in
            if !custom && url.absoluteString == "opentab://review" { review = true }
        }
        .alert("OpenTab store review", isPresented: $review) {
            if !hasSession {
                Button("Enter access code") { signIn("review") }
            }
            Button("Cancel", role: .cancel) {}
        } message: {
            Text(hasSession ? "Sign out before connecting a review account." : "Use the code in your review instructions to connect this device.")
        }
        .sheet(isPresented: $editingServer) {
            ServerSettings(server: server) { origin in
                try Credential.save(Connection(server: origin, token: nil))
                server = origin
                message = nil
            }
        }
        .sheet(item: $draft) { item in
            if let profile {
                Composer(profile: profile, initialTarget: item.target) {
                    try clear()
                    message = OpenTabError.signedOut.localizedDescription
                }
                .presentationDetents([.height(490), .large])
                .presentationDragIndicator(.visible)
            }
        }
        .alert("Share from your browser", isPresented: $help) {
            Button("Got it") {}
        } message: {
            Text("Open a page in your browser, tap Share, then choose OpenTab to send it to all your other devices.")
        }
        .task { refresh() }
        .onChange(of: phase) { _, value in
            if value == .active && !busy && !deleting && removal == nil && (returningFromSettings || hasSession) {
                returningFromSettings = false
                refresh()
            }
        }
        .onChange(of: notifications.token) { _, token in
            guard let token, hasSession, !custom || relayEnabled || requestingRelay else { return }
            if busy { deferredToken = token }
            else { perform { try await saveToken(token) } }
        }
        .onChange(of: notifications.tapped, initial: true) { _, _ in
            openNotification()
        }
        .onChange(of: busy) { _, active in
            if !active {
                openNotification()
                if let token = deferredToken, !busy {
                    deferredToken = nil
                    if hasSession { perform { try await saveToken(token) } }
                }
            }
        }
        .onChange(of: notifications.failure) { _, error in
            if error != nil { requestingRelay = false }
        }
        .confirmationDialog("Sign this device out?", isPresented: Binding(get: { removal != nil }, set: { if !$0 { removal = nil } }), presenting: removal) { device in
            Button("Sign out " + device.name, role: .destructive) {
                perform {
                    try await API.update("/v1/remove", ["id": device.id])
                    if device.id == profile?.current { try clear() } else { try await load() }
                }
            }
        }
        .alert("Delete your account?", isPresented: $deleting) {
            Button("Cancel", role: .cancel) {}
            Button("Delete account", role: .destructive) {
                perform {
                    try await API.update("/v1/delete-account", [:])
                    try clear()
                }
            }
        } message: { Text("All devices and queued tabs will be permanently removed.") }
    }

    private var login: some View {
        VStack(spacing: 14) {
            brand.font(.system(.largeTitle, design: .rounded, weight: .bold))
            Text("Send tabs between your phone and computer.")
                .font(.title3).foregroundStyle(.secondary)
                .multilineTextAlignment(.center).frame(maxWidth: 300)
                .padding(.bottom, 18)
            if !custom {
                Button { signIn("apple") } label: {
                    Label("Continue with Apple", systemImage: "apple.logo")
                        .frame(maxWidth: .infinity, minHeight: 32)
                }
                .buttonStyle(.glassProminent).tint(.primary).foregroundStyle(Color(.systemBackground))
            }
            ForEach(custom ? ["GitHub"] : ["Google", "GitHub"], id: \.self) { provider in
                Button { signIn(provider.lowercased()) } label: {
                    HStack(spacing: 12) {
                        if custom { Image(systemName: "lock") }
                        else {
                            Image(provider.lowercased()).renderingMode(.template).resizable()
                                .frame(width: 20, height: 20).accessibilityHidden(true)
                        }
                        Text(custom ? "Connect device" : "Continue with " + provider)
                    }.frame(maxWidth: .infinity, minHeight: 32)
                }.buttonStyle(.glass).tint(.primary)
            }
            HStack(spacing: 18) {
                if !custom { privacyLink }
                Button(custom ? server : "Use your own server") { editingServer = true }
            }.font(.footnote)
        }.controlSize(.large).font(.headline).padding(.top, 14)
    }

    @ViewBuilder private var privacyLink: some View {
        if let url = try? API.endpoint("/privacy/", server: server) {
            Link("Privacy policy", destination: url)
        }
    }

    private var brand: some View {
        HStack(spacing: 10) {
            Image("Mark").resizable().frame(width: 36, height: 36)
                .clipShape(.rect(cornerRadius: 9)).accessibilityHidden(true)
            Text("OpenTab").tracking(-0.8)
        }
    }

    private func header(_ account: Profile) -> some View {
        HStack {
            brand.font(.system(.title, design: .rounded, weight: .bold))
                .foregroundStyle(.white)
            Spacer()
            Menu {
                Section(account.name) {
                    if custom { Text(server) } else { privacyLink }
                    Button("Sign out", systemImage: "rectangle.portrait.and.arrow.right") {
                        removal = account.devices.first { $0.id == account.current }
                    }
                    Button("Delete account", systemImage: "trash", role: .destructive) { deleting = true }
                }
            } label: {
                let initials = account.name.split(separator: " ").prefix(2).map { $0.prefix(1) }.joined()
                Text(initials.isEmpty ? "?" : initials.uppercased())
                    .font(.headline).foregroundStyle(.white).frame(width: 44, height: 44)
                    .glassEffect(.clear.interactive(), in: .circle)
            }.accessibilityLabel("Account, " + account.name)
        }
    }

    private func devices(_ account: Profile) -> some View {
        VStack(spacing: 0) {
            if custom || !pending.isEmpty {
                InboxView(tabs: pending) { tab in
                    perform {
                        try await API.update("/v1/ack", ["id": tab.id])
                        pending.removeAll { $0.id == tab.id }
                    }
                }
            }
            if custom {
                Text("Optional encrypted alerts use OpenTab’s relay. It sees your push token and timing. Your server encrypts the title and keeps the link.")
                    .font(.footnote).foregroundStyle(.secondary)
                Button(relayEnabled ? "Turn off encrypted alerts" : "Enable encrypted alerts") {
                    perform {
                        if relayEnabled {
                            try await API.disableAlerts()
                            relayEnabled = false
                            UNUserNotificationCenter.current().removeAllDeliveredNotifications()
                        } else {
                            try await enablePush()
                        }
                    }
                }.padding(.vertical, 12)
            }
            HStack {
                Text("Your devices").font(.system(.title2, design: .rounded, weight: .bold))
                Spacer()
                Button("Refresh devices", systemImage: "arrow.clockwise") { refresh() }
                    .labelStyle(.iconOnly).buttonStyle(.glass).buttonBorderShape(.circle).tint(.secondary)
            }.padding(.bottom, 8)
            let ordered = account.devices.filter { $0.id == account.current } + account.devices.filter { $0.id != account.current }
            ForEach(ordered) { device in
                if device.id != ordered.first?.id { Divider().padding(.leading, 62) }
                let current = device.id == account.current
                HStack(spacing: 14) {
                    DeviceIcon(device: device)
                    VStack(alignment: .leading, spacing: 4) {
                        Text(device.name).font(.headline)
                        HStack(spacing: 6) {
                            if device.available && !current { Circle().fill(.mint).frame(width: 7, height: 7) }
                            Text(current ? "This device" : device.available ? "Ready to receive" : "Notifications off")
                                .font(.subheadline).foregroundStyle(.secondary)
                        }
                    }
                    Spacer(minLength: 0)
                    Menu {
                        if !current && device.available {
                            Button("Send a tab", systemImage: "paperplane") { draft = Draft(target: device.id) }
                        }
                        Button("Sign out", systemImage: "rectangle.portrait.and.arrow.right", role: .destructive) { removal = device }
                    } label: {
                        Image(systemName: "ellipsis").font(.headline).foregroundStyle(.secondary)
                            .frame(width: 44, height: 44).contentShape(.rect)
                    }.accessibilityLabel("Options for " + device.name)
                }.padding(.vertical, 8).frame(minHeight: 78)
            }
            if !custom && !account.devices.contains(where: { $0.id == account.current && $0.available }) {
                Button("Enable notifications") { perform { try await enablePush() } }.buttonStyle(.glass)
            }
            if account.destinations.isEmpty {
                VStack(alignment: .leading, spacing: 6) {
                    Text(account.devices.count == 1 ? "Connect a second device" : "No devices ready").font(.headline)
                    Text(account.setupHint).foregroundStyle(.secondary)
                }.frame(maxWidth: .infinity, alignment: .leading).padding(.top, 18)
            } else {
                Button { help = true } label: {
                    HStack(spacing: 12) {
                        Image(systemName: "square.and.arrow.up")
                        Text("Share from your browser").font(.subheadline.weight(.medium))
                        Spacer()
                        Image(systemName: "chevron.right").font(.caption.bold())
                    }
                    .padding(18).background(.blue.opacity(0.08), in: .rect(cornerRadius: 18))
                }.padding(.top, 16)
            }
        }
    }

    private func signIn(_ provider: String) {
        perform {
            let proof = (UUID().uuidString + UUID().uuidString).replacingOccurrences(of: "-", with: "").lowercased()
            let challenge = SHA256.hash(data: Data(proof.utf8)).map { String(format: "%02x", $0) }.joined()
            let path = provider == "review" ? "review" : "login"
            let start = try API.endpoint("/\(path)/?platform=ios&provider=\(provider)&challenge=\(challenge)", server: server)
            let callback = try await authentication.authenticate(using: start, callbackURLScheme: "opentab")
            guard callback.host == "login",
                  let code = URLComponents(url: callback, resolvingAgainstBaseURL: false)?.queryItems?.first(where: { $0.name == "code" })?.value
            else { throw OpenTabError.signedOut }
            let session: API.Session = try await API.request("/api/exchange", body: [
                "verifier": proof, "code": code, "name": UIDevice.current.name
            ])
            try Credential.save(Connection(server: server, token: session.token))
            hasSession = true
            try await load()
            if !custom { try await enablePush() }
        }
    }

    private func load() async throws {
        let result: Profile = try await API.request("/v1/profile")
        profile = result
        pending = try await API.request("/v1/pending")
    }

    private func openNotification() {
        guard !busy, hasSession, let sealed = notifications.tapped else { return }
        notifications.tapped = nil
        perform {
            guard let preview = try Credential.connection().preview(["sealed": sealed]),
                  let tab: PendingTab = try await API.request("/v1/received", body: ["id": preview.id]),
                  tab.id == preview.id, tab.url.isWebLink else {
                throw OpenTabError.failed("This tab is no longer available.")
            }
            if await UIApplication.shared.open(tab.url) {
                try await API.update("/v1/ack", ["id": tab.id])
                pending.removeAll { $0.id == tab.id }
            }
        }
    }

    private func refresh() {
        perform {
            let connection = try Credential.connection()
            server = connection.server
            hasSession = connection.token != nil
            relayEnabled = connection.custom && connection.alerts != nil
            if hasSession {
                try await load()
                if custom && !relayEnabled && !requestingRelay { return }
                let settings = await UNUserNotificationCenter.current().notificationSettings()
                if settings.authorizationStatus == .authorized {
                    if let token = notifications.token { try await saveToken(token) }
                    else { UIApplication.shared.registerForRemoteNotifications() }
                } else if custom {
                    requestingRelay = false
                    if relayEnabled {
                        try await API.disableAlerts()
                        relayEnabled = false
                    }
                } else if connection.alerts != nil || profile?.devices.contains(where: { $0.id == profile?.current && $0.available }) == true {
                    try await API.disableAlerts()
                    try await load()
                }
            }
        }
    }

    private func enablePush() async throws {
        let center = UNUserNotificationCenter.current()
        if await center.notificationSettings().authorizationStatus == .denied,
           let settings = URL(string: UIApplication.openNotificationSettingsURLString) {
            requestingRelay = custom
            returningFromSettings = true
            await UIApplication.shared.open(settings)
            return
        }
        if try await center.requestAuthorization(options: [.alert, .sound]) {
            requestingRelay = custom
            if let token = notifications.token { try await saveToken(token) }
            else { UIApplication.shared.registerForRemoteNotifications() }
        } else { message = "Allow notifications in Settings to receive tabs." }
    }

    private func saveToken(_ token: String) async throws {
        defer { requestingRelay = false }
        let connection = try Credential.connection()
        guard !custom || requestingRelay || relayEnabled else { return }
        let available = profile?.devices.contains { $0.id == profile?.current && $0.available } == true
        if let alerts = connection.alerts, alerts.key == nil, connection.previewSeed != nil,
           alerts.address == token, available, Date().timeIntervalSince(alerts.renewed) < 7 * 86400 { return }
        try await API.registerAlerts(address: token)
        if custom { relayEnabled = true }
        else { try await load() }
    }

    private func clear() throws {
        try Credential.save(Connection(server: server, token: nil))
        pending = []
        relayEnabled = false
        requestingRelay = false
        notifications.tapped = nil
        deferredToken = nil
        UNUserNotificationCenter.current().removeAllDeliveredNotifications()
        notifications.failure = nil
        draft = nil
        profile = nil
        hasSession = false
    }

    private func perform(_ action: @escaping @MainActor () async throws -> Void) {
        guard !busy else { return }
        busy = true
        Task { @MainActor in
            message = nil
            defer { busy = false }
            do { try await action() }
            catch OpenTabError.signedOut {
                do {
                    try clear()
                    message = OpenTabError.signedOut.localizedDescription
                } catch { message = error.localizedDescription }
            }
            catch let error as ASWebAuthenticationSessionError where error.code == .canceledLogin {}
            catch { message = error.localizedDescription }
        }
    }
}

private struct ServerSettings: View {
    @Environment(\.dismiss) private var dismiss
    @State var server: String
    let save: (String) throws -> Void
    @State private var error: String?

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    TextField("https://opentab.example.com", text: $server)
                        .keyboardType(.URL).textInputAutocapitalization(.never)
                        .autocorrectionDisabled().accessibilityLabel("HTTPS address")
                    Button("Use default server") { server = Connection.defaultServer }
                } footer: {
                    Text("Only use a server you trust. It can see your tabs. Use the same address on every device. Open OpenTab to see received tabs or enable encrypted alerts.")
                }
                if let error { Text(error).foregroundStyle(.red) }
            }
            .navigationTitle("Server").navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Save") {
                        guard let origin = Connection.origin(server) else {
                            error = "Enter an HTTPS address without a path, credentials, query or fragment."
                            return
                        }
                        do { try save(origin); dismiss() } catch { self.error = error.localizedDescription }
                    }
                }
            }
        }.presentationDetents([.medium, .large])
    }
}

private struct InboxView: View {
    let tabs: [PendingTab]
    let acknowledge: (PendingTab) -> Void
    @Environment(\.openURL) private var openURL

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            Text("Received tabs").font(.title2.bold())
            if tabs.isEmpty { Text("Open the app or refresh to check for tabs.").foregroundStyle(.secondary) }
            ForEach(tabs) { tab in
                HStack {
                    Button {
                        openURL(tab.url) { opened in if opened { acknowledge(tab) } }
                    } label: {
                        VStack(alignment: .leading) {
                            Text(tab.title ?? tab.url.absoluteString).lineLimit(1)
                            Text(tab.url.host ?? "").font(.caption).foregroundStyle(.secondary)
                        }
                    }.disabled(!tab.url.isWebLink)
                    Spacer()
                    Button("Dismiss", systemImage: "xmark.circle") { acknowledge(tab) }
                        .labelStyle(.iconOnly).frame(width: 44, height: 44)
                }
            }
        }.frame(maxWidth: .infinity, alignment: .leading).padding(.bottom, 22)
    }
}
