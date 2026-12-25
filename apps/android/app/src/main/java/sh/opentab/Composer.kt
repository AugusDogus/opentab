package sh.opentab

import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.dp

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun Composer(draft: Draft, profile: Profile, model: Home, close: () -> Unit) {
    var text by rememberSaveable(draft) { mutableStateOf((draft as? Draft.Shared)?.url.orEmpty()) }
    var target by rememberSaveable(draft) { mutableStateOf((draft as? Draft.New)?.target) }
    val link = webLink(text.trim())?.takeIf { it == text.trim() }
    ModalBottomSheet(onDismissRequest = { if (!model.busy) model.dismissDraft() },
        sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true,
            confirmValueChange = { it != SheetValue.Hidden || !model.busy })) {
        Column(Modifier.fillMaxWidth().imePadding().verticalScroll(rememberScrollState()).padding(horizontal = 24.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp)) {
            Text("Send a tab", style = MaterialTheme.typography.headlineSmall, fontWeight = FontWeight.Bold)
            OutlinedTextField(text, { text = it }, Modifier.fillMaxWidth(), enabled = !model.busy,
                placeholder = { Text("Paste or type a link") }, singleLine = true,
                keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Uri), shape = MaterialTheme.shapes.large)
            if (link == null && text.isNotBlank()) ErrorText("Enter a full link starting with https:// or http://.")
            if (profile.destinations.isEmpty()) {
                Text(profile.setupHint)
            } else {
                Text("Send to", style = MaterialTheme.typography.titleMedium)
                if (profile.destinations.size > 1) {
                    Destination(null, target == null) { target = null }
                }
                profile.destinations.forEach { device ->
                    Destination(device, target == device.id || profile.destinations.size == 1) { target = device.id }
                }
            }
            model.message?.let { ErrorText(it) }
            Button(enabled = link != null && !model.busy && profile.destinations.isNotEmpty(),
                onClick = { if (link != null) model.send(link, target ?: profile.destinations.singleOrNull()?.id, close) },
                modifier = Modifier.fillMaxWidth().heightIn(min = 54.dp)) {
                if (model.sendInFlight) CircularProgressIndicator(
                    Modifier.size(20.dp).semantics { contentDescription = "Sending" },
                    color = LocalContentColor.current, strokeWidth = 2.dp)
                else Icon(painterResource(R.drawable.plane), null, Modifier.size(20.dp))
                Spacer(Modifier.width(10.dp))
                Text("Send")
            }
            Spacer(Modifier.height(18.dp))
        }
    }
}

@Composable
private fun Destination(device: Device?, selected: Boolean, onClick: () -> Unit) {
    Row(Modifier.fillMaxWidth().selectable(selected = selected, role = Role.RadioButton, onClick = onClick)
        .heightIn(min = 54.dp), verticalAlignment = Alignment.CenterVertically) {
        if (device != null) DeviceIcon(device)
        else Icon(painterResource(R.drawable.plane), null, Modifier.size(48.dp).padding(12.dp), tint = MaterialTheme.colorScheme.primary)
        Text(device?.name ?: "All devices", Modifier.weight(1f).padding(horizontal = 14.dp), fontWeight = FontWeight.Medium)
        RadioButton(selected, onClick = null)
    }
}
