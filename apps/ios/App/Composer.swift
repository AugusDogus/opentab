import SwiftUI

struct Draft: Identifiable {
    let id = UUID()
    var target: String?
}

extension Profile {
    var setupHint: String {
        devices.contains { $0.id != current }
            ? "Turn on notifications in OpenTab on your other device. Then refresh this list."
            : "Sign in to OpenTab on another phone or in the browser extension with the same account. Then refresh this list."
    }

    var destinations: [Device] {
        devices.filter { $0.id != current && $0.available }
    }
}

struct DeviceIcon: View {
    let device: Device

    private var style: (String, Color) {
        if device.platform == "browser" { return ("laptopcomputer", .purple) }
        if device.name.lowercased().hasPrefix("ipad") { return ("ipad", .orange) }
        if device.platform == "android" { return ("smartphone", .teal) }
        return ("iphone", .blue)
    }

    var body: some View {
        let (symbol, color) = style
        Image(systemName: symbol).font(.system(size: 22, weight: .medium))
            .frame(width: 48, height: 48).foregroundStyle(color)
            .background(color.opacity(0.12), in: .circle)
            .accessibilityHidden(true)
    }
}

struct Composer: View {
    let profile: Profile
    let signedOut: () throws -> Void
    @Environment(\.dismiss) private var dismiss
    @State private var link = ""
    @State private var target: String?
    @State private var sending = false
    @State private var error: String?
    @State private var delivery: Delivery?

    init(profile: Profile, initialTarget: String?, signedOut: @escaping () throws -> Void) {
        self.profile = profile
        self.signedOut = signedOut
        _target = State(initialValue: initialTarget ?? (profile.destinations.count == 1 ? profile.destinations.first?.id : nil))
    }

    private var url: URL? {
        guard let url = URL(string: link.trimmingCharacters(in: .whitespacesAndNewlines)),
              url.isWebLink else { return nil }
        return url
    }

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 18) {
                    if let delivery {
                        VStack(spacing: 16) {
                            Image(systemName: "checkmark.circle.fill").font(.largeTitle).foregroundStyle(.mint)
                            Text(delivery.summary).font(.headline)
                            Button("Done") { dismiss() }.buttonStyle(.glassProminent)
                        }.frame(maxWidth: .infinity).padding(.top, 36)
                    } else {
                        TextField("Paste or type a link", text: $link)
                            .keyboardType(.URL).textContentType(.URL).textInputAutocapitalization(.never)
                            .autocorrectionDisabled().padding(18).background(.quaternary, in: .rect(cornerRadius: 16))
                        if !link.isEmpty && url == nil {
                            Text("Enter a full link starting with https:// or http://.").font(.callout).foregroundStyle(.red)
                        }
                        if profile.destinations.isEmpty {
                            Text(profile.setupHint)
                        } else {
                            Text("Send to").font(.headline)
                            if profile.destinations.count > 1 { option(nil) }
                            ForEach(profile.destinations) { device in option(device) }
                        }
                        if let error { Text(error).font(.callout).foregroundStyle(.red) }
                        Button {
                            if let url { send(url) }
                        } label: {
                            Label(sending ? "Sending…" : "Send", systemImage: "paperplane")
                                .frame(maxWidth: .infinity, minHeight: 30)
                        }.buttonStyle(.glassProminent).controlSize(.large)
                            .disabled(url == nil || profile.destinations.isEmpty)
                    }
                }.padding(22)
            }
            .navigationTitle("Send a tab").navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Close", systemImage: "xmark") { dismiss() }
                }
            }
        }
        .disabled(sending).interactiveDismissDisabled(sending)
    }

    private func option(_ device: Device?) -> some View {
        Button {
            target = device?.id
        } label: {
            HStack(spacing: 14) {
                if let device { DeviceIcon(device: device) }
                else { Image(systemName: "paperplane").frame(width: 48, height: 48) }
                Text(device?.name ?? "All devices").font(.headline).foregroundStyle(.primary)
                Spacer()
                Image(systemName: target == device?.id ? "checkmark.circle.fill" : "circle")
                    .font(.title2).foregroundStyle(target == device?.id ? Color.blue : Color.secondary)
            }.contentShape(.rect)
        }.buttonStyle(.plain).accessibilityAddTraits(target == device?.id ? .isSelected : [])
    }

    private func send(_ url: URL) {
        sending = true
        error = nil
        Task {
            defer { sending = false }
            do {
                var body = ["url": url.absoluteString]
                body["target"] = target
                delivery = try await API.request("/v1/send", body: body)
            } catch OpenTabError.signedOut {
                do { try signedOut() } catch { self.error = error.localizedDescription }
            } catch { self.error = error.localizedDescription }
        }
    }
}
