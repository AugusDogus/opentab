import CryptoKit
import Foundation

struct TabPreview: Decodable {
    let id: String
    let title: String

    static func open(_ sealed: String, key: Data) throws -> TabPreview {
        guard let bytes = Data(base64Encoded: sealed), bytes.count == 1052, key.count == 32 else {
            throw CryptoKitError.incorrectParameterSize
        }
        let box = try AES.GCM.SealedBox(combined: bytes)
        let data = try AES.GCM.open(box, using: SymmetricKey(data: key))
        return try JSONDecoder().decode(TabPreview.self, from: data)
    }
}
