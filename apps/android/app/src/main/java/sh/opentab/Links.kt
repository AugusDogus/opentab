package sh.opentab

import java.net.URI
import java.security.MessageDigest

fun webLink(text: String?): String? {
    val link = text?.let { Regex("""https?://\S+""", RegexOption.IGNORE_CASE).find(it)?.value } ?: return null
    val uri = runCatching { URI(link) }.getOrNull() ?: return null
    return link.takeIf { uri.host != null && uri.userInfo == null }
}

fun notificationLink(value: String?): String? = webLink(value)?.takeIf { it == value }

fun ByteArray.hex() = joinToString("") { "%02x".format(it) }
fun challenge(verifier: String) = MessageDigest.getInstance("SHA-256").digest(verifier.toByteArray()).hex()
