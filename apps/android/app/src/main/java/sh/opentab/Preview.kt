package sh.opentab

import java.util.Base64
import javax.crypto.Cipher
import javax.crypto.spec.GCMParameterSpec
import javax.crypto.spec.SecretKeySpec

data class Preview(val id: String, val title: String)

fun decryptPreview(key: String, sealed: String): String {
    val bytes = Base64.getDecoder().decode(sealed)
    val secret = Base64.getDecoder().decode(key)
    require(bytes.size == 1052 && secret.size == 32)
    val cipher = Cipher.getInstance("AES/GCM/NoPadding")
    cipher.init(Cipher.DECRYPT_MODE, SecretKeySpec(secret, "AES"), GCMParameterSpec(128, bytes, 0, 12))
    return cipher.doFinal(bytes, 12, bytes.size - 12).decodeToString().trimEnd()
}
