package sh.opentab

import java.net.URI
import java.net.URL
import java.security.MessageDigest

fun webLink(text: String?): String? {
    val link = text?.let { Regex("""https?://\S+""", RegexOption.IGNORE_CASE).find(it)?.value } ?: return null
    // Browsers send characters such as | and { unescaped, which java.net.URI rejects.
    val url = runCatching { URL(link) }.getOrNull() ?: return null
    return link.takeIf { !url.host.isNullOrEmpty() && url.userInfo == null }
}

fun notificationLink(value: String?): String? = webLink(value)?.takeIf { it == value }

fun ByteArray.hex() = joinToString("") { "%02x".format(it) }
fun challenge(verifier: String) = MessageDigest.getInstance("SHA-256").digest(verifier.toByteArray()).hex()

fun serverOrigin(input: String): String? {
    val uri = runCatching { URI(input.trim()) }.getOrNull() ?: return null
    val host = uri.host?.lowercase() ?: return null
    if (!uri.scheme.equals("https", ignoreCase = true) || uri.userInfo != null ||
        uri.rawPath !in listOf("", "/") || uri.rawQuery != null || uri.rawFragment != null ||
        uri.rawAuthority.endsWith(":") || (uri.port != -1 && uri.port !in 1..65535)) return null
    return if (uri.port == -1 || uri.port == 443) "https://$host" else "https://$host:${uri.port}"
}
