package sh.opentab

import android.content.Intent

// What this phone last registered for alerts. The address is the FCM token the server accepted.
data class Registration(val address: String?, val renewed: Long, val seeded: Boolean, val legacy: Boolean) {
    fun due(now: Long) = legacy || now - renewed > 7 * 86_400_000L
    fun current(token: String, now: Long) = seeded && address == token && !due(now)
}

// Recents relaunches a finished task with its original intent, which was already handled.
fun freshIntent(restored: Boolean, flags: Int) =
    !restored && flags and Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY == 0
