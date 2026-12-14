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

enum Credential {
    private static var query: [String: Any] {
        [kSecClass as String: kSecClassGenericPassword,
         kSecAttrService as String: "sh.opentab",
         kSecAttrAccount as String: "session",
         kSecAttrAccessGroup as String: Bundle.main.object(forInfoDictionaryKey: "AccessGroup") ?? ""]
    }

    static func read() throws -> String? {
        var lookup = query
        lookup[kSecReturnData as String] = true
        var result: CFTypeRef?
        let status = SecItemCopyMatching(lookup as CFDictionary, &result)
        if status == errSecItemNotFound { return nil }
        guard status == errSecSuccess, let data = result as? Data else {
            throw OpenTabError.failed("Unlock your device and try again.")
        }
        return String(decoding: data, as: UTF8.self)
    }

    static func save(_ token: String?) throws {
        let removed = SecItemDelete(query as CFDictionary)
        guard removed == errSecSuccess || removed == errSecItemNotFound else {
            throw OpenTabError.failed("Could not clear the previous session. Unlock your device and retry.")
        }
        guard let token else { return }
        var record = query
        record[kSecValueData as String] = Data(token.utf8)
        record[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        guard SecItemAdd(record as CFDictionary, nil) == errSecSuccess else {
            throw OpenTabError.failed("Could not save your session in Keychain. Try signing in again.")
        }
    }
}

enum API {
    struct Success: Decodable { let ok: Bool }
    struct Session: Decodable { let token: String }
    private struct Failure: Decodable { let message: String }

    static func endpoint(_ path: String) throws -> URL {
        guard let host = Bundle.main.object(forInfoDictionaryKey: "OpenTabServer") as? String,
              let url = URL(string: host + path), url.scheme == "https", url.host != nil else {
            throw OpenTabError.failed("OpenTab needs a valid HTTPS server address.")
        }
        return url
    }

    static func request<T: Decodable>(_ path: String, body: [String: String?]? = nil) async throws -> T {
        var request = URLRequest(url: try endpoint(path))
        if path.hasPrefix("/v1/") {
            guard let token = try Credential.read() else { throw OpenTabError.signedOut }
            request.setValue("Bearer " + token, forHTTPHeaderField: "Authorization")
        }
        if let body {
            request.httpMethod = "POST"
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            request.httpBody = try JSONEncoder().encode(body)
        }
        let (data, response) = try await URLSession.shared.data(for: request)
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
