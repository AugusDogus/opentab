import SwiftUI
import UniformTypeIdentifiers

final class ShareViewController: UIViewController {
    override func viewDidLoad() {
        super.viewDidLoad()
        let items = extensionContext?.inputItems.compactMap { $0 as? NSExtensionItem } ?? []
        let providers = items.flatMap { $0.attachments ?? [] }
        let view = ShareStatus(providers: providers) { [weak self] in
            self?.extensionContext?.completeRequest(returningItems: nil)
        }
        let host = UIHostingController(rootView: view)
        addChild(host)
        host.view.frame = self.view.bounds
        host.view.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        self.view.addSubview(host.view)
        host.didMove(toParent: self)
    }
}

private struct ShareStatus: View {
    let providers: [NSItemProvider]
    let done: () -> Void
    @State private var result: Result<Delivery, Error>?

    var body: some View {
        VStack(spacing: 22) {
            if let result {
                switch result {
                case .success(let delivery):
                    Image(systemName: "checkmark.circle.fill").foregroundStyle(.mint).font(.system(size: 54))
                    Text(delivery.summary).font(.title2.bold())
                case .failure(let error):
                    Image(systemName: "exclamationmark.circle").foregroundStyle(.orange).font(.system(size: 54))
                    Text(error.localizedDescription).multilineTextAlignment(.center)
                }
                Button("Done", action: done).buttonStyle(.glassProminent).controlSize(.large)
            } else {
                ProgressView("Sending tab…")
            }
        }.padding().task {
            do {
                let url = try await sharedLink()
                let delivery: Delivery = try await API.request("/v1/send", body: ["url": url.absoluteString])
                result = .success(delivery)
            } catch { result = .failure(error) }
        }
    }

    private func sharedLink() async throws -> URL {
        for type in [UTType.url, .plainText] {
            for item in providers where item.hasItemConformingToTypeIdentifier(type.identifier) {
                let value = try await item.loadItem(forTypeIdentifier: type.identifier)
                if let url = value as? URL, url.isWebLink { return url }
                if let text = value as? String {
                    let detector = try NSDataDetector(types: NSTextCheckingResult.CheckingType.link.rawValue)
                    let range = NSRange(text.startIndex..., in: text)
                    if let url = detector.firstMatch(in: text, range: range)?.url, url.isWebLink { return url }
                }
            }
        }
        throw OpenTabError.failed("Choose a web link to send.")
    }
}
