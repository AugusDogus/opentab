package sh.opentab

import androidx.compose.animation.animateContentSize
import androidx.compose.foundation.*
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.KeyboardArrowRight
import androidx.compose.material.icons.filled.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.core.net.toUri

@Composable
fun OpenTabTheme(content: @Composable () -> Unit) {
    val colors = if (isSystemInDarkTheme()) darkColorScheme(
        primary = Color(0xFFACC5FF), surface = Color(0xFF11131B), onSurface = Color(0xFFF5F6FF),
        onSurfaceVariant = Color(0xFFA8AFC4), outlineVariant = Color(0xFF2B2E3B)
    ) else lightColorScheme(
        primary = Color(0xFF345AD4), surface = Color.White, onSurface = Color(0xFF151927),
        onSurfaceVariant = Color(0xFF676F84), outlineVariant = Color(0xFFE9ECF4)
    )
    MaterialTheme(colorScheme = colors, content = content)
}

private sealed interface Dialog {
    data object Help : Dialog
    data object Delete : Dialog
    data class Remove(val device: Device) : Dialog
}

@Composable
fun Screen(model: Home, signIn: (String) -> Unit, notifications: () -> Unit, close: () -> Unit) {
    val profile = model.profile
    var dialog by remember(profile) { mutableStateOf<Dialog?>(null) }
    val snacks = remember { SnackbarHostState() }
    val draft = model.draft
    LaunchedEffect(model.receipt) {
        model.receipt?.let {
            snacks.showSnackbar(it)
            model.receipt = null
        }
    }
    Surface(Modifier.fillMaxSize()) {
        BoxWithConstraints(contentAlignment = Alignment.TopCenter) {
            val height = (minOf(maxWidth, 560.dp) * .875f).coerceAtLeast(314.dp)
            Column(Modifier.widthIn(max = 560.dp).fillMaxSize().verticalScroll(rememberScrollState()), horizontalAlignment = Alignment.CenterHorizontally) {
                Box(Modifier.fillMaxWidth().height(height)) {
                    Image(painterResource(R.drawable.sky), null, Modifier.fillMaxSize(), contentScale = ContentScale.FillBounds)
                    if (profile != null) {
                        Header(profile, model.server, onRemove = { dialog = Dialog.Remove(it) }, onDelete = { dialog = Dialog.Delete })
                        val ready = profile.destinations.isNotEmpty()
                        Button(onClick = { if (ready) model.compose() else model.reload(sync = true) }, enabled = !model.busy,
                            modifier = Modifier.align(Alignment.BottomCenter).padding(bottom = 55.dp).heightIn(min = 54.dp),
                            colors = ButtonDefaults.buttonColors(containerColor = Color.White, contentColor = Color(0xFF2545AA)),
                            elevation = ButtonDefaults.buttonElevation(4.dp), contentPadding = PaddingValues(horizontal = 28.dp, vertical = 12.dp)) {
                            if (ready) Icon(painterResource(R.drawable.plane), null, Modifier.size(22.dp))
                            else Icon(Icons.Default.Refresh, null, Modifier.size(22.dp))
                            Spacer(Modifier.width(10.dp))
                            Text(if (ready) "Send a tab" else "Refresh devices", fontSize = 18.sp, fontWeight = FontWeight.SemiBold)
                        }
                    }
                }
                Column(Modifier.offset(y = (-28).dp).fillMaxWidth()
                    .background(MaterialTheme.colorScheme.surface, RoundedCornerShape(topStart = 28.dp, topEnd = 28.dp))
                    .navigationBarsPadding().padding(horizontal = 22.dp, vertical = 18.dp),
                    horizontalAlignment = Alignment.CenterHorizontally) {
                    Column(Modifier.widthIn(max = 520.dp).animateContentSize(), horizontalAlignment = Alignment.CenterHorizontally) {
                        if (model.busy) LinearProgressIndicator()
                        if (draft == null || profile == null) model.message?.let { ErrorText(it) }
                        when {
                            profile != null -> Devices(profile, model, notifications,
                                onRemove = { dialog = Dialog.Remove(it) }, onHelp = { dialog = Dialog.Help })
                            model.signedIn -> if (!model.busy) {
                                Button(onClick = { model.reload() }) { Text("Try again") }
                                TextButton(onClick = model::clear) { Text("Disconnect locally") }
                            }
                            else -> Login(signIn, model)
                        }
                    }
                }
            }
            SnackbarHost(snacks, Modifier.align(Alignment.BottomCenter).navigationBarsPadding())
        }
    }
    if (profile != null && draft != null) {
        Composer(draft, profile, model, close)
    }
    if (model.reviewRequested) {
        val dismiss = { model.reviewRequested = false }
        AlertDialog(
            onDismissRequest = dismiss,
            title = { Text("OpenTab store review") },
            text = {
                Text(if (model.signedIn) "Sign out before connecting a review account."
                    else "Use the code in your review instructions to connect this device.")
            },
            confirmButton = {
                if (!model.signedIn) TextButton(onClick = { dismiss(); signIn("review") },
                    enabled = !model.busy) { Text("Enter access code") }
            },
            dismissButton = { TextButton(onClick = dismiss) { Text("Cancel") } }
        )
    }
    dialog?.let { prompt ->
        val dismiss = { dialog = null }
        val device = (prompt as? Dialog.Remove)?.device
        AlertDialog(onDismissRequest = dismiss,
            title = { Text(when (prompt) {
                Dialog.Help -> "Share from your browser"
                Dialog.Delete -> "Delete your account?"
                is Dialog.Remove -> "Sign out ${prompt.device.name}?"
            }) },
            text = { Text(when (prompt) {
                Dialog.Help -> "Open a page in your browser, tap Share, then choose OpenTab. Pick a device and tap Send."
                Dialog.Delete -> "All devices and queued tabs will be permanently removed."
                is Dialog.Remove -> "You can sign in again later."
            }) },
            confirmButton = {
                TextButton(onClick = {
                    dismiss()
                    if (device != null) model.remove(device.id) else if (prompt == Dialog.Delete) model.deleteAccount()
                }) { Text(when (prompt) {
                    Dialog.Help -> "Got it"
                    Dialog.Delete -> "Delete account"
                    is Dialog.Remove -> "Sign out"
                }) }
            }, dismissButton = { if (prompt != Dialog.Help) TextButton(onClick = dismiss) { Text("Cancel") } })
    }
}

@Composable
private fun Header(profile: Profile, server: String, onRemove: (Device) -> Unit, onDelete: () -> Unit) {
    var expanded by remember { mutableStateOf(false) }
    val uriHandler = LocalUriHandler.current
    Row(Modifier.fillMaxWidth().statusBarsPadding().padding(horizontal = 22.dp, vertical = 10.dp),
        verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.SpaceBetween) {
        Brand(Color.White, false)
        Box {
            Surface(onClick = { expanded = true }, shape = CircleShape, color = Color.White.copy(alpha = .23f),
                border = BorderStroke(1.dp, Color.White.copy(alpha = .5f))) {
                Box(Modifier.size(44.dp).semantics { contentDescription = "Account, ${profile.name}" }, contentAlignment = Alignment.Center) {
                    Text(profile.initials, color = Color.White, fontWeight = FontWeight.Bold)
                }
            }
            DropdownMenu(expanded, { expanded = false }) {
                DropdownMenuItem(text = { Text(profile.name) }, enabled = false, onClick = {})
                if (server != BuildConfig.SERVER) {
                    DropdownMenuItem(text = { Text(server) }, enabled = false, onClick = {})
                } else DropdownMenuItem(text = { Text("Privacy policy") }, onClick = {
                    expanded = false
                    uriHandler.openUri("${BuildConfig.SERVER}/privacy/")
                })
                profile.devices.find { it.id == profile.current }?.let {
                    DropdownMenuItem(text = { Text("Sign out") }, onClick = { expanded = false; onRemove(it) })
                }
                DropdownMenuItem(text = { Text("Delete account", color = MaterialTheme.colorScheme.error) },
                    onClick = { expanded = false; onDelete() })
            }
        }
    }
}

@Composable
private fun Devices(profile: Profile, model: Home, notifications: () -> Unit, onRemove: (Device) -> Unit, onHelp: () -> Unit) {
    if (model.custom || model.pending.isNotEmpty()) Inbox(model)
    if (model.custom) {
        Text("Optional encrypted alerts use OpenTab’s relay. It sees your push token and timing. Your server encrypts the title and keeps the link.",
            style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
        TextButton(onClick = { if (model.relayEnabled) model.disableRelay() else notifications() }, enabled = !model.busy) {
            Text(if (model.relayEnabled) "Turn off encrypted alerts" else "Enable encrypted alerts")
        }
    }
    Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
        Text("Your devices", Modifier.weight(1f), fontWeight = FontWeight.Bold, fontSize = 23.sp, letterSpacing = (-.6).sp)
        IconButton(onClick = { model.reload(sync = true) }, enabled = !model.busy) {
            Icon(Icons.Default.Refresh, "Refresh devices", tint = MaterialTheme.colorScheme.onSurfaceVariant)
        }
    }
    profile.devices.sortedByDescending { it.id == profile.current }.forEachIndexed { index, device ->
        if (index > 0) HorizontalDivider(Modifier.padding(start = 62.dp))
        val current = profile.current == device.id
        Row(Modifier.fillMaxWidth().heightIn(min = 78.dp).padding(vertical = 8.dp), verticalAlignment = Alignment.CenterVertically) {
            DeviceIcon(device)
            Column(Modifier.weight(1f).padding(start = 14.dp)) {
                Text(device.name, fontWeight = FontWeight.SemiBold, fontSize = 17.sp)
                Row(verticalAlignment = Alignment.CenterVertically) {
                    if (!current && device.available) {
                        Box(Modifier.size(7.dp).background(Color(0xFF26B481), CircleShape))
                        Spacer(Modifier.width(6.dp))
                    }
                    Text(when {
                        current -> "This device"
                        device.available -> "Ready to receive"
                        else -> "Notifications off"
                    }, style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
                }
            }
            Box {
                var menu by remember(device.id) { mutableStateOf(false) }
                IconButton(onClick = { menu = true }, enabled = !model.busy) {
                    Icon(Icons.Default.MoreVert, "Options for ${device.name}", tint = MaterialTheme.colorScheme.onSurfaceVariant)
                }
                DropdownMenu(menu, { menu = false }) {
                    if (!current && device.available) DropdownMenuItem(text = { Text("Send a tab") },
                        onClick = { menu = false; model.compose(device.id) })
                    DropdownMenuItem(text = { Text("Sign out", color = MaterialTheme.colorScheme.error) },
                        onClick = { menu = false; onRemove(device) })
                }
            }
        }
    }
    if (!model.custom && profile.devices.none { it.id == profile.current && it.available }) {
        FilledTonalButton(onClick = notifications, enabled = !model.busy) { Text("Enable notifications") }
    }
    if (profile.destinations.isEmpty()) {
        Column(Modifier.fillMaxWidth().padding(top = 18.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
            Text(if (profile.devices.size == 1) "Connect a second device" else "No devices ready",
                style = MaterialTheme.typography.titleMedium)
            Text(profile.setupHint, color = MaterialTheme.colorScheme.onSurfaceVariant)
        }
        return
    }
    Spacer(Modifier.height(16.dp))
    Surface(onClick = onHelp, shape = RoundedCornerShape(18.dp), color = MaterialTheme.colorScheme.primary.copy(alpha = .08f)) {
        Row(Modifier.fillMaxWidth().padding(16.dp), verticalAlignment = Alignment.CenterVertically) {
            Icon(Icons.Default.Share, null, tint = MaterialTheme.colorScheme.primary, modifier = Modifier.size(20.dp))
            Text("Share from your browser", Modifier.weight(1f).padding(horizontal = 12.dp),
                fontWeight = FontWeight.Medium, color = MaterialTheme.colorScheme.primary)
            Icon(Icons.AutoMirrored.Filled.KeyboardArrowRight, null, tint = MaterialTheme.colorScheme.primary)
        }
    }
}

@Composable
fun DeviceIcon(device: Device) {
    val (icon, color) = when {
        device.platform == Platform.BROWSER -> R.drawable.laptop to Color(0xFF9263E8)
        device.name.startsWith("iPad", ignoreCase = true) -> R.drawable.tablet to Color(0xFFDE8540)
        device.platform == Platform.ANDROID -> R.drawable.phone to Color(0xFF1BA48C)
        else -> R.drawable.phone to Color(0xFF4F80F6)
    }
    Box(Modifier.size(48.dp).background(color.copy(alpha = .14f), CircleShape), contentAlignment = Alignment.Center) {
        Icon(painterResource(icon), null, tint = color)
    }
}

@Composable
fun ErrorText(text: String) {
    Text(text, Modifier.padding(vertical = 10.dp), color = MaterialTheme.colorScheme.error, textAlign = TextAlign.Center)
}

@Composable
private fun Login(signIn: (String) -> Unit, model: Home) {
    val ready = !model.busy
    var editing by remember { mutableStateOf(false) }
    val uriHandler = LocalUriHandler.current
    Spacer(Modifier.height(14.dp))
    Brand(MaterialTheme.colorScheme.onSurface, true)
    Text("Send tabs between your phone and computer.", Modifier.widthIn(max = 290.dp).padding(top = 12.dp, bottom = 28.dp),
        color = MaterialTheme.colorScheme.onSurfaceVariant, textAlign = TextAlign.Center, fontSize = 18.sp, lineHeight = 25.sp)
    listOf("Google" to R.drawable.google, "Apple" to R.drawable.apple, "GitHub" to R.drawable.github).filter { !model.custom || it.first == "GitHub" }.forEach { (provider, icon) ->
        val primary = model.custom || provider == "Google"
        Button(onClick = { signIn(provider.lowercase()) }, enabled = ready, modifier = Modifier.fillMaxWidth().heightIn(min = 56.dp),
            colors = ButtonDefaults.buttonColors(
                containerColor = if (primary) MaterialTheme.colorScheme.primary else MaterialTheme.colorScheme.onSurface.copy(alpha = .065f),
                contentColor = if (primary) MaterialTheme.colorScheme.onPrimary else MaterialTheme.colorScheme.onSurface)) {
            if (model.custom) Icon(Icons.Default.Lock, null, Modifier.size(20.dp))
            else Icon(painterResource(icon), null, Modifier.size(20.dp))
            Spacer(Modifier.width(12.dp))
            Text(if (model.custom) "Connect device" else "Continue with $provider", fontSize = 16.sp, fontWeight = FontWeight.SemiBold)
        }
        Spacer(Modifier.height(12.dp))
    }
    Row(verticalAlignment = Alignment.CenterVertically) {
        if (!model.custom) TextButton(onClick = { uriHandler.openUri("${BuildConfig.SERVER}/privacy/") }) { Text("Privacy policy") }
        TextButton(onClick = { editing = true }, enabled = ready) {
            Text(if (model.custom) model.server else "Use your own server")
        }
    }
    if (editing) ServerSettings(model) { editing = false }
}

@Composable
private fun Brand(color: Color, large: Boolean) {
    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp)) {
        Image(painterResource(R.drawable.icon), null, Modifier.size(36.dp).clip(RoundedCornerShape(9.dp)))
        Text("OpenTab", color = color, fontWeight = FontWeight.Bold,
            fontSize = if (large) 38.sp else 28.sp, letterSpacing = (-1).sp)
    }
}

@Composable
private fun ServerSettings(model: Home, close: () -> Unit) {
    var value by remember { mutableStateOf(model.server) }
    val origin = serverOrigin(value)
    AlertDialog(onDismissRequest = close, title = { Text("Server") }, text = {
        Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
            Text("Only use a server you trust. It can see your tabs. Use the same address on every device. Open OpenTab to see received tabs or enable encrypted alerts.")
            OutlinedTextField(value, onValueChange = { value = it }, label = { Text("HTTPS address") },
                keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Uri),
                isError = origin == null, singleLine = true,
                supportingText = { if (origin == null) Text("Enter an HTTPS address without a path, credentials, query or fragment.") })
            TextButton(onClick = { value = BuildConfig.SERVER }) { Text("Use default server") }
        }
    }, confirmButton = {
        TextButton(enabled = origin != null && !model.busy, onClick = {
            if (origin != null) { model.selectServer(origin); close() }
        }) { Text("Save") }
    }, dismissButton = { TextButton(onClick = close) { Text("Cancel") } })
}

@Composable
private fun Inbox(model: Home) {
    val uri = LocalUriHandler.current
    Column(Modifier.fillMaxWidth().padding(bottom = 18.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
        Text("Received tabs", fontWeight = FontWeight.Bold, fontSize = 23.sp)
        if (model.pending.isEmpty()) Text("Open the app or refresh to check for tabs.", color = MaterialTheme.colorScheme.onSurfaceVariant)
        model.pending.forEach { tab ->
            Row(verticalAlignment = Alignment.CenterVertically) {
                Column(Modifier.weight(1f).clickable(enabled = !model.busy) {
                    try {
                        uri.openUri(tab.url)
                        model.acknowledge(tab)
                    } catch (_: IllegalArgumentException) {
                        model.message = "No browser could open this tab."
                    }
                }.padding(vertical = 10.dp)) {
                    Text(tab.title ?: tab.url, maxLines = 1, color = MaterialTheme.colorScheme.primary)
                    Text(tab.url.toUri().host.orEmpty(), style = MaterialTheme.typography.bodySmall)
                }
                IconButton(enabled = !model.busy, onClick = { model.acknowledge(tab) }) {
                    Icon(Icons.Default.Close, "Dismiss tab")
                }
            }
        }
    }
}
