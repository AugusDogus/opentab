package sh.opentab

import android.content.Context
import androidx.core.content.edit
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import org.json.JSONArray
import org.json.JSONObject
import java.io.IOException
import java.net.HttpURLConnection
import java.net.URL
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

class SignedOut : IOException("Sign in to OpenTab again.")

class Api(context: Context) {
    private val prefs = context.getSharedPreferences("session", Context.MODE_PRIVATE)
    private val key by lazy {
        val store = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
        store.getKey("opentab", null) as? SecretKey ?: KeyGenerator.getInstance("AES", "AndroidKeyStore").run {
            init(KeyGenParameterSpec.Builder("opentab", KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes("GCM").setEncryptionPaddings("NoPadding").build())
            generateKey()
        }
    }

    val server get() = prefs.getString("server", null) ?: BuildConfig.SERVER
    val custom get() = server != BuildConfig.SERVER

    fun selectServer(origin: String) {
        require(serverOrigin(origin) == origin && !signedIn())
        prefs.edit { clear(); putString("server", origin) }
    }

    var verifier: String?
        get() = prefs.getString("verifier", null)
        set(value) { prefs.edit { putString("verifier", value) } }

    private var token: String?
        get() {
            val stored = prefs.getString("token", null) ?: return null
            val bytes = Base64.decode(stored, Base64.NO_WRAP)
            val cipher = Cipher.getInstance("AES/GCM/NoPadding")
            cipher.init(Cipher.DECRYPT_MODE, key, GCMParameterSpec(128, bytes, 0, 12))
            return cipher.doFinal(bytes, 12, bytes.size - 12).decodeToString()
        }
        set(value) {
            val stored = value?.let {
                val cipher = Cipher.getInstance("AES/GCM/NoPadding")
                cipher.init(Cipher.ENCRYPT_MODE, key)
                Base64.encodeToString(cipher.iv + cipher.doFinal(it.toByteArray()), Base64.NO_WRAP)
            }
            prefs.edit { putString("token", stored) }
        }

    fun signedIn() = prefs.contains("token")
    fun clear() { prefs.edit { remove("token"); remove("verifier") } }

    suspend fun exchange(code: String) {
        val proof = verifier ?: throw IOException("Sign in again from this device.")
        val result = request("/api/exchange", JSONObject().put("code", code).put("verifier", proof)
            .put("name", android.os.Build.MODEL))
        withContext(Dispatchers.IO) { token = result.getString("token") }
        verifier = null
    }

    suspend fun profile(): Profile {
        val result = request("/v1/profile")
        val devices = result.getJSONArray("devices")
        return Profile(result.getString("name"), result.getString("current"), List(devices.length()) {
            val item = devices.getJSONObject(it)
            Device(item.getString("id"), item.getString("name"), item.getBoolean("available"),
                Platform.valueOf(item.getString("platform").uppercase()))
        })
    }

    suspend fun push(value: String?) {
        if (!custom) request("/v1/push", JSONObject().put("token", value ?: JSONObject.NULL))
    }

    suspend fun pending(): List<PendingTab> {
        val tabs = JSONArray(fetch("/v1/pending"))
        return List(tabs.length()) { i ->
            val tab = tabs.getJSONObject(i)
            val url = notificationLink(tab.getString("url")) ?: throw IOException("The server returned an invalid link.")
            PendingTab(tab.getString("id"), url, if (tab.isNull("title")) null else tab.getString("title"))
        }
    }

    suspend fun request(path: String, body: JSONObject? = null) = JSONObject(fetch(path, body))

    private suspend fun fetch(path: String, body: JSONObject? = null): String {
        val origin = server
        return withContext(Dispatchers.IO) {
            val credential = if (path.startsWith("/v1/")) token ?: throw SignedOut() else null
            if (origin != server || (path == "/v1/push" && origin != BuildConfig.SERVER)) throw SignedOut()
            val connection = URL(origin + path).openConnection() as? HttpURLConnection
                ?: throw IOException("Invalid OpenTab server address.")
            try {
                connection.instanceFollowRedirects = false
                connection.connectTimeout = 15000
                connection.readTimeout = 20000
                if (credential != null) {
                    connection.setRequestProperty("Authorization", "Bearer $credential")
                }
                if (body != null) {
                    connection.doOutput = true
                    connection.setRequestProperty("Content-Type", "application/json")
                    connection.outputStream.use { it.write(body.toString().toByteArray()) }
                }
                val status = connection.responseCode
                if (status == 401) throw SignedOut()
                if (status !in 200..299) {
                    val response = connection.errorStream?.bufferedReader()?.use { it.readText() }
                    val hint = response?.let { runCatching { JSONObject(it).getString("message") }.getOrNull() }
                    throw IOException(hint ?: "OpenTab returned $status. Try again.")
                }
                connection.inputStream.bufferedReader().use { it.readText() }
            } finally {
                connection.disconnect()
            }
        }
    }
}
