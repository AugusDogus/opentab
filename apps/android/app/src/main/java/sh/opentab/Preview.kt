package sh.opentab

import java.security.SecureRandom
import java.util.Base64
import javax.crypto.Cipher
import javax.crypto.spec.GCMParameterSpec
import javax.crypto.spec.SecretKeySpec
import org.bouncycastle.crypto.digests.SHA256Digest
import org.bouncycastle.crypto.generators.HKDFBytesGenerator
import org.bouncycastle.crypto.params.HKDFParameters
import org.bouncycastle.pqc.crypto.xwing.XWingKEMExtractor
import org.bouncycastle.pqc.crypto.xwing.XWingPrivateKeyParameters

data class Preview(val id: String, val title: String)

object PreviewKey {
    fun generate(): String = Base64.getEncoder().encodeToString(
        ByteArray(32).also { SecureRandom().nextBytes(it) })

    private fun privateKey(seed: String) = XWingPrivateKeyParameters(
        Base64.getDecoder().decode(seed).also { require(it.size == 32) })

    fun publicKey(seed: String): String =
        Base64.getEncoder().encodeToString(privateKey(seed).publicKeyParameters.encoded)

    fun open(seed: String, sealed: String): String {
        val bytes = Base64.getDecoder().decode(sealed)
        require(bytes.size == 2172)
        val extractor = XWingKEMExtractor(privateKey(seed))
        val shared = extractor.extractSecret(bytes.copyOfRange(0, 1120))
        val hkdf = HKDFBytesGenerator(SHA256Digest())
        hkdf.init(HKDFParameters(shared, ByteArray(32), "opentab-preview-xwing-v1".toByteArray()))
        val key = ByteArray(32).also { hkdf.generateBytes(it, 0, it.size) }
        return openBox(key, bytes, 1120)
    }
}

// Read the original private-server format only with a pre-upgrade symmetric key.
fun decryptPreview(key: String, sealed: String): String =
    openBox(Base64.getDecoder().decode(key), Base64.getDecoder().decode(sealed), 0)

private fun openBox(secret: ByteArray, bytes: ByteArray, offset: Int): String {
    require(bytes.size == offset + 1052 && secret.size == 32)
    val cipher = Cipher.getInstance("AES/GCM/NoPadding")
    cipher.init(Cipher.DECRYPT_MODE, SecretKeySpec(secret, "AES"), GCMParameterSpec(128, bytes, offset, 12))
    return cipher.doFinal(bytes, offset + 12, bytes.size - offset - 12).decodeToString().trimEnd()
}
