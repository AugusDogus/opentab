package sh.opentab

enum class Platform { IOS, ANDROID, BROWSER }

data class PendingTab(val id: String, val url: String, val title: String?)
data class Device(val id: String, val name: String, val available: Boolean, val platform: Platform)
data class Profile(val name: String, val current: String, val devices: List<Device>) {
    val destinations get() = devices.filter { it.id != current && it.available }
    val setupHint get() = if (devices.none { it.id != current })
        "Sign in to OpenTab on another phone or in the browser extension with the same account. Then refresh this list."
    else "Turn on notifications in OpenTab on your other device. Then refresh this list."
    val initials get() = name.split(" ").filter(String::isNotBlank).take(2)
        .joinToString("") { it.take(1) }.uppercase().ifBlank { "?" }
}

sealed interface Draft {
    data class New(val target: String?) : Draft
    data class Shared(val url: String, val title: String?) : Draft
}
