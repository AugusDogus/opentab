import SwiftUI
import UserNotifications
import AuthenticationServices
import CryptoKit

@MainActor
final class Notifications: NSObject, UIApplicationDelegate, UNUserNotificationCenterDelegate, ObservableObject {
    @Published var token: String?
    @Published var failure: String?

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

    nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification) async -> UNNotificationPresentationOptions {
        guard (try? Credential.read()) != nil,
              let value = notification.request.content.userInfo["url"] as? String,
              URL(string: value)?.isWebLink == true else { return [] }
        return [.banner, .list, .sound]
    }

    nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse) async {
        guard response.actionIdentifier == UNNotificationDefaultActionIdentifier,
              let value = response.notification.request.content.userInfo["url"] as? String,
              let url = URL(string: value), url.isWebLink, (try? Credential.read()) != nil else { return }
        await UIApplication.shared.open(url)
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
                            if !busy { Button("Try again") { refresh() }.buttonStyle(.glass) }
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
            if url.absoluteString == "opentab://review" { review = true }
        }
        .alert("OpenTab store review", isPresented: $review) {
            if !hasSession {
                Button("Enter access code") { signIn("review") }
            }
            Button("Cancel", role: .cancel) {}
        } message: {
            Text(hasSession ? "Sign out before connecting a review account." : "Use the code in your review instructions to connect this device.")
        }
        .sheet(item: $draft) { item in
            if let profile {
                Composer(profile: profile, initialTarget: item.target) {
                    try clear()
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
            if value == .active && returningFromSettings {
                returningFromSettings = false
                refresh()
            }
        }
        .onChange(of: notifications.token) { _, token in
            if let token, hasSession { perform { try await saveToken(token) } }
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
            Button { signIn("apple") } label: {
                Label("Continue with Apple", systemImage: "apple.logo")
                    .frame(maxWidth: .infinity, minHeight: 32)
            }
            .buttonStyle(.glassProminent).tint(.primary).foregroundStyle(Color(.systemBackground))
            ForEach(["Google", "GitHub"], id: \.self) { provider in
                Button { signIn(provider.lowercased()) } label: {
                    HStack(spacing: 12) {
                        Image(provider.lowercased()).renderingMode(.template).resizable()
                            .frame(width: 20, height: 20).accessibilityHidden(true)
                        Text("Continue with " + provider)
                    }.frame(maxWidth: .infinity, minHeight: 32)
                }.buttonStyle(.glass).tint(.primary)
            }
            privacyLink.font(.footnote)
        }.controlSize(.large).font(.headline).padding(.top, 14)
    }

    @ViewBuilder private var privacyLink: some View {
        if let url = try? API.endpoint("/privacy/") {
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
                    privacyLink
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
            if !account.devices.contains(where: { $0.id == account.current && $0.available }) {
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
            let start = try API.endpoint("/\(path)/?platform=ios&provider=\(provider)&challenge=\(challenge)")
            let callback = try await authentication.authenticate(using: start, callbackURLScheme: "opentab")
            guard callback.host == "login",
                  let code = URLComponents(url: callback, resolvingAgainstBaseURL: false)?.queryItems?.first(where: { $0.name == "code" })?.value
            else { throw OpenTabError.signedOut }
            let session: API.Session = try await API.request("/api/exchange", body: [
                "verifier": proof, "code": code, "name": UIDevice.current.name
            ])
            try Credential.save(session.token)
            hasSession = true
            try await load()
            try await enablePush()
        }
    }

    private func load() async throws {
        let result: Profile = try await API.request("/v1/profile")
        profile = result
    }

    private func refresh() {
        perform {
            hasSession = try Credential.read() != nil
            if hasSession {
                try await load()
                let settings = await UNUserNotificationCenter.current().notificationSettings()
                if settings.authorizationStatus == .authorized {
                    if let token = notifications.token { try await saveToken(token) }
                    else { UIApplication.shared.registerForRemoteNotifications() }
                } else if profile?.devices.contains(where: { $0.id == profile?.current && $0.available }) == true {
                    try await API.update("/v1/push", ["token": nil])
                    try await load()
                }
            }
        }
    }

    private func enablePush() async throws {
        let center = UNUserNotificationCenter.current()
        if await center.notificationSettings().authorizationStatus == .denied,
           let settings = URL(string: UIApplication.openNotificationSettingsURLString) {
            returningFromSettings = true
            await UIApplication.shared.open(settings)
            return
        }
        if try await center.requestAuthorization(options: [.alert, .sound]) {
            if let token = notifications.token { try await saveToken(token) }
            else { UIApplication.shared.registerForRemoteNotifications() }
        } else { message = "Allow notifications in Settings to receive tabs." }
    }

    private func saveToken(_ token: String) async throws {
        try await API.update("/v1/push", ["token": token])
        try await load()
    }

    private func clear() throws {
        try Credential.save(nil)
        UNUserNotificationCenter.current().removeAllDeliveredNotifications()
        notifications.failure = nil
        draft = nil
        profile = nil
        hasSession = false
    }

    private func perform(_ action: @escaping @MainActor () async throws -> Void) {
        Task { @MainActor in
            busy = true
            message = nil
            defer { busy = false }
            do { try await action() }
            catch OpenTabError.signedOut {
                do { try clear() } catch { message = error.localizedDescription }
            }
            catch { message = error.localizedDescription }
        }
    }
}
