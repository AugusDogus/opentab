import CryptoKit
import Foundation

struct TabPreview: Decodable {
    let id: String
    let title: String

    static func open(_ sealed: String, seed: Data?, legacyKey: Data?) throws -> TabPreview {
        guard let bytes = Data(base64Encoded: sealed) else {
            throw CryptoKitError.incorrectParameterSize
        }
        let key: SymmetricKey
        if bytes.count == 2172, let seed {
            let recipient = try XWingMLKEM768X25519.PrivateKey(seedRepresentation: seed, publicKey: nil)
            let shared = try recipient.decapsulate(bytes.prefix(1120))
            key = HKDF<SHA256>.deriveKey(inputKeyMaterial: shared, salt: Data(count: 32),
                                         info: Data("opentab-preview-xwing-v1".utf8), outputByteCount: 32)
        } else if bytes.count == 1052, let legacyKey, legacyKey.count == 32 {
            key = SymmetricKey(data: legacyKey)
        } else {
            throw CryptoKitError.incorrectParameterSize
        }
        let box = try AES.GCM.SealedBox(combined: bytes.suffix(1052))
        let data = try AES.GCM.open(box, using: key)
        return try JSONDecoder().decode(TabPreview.self, from: data)
    }
}
