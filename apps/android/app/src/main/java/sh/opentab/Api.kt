package sh.opentab

import android.content.Context
import androidx.core.content.edit
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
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
    // FCM token rotation and the settings screen use different Api instances.
    private companion object { val relayLock = Mutex() }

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

    private fun readSecret(name: String): String? {
        val stored = prefs.getString(name, null) ?: return null
        val bytes = Base64.decode(stored, Base64.NO_WRAP)
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.DECRYPT_MODE, key, GCMParameterSpec(128, bytes, 0, 12))
        return cipher.doFinal(bytes, 12, bytes.size - 12).decodeToString()
    }

    private fun protect(value: String): String {
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.ENCRYPT_MODE, key)
        return Base64.encodeToString(cipher.iv + cipher.doFinal(value.toByteArray()), Base64.NO_WRAP)
    }

    fun signedIn() = prefs.contains("token")
    fun clear() {
        prefs.edit {
            remove("token"); remove("verifier"); remove("previewKey"); remove("previewSeed"); remove("renewed"); remove("address")
        }
    }

    val alertsEnabled get() = signedIn() && (prefs.contains("previewKey") || prefs.contains("renewed"))
    private val registration get() = Registration(prefs.getString("address", null), prefs.getLong("renewed", 0),
        prefs.contains("previewSeed"), prefs.contains("previewKey"))
    val needsRenewal get() = registration.due(System.currentTimeMillis())
    fun registered(address: String) = registration.current(address, System.currentTimeMillis())

    suspend fun registerAlerts(address: String, enable: Boolean = false) = relayLock.withLock {
        withContext(Dispatchers.IO) {
            val session = prefs.getString("token", null) ?: throw SignedOut()
            if (custom && !enable && !alertsEnabled) return@withContext
            val payload = if (custom) {
                val route = JSONObject(fetch("/api/relay/register",
                    JSONObject().put("platform", "android").put("token", address)))
                JSONObject().put("handle", route.getString("handle"))
            } else JSONObject().put("token", address)
            if (session != prefs.getString("token", null)) return@withContext
            // Keep the same seed if the server accepts the key but its response is lost.
            val seed = readSecret("previewSeed") ?: PreviewKey.generate().also {
                if (!prefs.edit().putString("previewSeed", protect(it)).commit())
                    throw IOException("Could not save your notification key. Try again.")
            }
            payload.put("publicKey", PreviewKey.publicKey(seed))
            fetch("/v1/alerts", payload, session)
            if (session == prefs.getString("token", null)) {
                prefs.edit {
                    remove("previewKey")
                    putString("address", address)
                    putLong("renewed", System.currentTimeMillis())
                }
            }
        }
    }

    suspend fun disableAlerts() = relayLock.withLock {
        val session = prefs.getString("token", null) ?: throw SignedOut()
        if (custom) fetch("/v1/relay", JSONObject().put("registration", JSONObject.NULL), session)
        else fetch("/v1/push", JSONObject().put("token", JSONObject.NULL), session)
        if (session == prefs.getString("token", null)) {
            prefs.edit { remove("previewKey"); remove("previewSeed"); remove("renewed"); remove("address") }
        }
    }

    fun preview(sealed: String): Preview? {
        if (!signedIn()) return null
        return runCatching {
            val data = when (sealed.length) {
                2896 -> PreviewKey.open(readSecret("previewSeed") ?: return null, sealed)
                1404 -> decryptPreview(readSecret("previewKey") ?: return null, sealed)
                else -> return null
            }
            val message = JSONObject(data)
            Preview(message.getString("id"), message.getString("title"))
        }.getOrNull()
    }

    suspend fun received(sealed: String): PendingTab? = withContext(Dispatchers.IO) {
        val preview = preview(sealed) ?: return@withContext null
        val result = fetch("/v1/received", JSONObject().put("id", preview.id))
        if (result == "null") return@withContext null
        val tab = JSONObject(result)
        if (tab.getString("id") != preview.id) return@withContext null
        val url = notificationLink(tab.getString("url")) ?: return@withContext null
        PendingTab(preview.id, url, preview.title)
    }

    suspend fun exchange(code: String) {
        val proof = verifier ?: throw IOException("Sign in again from this device.")
        val result = request("/api/exchange", JSONObject().put("code", code).put("verifier", proof)
            .put("name", android.os.Build.MODEL))
        withContext(Dispatchers.IO) { prefs.edit { putString("token", protect(result.getString("token"))) } }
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

    suspend fun pending(): List<PendingTab> {
        val tabs = JSONArray(fetch("/v1/pending"))
        return List(tabs.length()) { i ->
            val tab = tabs.getJSONObject(i)
            val url = notificationLink(tab.getString("url")) ?: throw IOException("The server returned an invalid link.")
            PendingTab(tab.getString("id"), url, if (tab.isNull("title")) null else tab.getString("title"))
        }
    }

    suspend fun request(path: String, body: JSONObject? = null) = JSONObject(fetch(path, body))

    private suspend fun fetch(path: String, body: JSONObject? = null, session: String? = null): String {
        val registering = path == "/api/relay/register"
        val origin = if (registering) "https://opentab.sh" else server
        return withContext(Dispatchers.IO) {
            val credential = if (path.startsWith("/v1/")) readSecret("token") ?: throw SignedOut() else null
            if (session != null && session != prefs.getString("token", null)) throw SignedOut()
            if (!registering && (origin != server || (path == "/v1/push" && custom) ||
                (path == "/v1/relay" && !custom))) throw SignedOut()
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
                if (status == 401 && !registering) throw SignedOut()
                if (status == 404 && path == "/v1/alerts" && custom)
                    throw IOException("Update your OpenTab Worker to enable encrypted alerts. Your inbox still works.")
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
