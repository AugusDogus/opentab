import Foundation
import Security

struct Device: Decodable, Identifiable {
    let id: String
    let name: String
    let platform: String
    let available: Bool
}

struct Profile: Decodable {
    let name: String
    let current: String
    let devices: [Device]
}

struct Delivery: Decodable {
    let accepted: Int
    let failed: Int

    var summary: String {
        if failed > 0 { return "Sent to \(accepted). \(failed) unavailable." }
        return accepted == 1 ? "Tab sent to 1 device" : "Tab sent to \(accepted) devices"
    }
}

enum OpenTabError: LocalizedError {
    case signedOut
    case failed(String)

    var errorDescription: String? {
        switch self {
        case .signedOut: "Sign in to OpenTab again."
        case .failed(let message): message
        }
    }
}

struct PendingTab: Decodable, Identifiable {
    let id: String
    let title: String?
    let url: URL
}

struct Connection: Codable {
    static var defaultServer: String {
        Bundle.main.object(forInfoDictionaryKey: "OpenTabServer") as? String ?? "https://opentab.sh"
    }

    let server: String
    let token: String?
    var custom: Bool { server != Self.defaultServer }

    static func origin(_ input: String) -> String? {
        let value = input.trimmingCharacters(in: .whitespacesAndNewlines)
        guard var parts = URLComponents(string: value, encodingInvalidCharacters: false),
              parts.scheme?.lowercased() == "https", let host = parts.host, !host.isEmpty,
              !host.contains("*"), parts.user == nil, parts.password == nil,
              parts.percentEncodedPath.isEmpty || parts.percentEncodedPath == "/",
              parts.query == nil, parts.fragment == nil, (1...65535).contains(parts.port ?? 443)
        else { return nil }
        parts.scheme = "https"
        parts.host = host.lowercased()
        if parts.port == 443 { parts.port = nil }
        parts.path = ""
        return parts.url?.absoluteString
    }
}

enum Credential {
    private static var query: [String: Any] {
        [kSecClass as String: kSecClassGenericPassword,
         kSecAttrService as String: "sh.opentab",
         kSecAttrAccount as String: "session",
         kSecAttrAccessGroup as String: Bundle.main.object(forInfoDictionaryKey: "AccessGroup") ?? ""]
    }

    static func connection() throws -> Connection {
        var lookup = query
        lookup[kSecReturnData as String] = true
        var result: CFTypeRef?
        let status = SecItemCopyMatching(lookup as CFDictionary, &result)
        if status == errSecItemNotFound { return Connection(server: Connection.defaultServer, token: nil) }
        guard status == errSecSuccess, let data = result as? Data else {
            throw OpenTabError.failed("Unlock your device and try again.")
        }
        // Earlier releases stored only the hosted device token.
        if data.first != 0x7B {
            return Connection(server: Connection.defaultServer, token: String(decoding: data, as: UTF8.self))
        }
        return try JSONDecoder().decode(Connection.self, from: data)
    }

    static func save(_ connection: Connection) throws {
        let data = try JSONEncoder().encode(connection)
        let status = SecItemUpdate(query as CFDictionary, [kSecValueData as String: data] as CFDictionary)
        if status == errSecSuccess { return }
        guard status == errSecItemNotFound else {
            throw OpenTabError.failed("Could not update your server and session. Unlock your device and retry.")
        }
        var record = query
        record[kSecValueData as String] = data
        record[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        guard SecItemAdd(record as CFDictionary, nil) == errSecSuccess else {
            throw OpenTabError.failed("Could not save your session in Keychain. Try signing in again.")
        }
    }
}

private final class NoRedirects: NSObject, URLSessionTaskDelegate {
    func urlSession(_ session: URLSession, task: URLSessionTask,
                    willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest,
                    completionHandler: @escaping @Sendable (URLRequest?) -> Void) {
        completionHandler(nil)
    }
}

enum API {
    struct Success: Decodable { let ok: Bool }
    struct Session: Decodable { let token: String }
    private struct Failure: Decodable { let message: String }

    static func endpoint(_ path: String, server: String) throws -> URL {
        guard let host = Connection.origin(server),
              let url = URL(string: host + path), url.scheme == "https", url.host != nil else {
            throw OpenTabError.failed("OpenTab needs a valid HTTPS server address.")
        }
        return url
    }

    static func request<T: Decodable>(_ path: String, body: [String: String?]? = nil) async throws -> T {
        let connection = try Credential.connection()
        var request = URLRequest(url: try endpoint(path, server: connection.server))
        request.httpShouldHandleCookies = false
        if path.hasPrefix("/v1/") {
            guard let token = connection.token else { throw OpenTabError.signedOut }
            request.setValue("Bearer " + token, forHTTPHeaderField: "Authorization")
        }
        if let body {
            request.httpMethod = "POST"
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            request.httpBody = try JSONEncoder().encode(body)
        }
        let (data, response) = try await URLSession.shared.data(for: request, delegate: NoRedirects())
        let code = (response as? HTTPURLResponse)?.statusCode
        if code == 401 { throw OpenTabError.signedOut }
        guard code == 200 else {
            let error = try? JSONDecoder().decode(Failure.self, from: data)
            throw OpenTabError.failed(error?.message ?? "OpenTab could not complete your request. Try again.")
        }
        return try JSONDecoder().decode(T.self, from: data)
    }

    static func update(_ path: String, _ body: [String: String?]) async throws {
        let _: Success = try await request(path, body: body)
    }
}

extension URL {
    var isWebLink: Bool {
        guard let scheme = scheme?.lowercased() else { return false }
        return ["http", "https"].contains(scheme) && host != nil && user == nil && password == nil
    }
}
