package sh.opentab

import android.Manifest
import android.app.Application
import android.app.NotificationManager
import android.content.Intent
import android.net.Uri
import androidx.core.net.toUri
import android.os.Build
import android.os.Bundle
import android.provider.Settings
import androidx.activity.SystemBarStyle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContracts
import androidx.activity.viewModels
import androidx.browser.customtabs.CustomTabsIntent
import androidx.compose.runtime.*
import androidx.lifecycle.AndroidViewModel
import androidx.lifecycle.viewModelScope
import com.google.firebase.FirebaseApp
import com.google.firebase.messaging.FirebaseMessaging
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch
import kotlinx.coroutines.tasks.await
import org.json.JSONObject
import java.security.SecureRandom

class MainActivity : ComponentActivity() {
    private val model by viewModels<Home>()
    private val settings = registerForActivityResult(ActivityResultContracts.StartActivityForResult()) {
        model.notifications(getSystemService(NotificationManager::class.java).tabsEnabled())
    }
    private val permission = registerForActivityResult(ActivityResultContracts.RequestPermission()) {
        model.notifications(it)
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enableEdgeToEdge(statusBarStyle = SystemBarStyle.dark(android.graphics.Color.TRANSPARENT))
        if (freshIntent(savedInstanceState != null, intent.flags)) accept(intent)
        setContent {
            LaunchedEffect(model.busy, model.tappedPreview) {
                if (!model.busy) model.openPreview { link ->
                    startActivity(Intent(Intent.ACTION_VIEW, link.toUri()).addCategory(Intent.CATEGORY_BROWSABLE))
                }
            }
            OpenTabTheme {
                Screen(model, signIn = { provider ->
                    CustomTabsIntent.Builder().build().launchUrl(this, model.login(provider))
                }, notifications = {
                    val manager = getSystemService(NotificationManager::class.java)
                    when {
                        manager.tabsEnabled() -> model.notifications(true)
                        Build.VERSION.SDK_INT >= 33 && !manager.areNotificationsEnabled() &&
                            !model.requestedPermission -> {
                            model.requestedPermission = true
                            permission.launch(Manifest.permission.POST_NOTIFICATIONS)
                        }
                        else -> settings.launch(Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS)
                            .putExtra(Settings.EXTRA_APP_PACKAGE, packageName))
                    }
                }, close = { finish() })
            }
        }
    }

    override fun onResume() {
        super.onResume()
        if (model.profile != null) model.reload()
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        accept(intent)
    }

    private fun accept(intent: Intent) {
        when (intent.action) {
            "sh.opentab.OPEN_PREVIEW" -> if (model.signedIn) {
                model.tappedPreview = intent.getStringExtra("sealed")?.takeIf { it.length == 1404 || it.length == 2896 }
            }
            Intent.ACTION_SEND -> model.share(intent.getCharSequenceExtra(Intent.EXTRA_TEXT)?.toString(),
                intent.getCharSequenceExtra(Intent.EXTRA_SUBJECT)?.toString())
            Intent.ACTION_VIEW -> {
                val uri = intent.data ?: return
                if (!model.custom && uri.toString() == "opentab://review") model.reviewRequested = true
                else if (uri.scheme == "opentab" && uri.host == "login") {
                    uri.getQueryParameter("code")?.let(model::exchange)
                }
            }
        }
    }
}

class Home(private val app: Application) : AndroidViewModel(app) {
    private val api = Api(app)
    var server by mutableStateOf(api.server)
        private set
    val custom get() = server != BuildConfig.SERVER
    var pending by mutableStateOf<List<PendingTab>>(emptyList())
        private set
    var relayEnabled by mutableStateOf(api.alertsEnabled)
        private set
    var tappedPreview by mutableStateOf<String?>(null)
    var requestedPermission = false
    var reviewRequested by mutableStateOf(false)
    var profile by mutableStateOf<Profile?>(null)
    var busy by mutableStateOf(false)
    var sendInFlight by mutableStateOf(false)
        private set
    var message by mutableStateOf<String?>(null)
    var draft by mutableStateOf<Draft?>(null)
        private set
    var receipt by mutableStateOf<String?>(null)
    val signedIn get() = api.signedIn()

    init { if (signedIn) reload(sync = true) }

    private fun perform(action: suspend () -> Unit) {
        if (busy) return
        busy = true
        message = null
        viewModelScope.launch {
            try {
                action()
            } catch (e: CancellationException) {
                throw e
            } catch (e: SignedOut) {
                clear()
                message = e.message
            } catch (e: Exception) {
                message = e.message ?: "Could not reach OpenTab. Try again."
            } finally {
                busy = false
            }
        }
    }

    fun selectServer(origin: String) {
        if (busy || signedIn) return
        api.selectServer(origin)
        server = api.server
        message = null
    }

    fun login(provider: String): Uri {
        val proof = ByteArray(32).also { SecureRandom().nextBytes(it) }.hex()
        api.verifier = proof
        val path = if (provider == "review") "/review/" else "/login/"
        return (server + path).toUri().buildUpon()
            .appendQueryParameter("platform", "android").appendQueryParameter("provider", provider)
            .appendQueryParameter("challenge", challenge(proof)).build()
    }

    fun exchange(code: String) = perform {
        api.exchange(code)
        load(sync = true)
    }

    fun reload(sync: Boolean = false) = perform { load(sync) }

    private suspend fun load(sync: Boolean) {
        profile = api.profile()
        pending = api.pending()
        val allowed = app.getSystemService(NotificationManager::class.java).tabsEnabled()
        val check = if (custom) relayEnabled && (sync || api.needsRenewal || !allowed)
            else sync || allowed != api.alertsEnabled
        if (check && !(allowed && registered())) syncPush()
    }

    private suspend fun registered(): Boolean {
        if (FirebaseApp.getApps(app).isEmpty()) return false
        // The hosted server reports this device as unavailable once its push token is gone.
        val available = profile?.run { devices.any { it.id == current && it.available } } == true
        return available && api.registered(FirebaseMessaging.getInstance().token.await())
    }

    fun acknowledge(tab: PendingTab) = perform {
        api.request("/v1/ack", JSONObject().put("id", tab.id))
        pending = pending.filterNot { it.id == tab.id }
    }

    fun openPreview(open: (String) -> Unit) {
        val sealed = tappedPreview ?: return
        tappedPreview = null
        perform {
            val tab = api.received(sealed)
            if (tab == null) {
                message = "This tab is no longer available."
                return@perform
            }
            open(tab.url)
            api.request("/v1/ack", JSONObject().put("id", tab.id))
            pending = pending.filterNot { it.id == tab.id }
        }
    }

    fun disableRelay() = perform {
        api.disableAlerts()
        relayEnabled = false
        app.getSystemService(NotificationManager::class.java).cancelAll()
    }

    private suspend fun syncPush() {
        if (FirebaseApp.getApps(app).isEmpty()) {
            message = "This build needs Firebase configuration for notifications."
            return
        }
        val enabled = app.getSystemService(NotificationManager::class.java).tabsEnabled()
        if (enabled) api.registerAlerts(FirebaseMessaging.getInstance().token.await(), enable = true)
        else api.disableAlerts()
        relayEnabled = api.alertsEnabled
        if (!custom) profile = api.profile()
    }

    fun notifications(granted: Boolean) = perform {
        if (custom && !granted) { api.disableAlerts(); relayEnabled = false } else syncPush()
        if (!granted) message = "Allow notifications in Android settings to receive tabs."
    }

    fun share(text: String?, subject: String?) {
        draft = webLink(text)?.let { Draft.Shared(it, subject) }
        message = null
        // onResume reloads right after a share and clears message, so report this in the snackbar.
        if (draft == null) receipt = "Share text containing a web link."
    }

    fun compose(target: String? = null) {
        message = null
        draft = Draft.New(target)
    }

    fun dismissDraft() {
        draft = null
        message = null
    }

    fun send(url: String, target: String?, close: () -> Unit) = perform {
        val sending = draft ?: return@perform
        val title = (sending as? Draft.Shared)?.takeIf { it.url == url }?.title
        sendInFlight = true
        val result = try {
            api.request("/v1/send", JSONObject().put("url", url).put("title", title).put("target", target))
        } finally {
            sendInFlight = false
        }
        if (draft !== sending) return@perform
        val accepted = result.getInt("accepted")
        val failed = result.getInt("failed")
        draft = null
        if (failed > 0) message = "Sent to $accepted. $failed unavailable."
        else if (sending is Draft.Shared) close()
        else receipt = if (accepted == 1) "Tab sent to 1 device" else "Tab sent to $accepted devices"
    }

    fun remove(id: String) = perform {
        api.request("/v1/remove", JSONObject().put("id", id))
        if (id == profile?.current) clear() else profile = api.profile()
    }

    fun deleteAccount() = perform {
        api.request("/v1/delete-account", JSONObject())
        clear()
    }

    fun clear() {
        pending = emptyList()
        api.clear()
        relayEnabled = false
        tappedPreview = null
        app.getSystemService(NotificationManager::class.java).cancelAll()
        dismissDraft()
        profile = null
    }
}
