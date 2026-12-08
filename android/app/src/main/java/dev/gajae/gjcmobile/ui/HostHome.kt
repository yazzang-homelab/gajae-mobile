package dev.gajae.gjcmobile.ui

import android.content.Context
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.net.Uri
import android.provider.OpenableColumns
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.PickVisualMediaRequest
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.Image
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.Send
import androidx.compose.material.icons.filled.AddCircle
import androidx.compose.material.icons.filled.Check
import androidx.compose.material.icons.filled.Close
import androidx.compose.material.icons.filled.Create
import androidx.compose.material.icons.filled.Menu
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.OutlinedTextFieldDefaults
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TopAppBar
import androidx.compose.material3.TopAppBarDefaults
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import dev.gajae.gjcmobile.R
import dev.gajae.gjcmobile.core.AttachmentLimits
import dev.gajae.gjcmobile.core.PhotoCannotShrink
import dev.gajae.gjcmobile.core.AttachmentTooLarge
import dev.gajae.gjcmobile.core.PendingAttachment
import dev.gajae.gjcmobile.core.remoteErrorMessage
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.io.ByteArrayOutputStream
import dev.gajae.gjcmobile.core.tr

/** What a host lands on: a new-chat composer, or the active chat. Hosts and sessions live in the drawer. */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun HostHome(model: AppModel, connection: HostConnection, onOpenSidebar: () -> Unit) {
    val active = connection.activeChat
    LaunchedEffect(connection) {
        connection.ensureConnected()
        connection.refreshSessions()
    }
    val pendingElsewhere = model.connections.values.any { other -> other.permissions.any { it.sessionId != active?.sessionId } }
    Scaffold(
        containerColor = Palette.ink,
        topBar = {
            TopAppBar(
                colors = TopAppBarDefaults.topAppBarColors(containerColor = Palette.ink),
                navigationIcon = {
                    Row {
                        IconButton(onClick = onOpenSidebar) {
                            Icon(Icons.Filled.Menu, contentDescription = if (pendingElsewhere) tr("사이드바 · 승인 대기 있음", "Sidebar · approvals waiting", "侧边栏 · 有待批准项") else tr("사이드바", "Sidebar", "侧边栏"),
                                tint = if (pendingElsewhere) Palette.strawGold else Palette.cream)
                        }
                        if (active != null) {
                            IconButton(onClick = { connection.startNewChat(active.cwd) }) { Icon(Icons.Filled.Create, contentDescription = tr("새 채팅", "New chat", "新聊天")) }
                        }
                    }
                },
                title = {
                    if (active != null) ChatTitle(active) else Text(connection.host.name, maxLines = 1, overflow = TextOverflow.Ellipsis)
                },
                actions = { if (active != null) ChatActions(model, active) },
            )
        },
    ) { padding ->
        Box(Modifier.fillMaxSize().padding(padding).imePadding()) {
            if (active != null) {
                androidx.compose.runtime.key(active.sessionId) { ChatScreen(model, active) }
            } else {
                NewChatScreen(connection, onShowSessions = onOpenSidebar)
            }
        }
    }
}

/** Composer for a session that does not exist yet; the session is created on the first send. */
@Composable
private fun NewChatScreen(connection: HostConnection, onShowSessions: () -> Unit) {
    var draft by remember { mutableStateOf("") }
    var starting by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }
    var editingCwd by remember { mutableStateOf(false) }
    var cwdDraft by remember { mutableStateOf("") }
    var attachments by remember { mutableStateOf<List<PendingAttachment>>(emptyList()) }
    var ephemeral by remember(connection.host.hostId) { mutableStateOf(false) }
    val scope = rememberCoroutineScope()
    val ephemeralSupported = connection.info?.ephemeralSessions == true
    val ephemeralKnownUnsupported = connection.status == HostConnection.Status.Connected && connection.info != null && !ephemeralSupported
    LaunchedEffect(ephemeralSupported) { if (!ephemeralSupported) ephemeral = false }
    val effectiveCwd = connection.host.newChatCwd(explicit = connection.draftCwd, bridgeDefault = connection.info?.defaultCwd)
    val canSend = (draft.isNotBlank() || attachments.isNotEmpty()) && !starting && connection.status == HostConnection.Status.Connected

    fun send() {
        if (!canSend) return
        starting = true
        error = null
        scope.launch {
            try {
                val chat = connection.createSession(effectiveCwd.ifEmpty { null }, ephemeral = ephemeral)
                connection.draftCwd = null // a path picked for this chat does not carry over to the next one
                ephemeral = false
                chat.draft = draft.trim()
                chat.attachments = attachments
                draft = ""
                attachments = emptyList()
                connection.activeChat = chat
                chat.launchSubmit()
            } catch (e: Exception) {
                error = e.userMessage()
            } finally {
                starting = false
            }
        }
    }

    Column(Modifier.fillMaxSize()) {
        Column(
            Modifier.weight(1f).fillMaxWidth().verticalScroll(rememberScrollState()).padding(horizontal = 16.dp),
            horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.spacedBy(18.dp),
        ) {
            Spacer(Modifier.size(16.dp))
            Image(painterResource(R.drawable.mascot), contentDescription = null, modifier = Modifier.size(120.dp))
            Text(tr("무엇을 맡길까요?", "What should gjc work on?", "要让 gjc 做什么？"), style = MaterialTheme.typography.titleMedium, fontWeight = FontWeight.SemiBold, color = Palette.cream)
            Text(
                if (effectiveCwd.isEmpty()) tr("작업 디렉터리", "Working directory", "工作目录") else displayPath(effectiveCwd),
                style = MaterialTheme.typography.labelMedium, fontFamily = FontFamily.Monospace, color = Palette.muted, maxLines = 1,
                modifier = Modifier.card().clickable { cwdDraft = effectiveCwd; editingCwd = true }.padding(horizontal = 10.dp, vertical = 6.dp),
            )
            Column(horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(6.dp)) {
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                    modifier = Modifier
                        .card(stroke = if (ephemeral) Palette.strawGold else Palette.shellLine)
                        .clickable(enabled = !starting) {
                            if (ephemeralSupported) {
                                ephemeral = !ephemeral
                                error = null
                            } else if (ephemeralKnownUnsupported) {
                                error = remoteErrorMessage("ephemeral_unsupported", "")
                            }
                        }
                        .padding(horizontal = 12.dp, vertical = 6.dp),
                ) {
                    if (ephemeral) {
                        Icon(Icons.Filled.Check, contentDescription = null, tint = Palette.strawGold, modifier = Modifier.size(14.dp))
                    }
                    Text(
                        if (ephemeral) {
                            tr("임시 채팅 · 기록 저장 안 함", "Temporary chat · not saved", "临时聊天 · 不保存记录")
                        } else if (ephemeralKnownUnsupported) {
                            tr("임시 채팅 (호스트 미지원)", "Temporary chat (unsupported)", "临时聊天（主机不支持）")
                        } else {
                            tr("임시 채팅", "Temporary chat", "临时聊天")
                        },
                        style = MaterialTheme.typography.labelMedium,
                        color = if (ephemeral) Palette.strawGold else Palette.muted,
                    )
                }
                if (ephemeral) {
                    Text(
                        tr(
                            "이 대화의 gjc 세션 트랜스크립트를 저장하지 않습니다. 앱 재시작·연결 종료 시 복구할 수 없습니다.",
                            "Does not save a gjc session transcript for this chat. It cannot be recovered after app restart or disconnect.",
                            "不会保存此聊天的 gjc 会话记录。重启应用或断开后无法恢复。",
                        ),
                        style = MaterialTheme.typography.labelSmall,
                        color = Palette.muted,
                    )
                }
            }
            val recent = connection.sessions.take(5)
            if (recent.isNotEmpty()) {
                Column(Modifier.fillMaxWidth().card().padding(12.dp)) {
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        Text(tr("최근 세션", "Recent sessions", "最近会话"), style = MaterialTheme.typography.labelMedium, color = Palette.muted, modifier = Modifier.weight(1f))
                        TextButton(onClick = onShowSessions) { Text(tr("전체 보기", "Show all", "查看全部"), color = Palette.strawGold) }
                    }
                    recent.forEachIndexed { index, session ->
                        SessionRow(session, Modifier.fillMaxWidth().clickable { connection.activeChat = connection.chat(session) }.padding(vertical = 8.dp))
                        if (index < recent.lastIndex) HorizontalDivider(color = Palette.shellLine)
                    }
                }
            }
        }
        Composer(
            draft = draft,
            onDraft = { draft = it },
            placeholder = tr("gjc에게 지시", "Instruct gjc", "向 gjc 下达指令"),
            attachments = attachments,
            onAttach = { attachments = attachments + it },
            onRemove = { a -> attachments = attachments.filter { it.id != a.id } },
            onError = { error = it },
            attachEnabled = !starting,
            canSend = canSend,
            busy = starting,
            onSend = ::send,
            error = error,
            onDismissError = { error = null },
            header = {
                if (starting) {
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        CircularProgressIndicator(Modifier.size(14.dp), color = Palette.strawGold, strokeWidth = 2.dp)
                        Text(tr(" 호스트에서 세션을 준비하는 중…", " Preparing a session on the host…", " 正在主机上准备会话…"), style = MaterialTheme.typography.labelMedium, color = Palette.muted)
                    }
                }
            },
            footer = {
                if (connection.status != HostConnection.Status.Connected) {
                    Text(statusText(connection.status), style = MaterialTheme.typography.labelSmall, color = Palette.muted)
                }
            },
        )
    }

    if (editingCwd) {
        AlertDialog(
            onDismissRequest = { editingCwd = false },
            title = { Text(tr("작업 디렉터리", "Working directory", "工作目录")) },
            text = {
                Column {
                    Text(
                        tr("호스트 PC에서 gjc가 실행될 절대 경로입니다(예: C:\\AI\\shared, /home/me/project). ", "Absolute path on the host PC where gjc runs (for example C:\\AI\\shared, /home/me/project). ", "主机电脑上运行 gjc 的绝对路径（例如 C:\\AI\\shared、/home/me/project）。") +
                            tr("「기본값으로 저장」하면 이 호스트의 새 채팅이 늘 이 경로에서 시작합니다.", "With \"Save as default\", new chats on this host always start in this path.", "选择“保存为默认”后，此主机上的新聊天将始终从该路径开始。"),
                        color = Palette.muted,
                    )
                    val bridgeDefault = connection.info?.defaultCwd.orEmpty()
                    Text(
                        connection.host.preferredCwd?.let { tr("저장된 기본값: $it", "Saved default: $it", "已保存的默认值：$it") }
                            ?: if (bridgeDefault.isEmpty()) tr("저장된 기본값 없음", "No saved default", "没有已保存的默认值") else tr("저장된 기본값 없음 — 브리지 기본값 $bridgeDefault", "No saved default; bridge default $bridgeDefault", "没有已保存的默认值；桥接器默认值 $bridgeDefault"),
                        style = MaterialTheme.typography.labelMedium,
                        color = Palette.muted,
                    )
                    OutlinedTextField(cwdDraft, { cwdDraft = it }, placeholder = { Text(tr("경로", "Path", "路径")) }, singleLine = true)
                    Column {
                        TextButton(
                            onClick = {
                                connection.setPreferredCwd(cwdDraft.trim())
                                connection.draftCwd = null
                                editingCwd = false
                            },
                            enabled = cwdDraft.isNotBlank(),
                        ) { Text(tr("기본값으로 저장", "Save as default", "保存为默认")) }
                        if (connection.host.preferredCwd != null) {
                            TextButton(onClick = {
                                connection.setPreferredCwd(null)
                                connection.draftCwd = null
                                editingCwd = false
                            }) { Text(tr("기본값 해제", "Clear default", "清除默认"), color = Palette.gajaeRed) }
                        }
                    }
                }
            },
            confirmButton = { TextButton(onClick = { connection.draftCwd = cwdDraft.ifEmpty { null }; editingCwd = false }) { Text(tr("이번 채팅에만 적용", "Use for this chat only", "仅用于本次聊天")) } },
            dismissButton = { TextButton(onClick = { editingCwd = false }) { Text(tr("취소", "Cancel", "取消")) } },
        )
    }
}

fun statusText(status: HostConnection.Status): String = when (status) {
    HostConnection.Status.Connecting -> tr("호스트에 연결하는 중…", "Connecting to the host…", "正在连接主机…")
    is HostConnection.Status.Failed -> status.reason
    else -> tr("호스트에 연결되지 않았습니다.", "Not connected to the host.", "未连接到主机。")
}

/** Shared composer row: error line, header slot, attachment chips, + menu (사진/파일), text field, send. */
@Composable
fun Composer(
    draft: String,
    onDraft: (String) -> Unit,
    placeholder: String,
    attachments: List<PendingAttachment>,
    onAttach: (PendingAttachment) -> Unit,
    onRemove: (PendingAttachment) -> Unit,
    onError: (String) -> Unit,
    attachEnabled: Boolean,
    canSend: Boolean,
    busy: Boolean,
    onSend: () -> Unit,
    error: String?,
    onDismissError: () -> Unit,
    header: @Composable () -> Unit = {},
    footer: @Composable () -> Unit = {},
) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    var menu by remember { mutableStateOf(false) }
    val photos = rememberLauncherForActivityResult(ActivityResultContracts.PickVisualMedia()) { uri ->
        uri ?: return@rememberLauncherForActivityResult
        scope.launch { runCatching { loadImage(context, uri) }.onSuccess(onAttach).onFailure { onError(it.userMessage()) } }
    }
    val files = rememberLauncherForActivityResult(ActivityResultContracts.OpenDocument()) { uri ->
        uri ?: return@rememberLauncherForActivityResult
        scope.launch { runCatching { loadFile(context, uri) }.onSuccess(onAttach).onFailure { onError(it.userMessage()) } }
    }
    Column(Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 8.dp).navigationBarsPadding(), verticalArrangement = Arrangement.spacedBy(6.dp)) {
        error?.let {
            Row(verticalAlignment = Alignment.Top) {
                Text(it, style = MaterialTheme.typography.labelMedium, color = Palette.gajaeRed, modifier = Modifier.weight(1f))
                IconButton(onClick = onDismissError, modifier = Modifier.size(24.dp)) { Icon(Icons.Filled.Close, contentDescription = tr("오류 닫기", "Dismiss error", "关闭错误"), tint = Palette.muted) }
            }
        }
        header()
        if (attachments.isNotEmpty()) {
            Row(Modifier.horizontalScroll(rememberScrollState()), horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                attachments.forEach { a ->
                    Row(Modifier.card().padding(6.dp), verticalAlignment = Alignment.CenterVertically) {
                        Text(a.name, style = MaterialTheme.typography.labelMedium, maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.widthIn(max = 120.dp))
                        Text(" ${formatBytes(a.data.size)}", style = MaterialTheme.typography.labelSmall, color = Palette.muted)
                        IconButton(onClick = { onRemove(a) }, modifier = Modifier.size(24.dp)) { Icon(Icons.Filled.Close, contentDescription = tr("${a.name} 제거", "Remove ${a.name}", "移除 ${a.name}"), tint = Palette.muted) }
                    }
                }
            }
        }
        Row(verticalAlignment = Alignment.Bottom) {
            Box {
                IconButton(onClick = { menu = true }, enabled = attachEnabled) { Icon(Icons.Filled.AddCircle, contentDescription = tr("첨부", "Attach", "附件")) }
                DropdownMenu(expanded = menu, onDismissRequest = { menu = false }) {
                    DropdownMenuItem(text = { Text(tr("사진", "Photo", "照片")) }, onClick = {
                        menu = false
                        photos.launch(PickVisualMediaRequest(ActivityResultContracts.PickVisualMedia.ImageOnly))
                    })
                    DropdownMenuItem(text = { Text(tr("파일", "File", "文件")) }, onClick = { menu = false; files.launch(arrayOf("*/*")) })
                }
            }
            OutlinedTextField(
                value = draft,
                onValueChange = onDraft,
                placeholder = { Text(placeholder) },
                maxLines = 6,
                keyboardOptions = KeyboardOptions(capitalization = KeyboardCapitalization.None),
                colors = OutlinedTextFieldDefaults.colors(focusedBorderColor = Palette.gajaeRed, unfocusedBorderColor = Palette.shellLine,
                    focusedContainerColor = Palette.shell, unfocusedContainerColor = Palette.shell),
                shape = CardShape,
                modifier = Modifier.weight(1f),
            )
            IconButton(onClick = onSend, enabled = canSend) {
                if (busy) CircularProgressIndicator(Modifier.size(20.dp), strokeWidth = 2.dp)
                else Icon(Icons.AutoMirrored.Filled.Send, contentDescription = tr("보내기", "Send", "发送"), tint = if (canSend) Palette.gajaeRed else Palette.muted)
            }
        }
        footer()
    }
}

fun formatBytes(n: Int): String = when {
    n < 1024 -> "${n}B"
    n < 1024 * 1024 -> "${n / 1024}KB"
    else -> String.format("%.1fMB", n / 1024.0 / 1024.0)
}

private fun displayName(context: Context, uri: Uri): String =
    context.contentResolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use { c ->
        if (c.moveToFirst()) c.getString(0) else null
    } ?: uri.lastPathSegment ?: "file"

/** Downscales to the model's longest edge and re-encodes JPEG under the inline image cap. */
private suspend fun loadImage(context: Context, uri: Uri): PendingAttachment = withContext(Dispatchers.IO) {
    val name = displayName(context, uri)
    val bytes = context.contentResolver.openInputStream(uri)!!.use { it.readBytes() }
    val bitmap = BitmapFactory.decodeByteArray(bytes, 0, bytes.size) ?: error(tr("$name: 이미지를 읽을 수 없습니다.", "$name: cannot read the image.", "$name: 无法读取图片。"))
    val longest = maxOf(bitmap.width, bitmap.height)
    val scale = minOf(1f, AttachmentLimits.MAX_IMAGE_EDGE.toFloat() / longest)
    val resized = if (scale < 1f) Bitmap.createScaledBitmap(bitmap, (bitmap.width * scale).toInt(), (bitmap.height * scale).toInt(), true) else bitmap
    for (quality in listOf(85, 70, 50)) {
        val out = ByteArrayOutputStream()
        resized.compress(Bitmap.CompressFormat.JPEG, quality, out)
        if (out.size() <= AttachmentLimits.MAX_IMAGE_BYTES) return@withContext PendingAttachment(name, out.toByteArray(), "image/jpeg", isImage = true)
    }
    throw AttachmentTooLarge(name, AttachmentLimits.MAX_IMAGE_BYTES)
}

/** The message's photos re-encoded to [AttachmentLimits.inlineImageTargets] within what [text] leaves of the prompt
 *  limit; files and photos already small enough are kept as they are. */
internal suspend fun fitInlinePhotos(attachments: List<PendingAttachment>, text: String): List<PendingAttachment> = withContext(Dispatchers.Default) {
    val photos = attachments.indices.filter { attachments[it].isImage }
    if (photos.isEmpty()) return@withContext attachments
    val budget = AttachmentLimits.inlineImageBudget(text.trim(), photos.size, attachments.size - photos.size) ?: throw AttachmentLimits.noRoomError(photos.size, attachments.size - photos.size)
    val targets = AttachmentLimits.inlineImageTargets(photos.map { attachments[it].data.size }, budget)
    val fitted = attachments.toMutableList()
    for ((index, target) in photos.zip(targets)) {
        if (target == null) continue
        val attachment = attachments[index]
        fitted[index] = PendingAttachment(attachment.name, reencode(attachment, target), "image/jpeg", isImage = true, id = attachment.id)
    }
    fitted
}

/** Lowers the JPEG quality at the longest edge first and shrinks the edge only when the lowest quality still does not
 *  fit: the 2026-11-06 measurement read small text better that way than at a smaller edge and higher quality. */
private fun reencode(attachment: PendingAttachment, target: Int): ByteArray {
    val bitmap = BitmapFactory.decodeByteArray(attachment.data, 0, attachment.data.size)
        ?: throw PhotoCannotShrink(attachment.name)
    var edge = minOf(AttachmentLimits.MAX_IMAGE_EDGE, maxOf(bitmap.width, bitmap.height))
    while (edge >= 320) {
        val scale = edge.toFloat() / maxOf(bitmap.width, bitmap.height)
        val resized = if (scale < 1f) Bitmap.createScaledBitmap(bitmap, (bitmap.width * scale).toInt(), (bitmap.height * scale).toInt(), true) else bitmap
        fun jpeg(quality: Int) = ByteArrayOutputStream().also { resized.compress(Bitmap.CompressFormat.JPEG, quality, it) }.toByteArray()
        // The lowest quality first: when even it does not fit, this edge is skipped without trying the rest.
        val lowest = jpeg(25)
        if (lowest.size <= target) {
            for (quality in listOf(80, 70, 60, 50, 40, 32)) {
                val out = jpeg(quality)
                if (out.size <= target) return out
            }
            return lowest
        }
        if (resized !== bitmap) resized.recycle()
        edge = (edge * 0.85f).toInt()
    }
    throw PhotoCannotShrink(attachment.name)
}

private suspend fun loadFile(context: Context, uri: Uri): PendingAttachment = withContext(Dispatchers.IO) {
    val name = displayName(context, uri)
    val bytes = context.contentResolver.openInputStream(uri)!!.use { it.readBytes() }
    if (bytes.size > AttachmentLimits.MAX_FILE_BYTES) throw AttachmentTooLarge(name, AttachmentLimits.MAX_FILE_BYTES)
    PendingAttachment(name, bytes, context.contentResolver.getType(uri) ?: "application/octet-stream", isImage = false)
}
