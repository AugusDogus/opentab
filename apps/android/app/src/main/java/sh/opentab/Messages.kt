package sh.opentab

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Intent
import androidx.core.net.toUri
import com.google.firebase.messaging.FirebaseMessagingService
import com.google.firebase.messaging.RemoteMessage
import kotlinx.coroutines.runBlocking

fun NotificationManager.tabsEnabled() = areNotificationsEnabled() &&
    getNotificationChannel("tabs")?.importance != NotificationManager.IMPORTANCE_NONE

class Messages : FirebaseMessagingService() {
    override fun onNewToken(token: String) {
        val api = Api(this)
        if ((!api.custom || api.alertsEnabled) && api.signedIn() && getSystemService(NotificationManager::class.java).tabsEnabled()) {
            runCatching { runBlocking { api.registerAlerts(token) } }
                .onFailure { android.util.Log.w("OpenTab", "Will retry push registration on next launch") }
        }
    }

    override fun onMessageReceived(message: RemoteMessage) {
        val api = Api(this)
        if (!api.signedIn()) return
        val intent: Intent
        val title: String
        if (api.custom || api.alertsEnabled || message.data.containsKey("sealed")) {
            val sealed = message.data["sealed"] ?: return
            val preview = api.preview(sealed) ?: return
            title = preview.title
            intent = Intent(this, MainActivity::class.java).setAction("sh.opentab.OPEN_PREVIEW")
                .putExtra("sealed", sealed)
        } else {
            val link = notificationLink(message.data["url"]) ?: return
            title = message.data["title"] ?: link
            intent = Intent(Intent.ACTION_VIEW, link.toUri()).addCategory(Intent.CATEGORY_BROWSABLE)
        }
        val manager = getSystemService(NotificationManager::class.java)
        manager.createNotificationChannel(NotificationChannel("tabs", "Tabs", NotificationManager.IMPORTANCE_HIGH))
        if (!manager.tabsEnabled()) return
        val open = PendingIntent.getActivity(this, message.messageId.hashCode(), intent, PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
        manager.notify(message.messageId, 0, Notification.Builder(this, "tabs")
            .setSmallIcon(R.drawable.notification).setContentTitle("OpenTab")
            .setContentText(title).setContentIntent(open).setAutoCancel(true).build())
    }
}
