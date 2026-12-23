package sh.opentab

import java.util.Base64
import javax.crypto.Cipher
import javax.crypto.spec.GCMParameterSpec
import javax.crypto.spec.SecretKeySpec
import org.junit.Assert.*
import org.junit.Test

class PreviewTest {
    @Test fun authenticatesPaddedPreviewsBeforeDisplaying() {
        val key = ByteArray(32) { it.toByte() }
        val iv = ByteArray(12) { it.toByte() }
        val message = """{"id":"abc","title":"🍎 Private tab"}"""
        val bytes = message.toByteArray()
        val padded = ByteArray(1024) { 32 }.also { bytes.copyInto(it) }
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.ENCRYPT_MODE, SecretKeySpec(key, "AES"), GCMParameterSpec(128, iv))
        val combined = iv + cipher.doFinal(padded)
        fun encode(value: ByteArray) = Base64.getEncoder().encodeToString(value)
        assertEquals(message, decryptPreview(encode(key), encode(combined)))
        assertTrue(runCatching { decryptPreview(encode(ByteArray(32)), encode(combined)) }.isFailure)
        combined[22]++
        assertTrue(runCatching { decryptPreview(encode(key), encode(combined)) }.isFailure)
    }
}
