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
        if (!api.custom && api.signedIn() && getSystemService(NotificationManager::class.java).tabsEnabled()) {
            runCatching { runBlocking { api.push(token) } }
                .onFailure { android.util.Log.w("OpenTab", "Will retry push registration on next launch") }
        }
    }

    override fun onMessageReceived(message: RemoteMessage) {
        val api = Api(this)
        if (api.custom || !api.signedIn()) return
        val link = notificationLink(message.data["url"]) ?: return
        val manager = getSystemService(NotificationManager::class.java)
        manager.createNotificationChannel(NotificationChannel("tabs", "Tabs", NotificationManager.IMPORTANCE_HIGH))
        if (!manager.tabsEnabled()) return
        val intent = Intent(Intent.ACTION_VIEW, link.toUri()).addCategory(Intent.CATEGORY_BROWSABLE)
        val open = PendingIntent.getActivity(this, 0, intent, PendingIntent.FLAG_IMMUTABLE)
        manager.notify(message.messageId, 0, Notification.Builder(this, "tabs")
            .setSmallIcon(R.drawable.notification).setContentTitle("OpenTab")
            .setContentText(message.data["title"] ?: link).setContentIntent(open).setAutoCancel(true).build())
    }
}
