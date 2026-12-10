package dev.gajae.gjcmobile.ui

import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.background
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Add
import androidx.compose.material.icons.filled.Check
import androidx.compose.material.icons.filled.Close
import androidx.compose.material.icons.filled.Create
import androidx.compose.material.icons.filled.Delete
import androidx.compose.material.icons.filled.Warning
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DrawerValue
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalDrawerSheet
import androidx.compose.material3.ModalNavigationDrawer
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.rememberDrawerState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.LocalClipboardManager
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import dev.gajae.gjcmobile.core.PairedHost
import dev.gajae.gjcmobile.core.SessionSummary
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import java.time.Duration
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.util.Locale
import dev.gajae.gjcmobile.core.enCount
import dev.gajae.gjcmobile.core.tr

@Composable
fun RootScreen(model: AppModel) {
    if (model.showPairing || model.hosts.isEmpty()) {
        PairingScreen(model, onClose = if (model.hosts.isEmpty()) null else ({ model.closePairing() }))
        return
    }
    val drawer = rememberDrawerState(DrawerValue.Closed)
    val scope = rememberCoroutineScope()
    val connection = model.selectedConnection ?: model.hosts.first().let { model.selectedHostId = it.hostId; model.connection(it) }
    ModalNavigationDrawer(
        drawerState = drawer,
        drawerContent = {
            ModalDrawerSheet(drawerContainerColor = Palette.ink, modifier = Modifier.width(320.dp)) {
                Sidebar(model, connection, onClose = { scope.launch { drawer.close() } })
            }
        },
    ) {
        HostHome(model, connection, onOpenSidebar = { scope.launch { drawer.open() } })
    }
}

@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun Sidebar(model: AppModel, connection: HostConnection, onClose: () -> Unit) {
    val scope = rememberCoroutineScope()
    val clipboard = LocalClipboardManager.current
    var query by remember(connection.host.hostId) { mutableStateOf("") }
    var error by remember { mutableStateOf<String?>(null) }
    var pendingDelete by remember { mutableStateOf<SessionSummary?>(null) }
    var pendingForget by remember { mutableStateOf<PairedHost?>(null) }
    var menuFor by remember { mutableStateOf<String?>(null) }

    LaunchedEffect(query, connection) {
        delay(300)
        connection.search(query)
    }

    LazyColumn(Modifier.fillMaxHeight().background(Palette.ink).padding(horizontal = 12.dp)) {
        item {
            Row(verticalAlignment = Alignment.CenterVertically, modifier = Modifier.padding(vertical = 8.dp)) {
                Text(tr("가재코드", "Gajae Code", "Gajae Code"), style = MaterialTheme.typography.titleMedium, fontWeight = FontWeight.SemiBold, modifier = Modifier.weight(1f))
                LanguageMenu(model)
                IconButton(onClick = onClose) { Icon(Icons.Filled.Close, contentDescription = tr("사이드바 닫기", "Close sidebar", "关闭侧边栏")) }
            }
            SectionHeader(tr("호스트", "Hosts", "主机"))
        }
        items(model.hosts, key = { it.hostId }) { host ->
            val hostConnection = model.connection(host)
            val selected = host.hostId == connection.host.hostId
            Row(
                verticalAlignment = Alignment.CenterVertically,
                modifier = Modifier.fillMaxWidth().clip(CardShape)
                    .background(if (selected) Palette.shellLine else Palette.shell)
                    .combinedClickable(onClick = { model.selectedHostId = host.hostId; hostConnection.ensureConnected() }, onLongClick = { pendingForget = host })
                    .padding(12.dp),
            ) {
                HostRow(hostConnection, Modifier.weight(1f))
                if (hostConnection.permissions.isNotEmpty()) {
                    Icon(Icons.Filled.Warning, contentDescription = tr("승인 대기 ${hostConnection.permissions.size}건", "${enCount(hostConnection.permissions.size, "approval", "approvals")} waiting", "${hostConnection.permissions.size} 项待批准"), tint = Palette.strawGold)
                }
                if (selected) Icon(Icons.Filled.Check, contentDescription = tr("선택됨", "Selected", "已选择"), tint = Palette.gajaeRed)
                IconButton(onClick = { pendingForget = host }) { Icon(Icons.Filled.Delete, contentDescription = tr("호스트 삭제", "Remove host", "移除主机"), tint = Palette.muted) }
            }
            Spacer(Modifier.size(6.dp))
        }
        item {
            TextButton(onClick = { model.openPairing(); onClose() }) {
                Icon(Icons.Filled.Add, contentDescription = null, tint = Palette.strawGold)
                Text(tr(" 호스트 추가", " Add host", " 添加主机"), color = Palette.strawGold)
            }
            HorizontalDivider(color = Palette.shellLine, modifier = Modifier.padding(vertical = 8.dp))
            TextButton(onClick = { connection.startNewChat(connection.activeChat?.cwd); onClose() }) {
                Icon(Icons.Filled.Create, contentDescription = null, tint = Palette.cream)
                Text(tr(" 새 채팅", " New chat", " 新聊天"), color = Palette.cream)
            }
            OutlinedTextField(
                value = query,
                onValueChange = { query = it },
                placeholder = { Text(tr("세션 검색 · 제목·ID·디렉터리", "Search sessions · title, ID, directory", "搜索会话 · 标题、ID、目录")) },
                singleLine = true,
                modifier = Modifier.fillMaxWidth().padding(vertical = 6.dp),
            )
        }
        if (connection.permissions.isNotEmpty()) {
            item { SectionHeader(tr("승인 대기", "Waiting for approval", "待批准")) }
            items(connection.permissions, key = { "p" + it.requestId }) { request ->
                TextButton(onClick = {
                    connection.chatForPermission(request.sessionId)?.let { connection.activeChat = it; onClose() }
                }) { Text(request.title, color = Palette.strawGold, maxLines = 1, overflow = TextOverflow.Ellipsis) }
            }
        }
        if (connection.ephemeralChats.isNotEmpty()) {
            item { SectionHeader(tr("임시 채팅 (저장 안 됨)", "Temporary chats (not saved)", "临时聊天（不保存）")) }
            items(connection.ephemeralChats, key = { "eph-" + it.sessionId }) { chat ->
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    modifier = Modifier.fillMaxWidth().clip(CardShape)
                        .background(if (chat.sessionId == connection.activeChat?.sessionId) Palette.shellLine else Palette.shell)
                        .combinedClickable(onClick = { connection.activeChat = chat; onClose() })
                        .padding(12.dp),
                ) {
                    Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                        Text(chat.title, color = Palette.strawGold, maxLines = 1, overflow = TextOverflow.Ellipsis)
                        Text(displayPath(chat.cwd), style = MaterialTheme.typography.labelSmall, fontFamily = FontFamily.Monospace, color = Palette.muted, maxLines = 1, overflow = TextOverflow.Ellipsis)
                    }
                    if (chat.running) {
                        CircularProgressIndicator(Modifier.size(16.dp), color = Palette.visorGreen, strokeWidth = 2.dp)
                    } else {
                        IconButton(onClick = { scope.launch { runCatching { connection.delete(chat.sessionId) }.onFailure { error = it.userMessage() } } }) {
                            Icon(Icons.Filled.Close, contentDescription = tr("임시 채팅 종료", "End temporary chat", "结束临时聊天"), tint = Palette.muted)
                        }
                    }
                }
                Spacer(Modifier.size(6.dp))
            }
        }
        item {
            SectionHeader(if (connection.searchQuery.isEmpty()) tr("${connection.host.name} · 최근 세션", "${connection.host.name} · recent sessions", "${connection.host.name} · 最近会话") else tr("'${connection.searchQuery}' 검색 결과", "Results for '${connection.searchQuery}'", "“${connection.searchQuery}”的搜索结果"))
        }
        items(connection.sessions, key = { it.sessionId }) { session ->
            Box {
                SessionRow(
                    session,
                    Modifier.fillMaxWidth().clip(CardShape)
                        .background(if (session.sessionId == connection.activeChat?.sessionId) Palette.shellLine else Palette.shell)
                        .combinedClickable(
                            onClick = { connection.activeChat = connection.chat(session); onClose() },
                            onLongClick = { menuFor = session.sessionId },
                        )
                        .padding(12.dp),
                )
                DropdownMenu(expanded = menuFor == session.sessionId, onDismissRequest = { menuFor = null }) {
                    DropdownMenuItem(text = { Text(tr("세션 ID 복사", "Copy session ID", "复制会话 ID")) }, onClick = { clipboard.setText(AnnotatedString(session.sessionId)); menuFor = null })
                    DropdownMenuItem(text = { Text(tr("디렉터리 복사", "Copy directory", "复制目录")) }, onClick = { clipboard.setText(AnnotatedString(session.cwd)); menuFor = null })
                    DropdownMenuItem(
                        text = { Text(tr("삭제", "Delete", "删除"), color = Palette.gajaeRed) },
                        enabled = session.running != true,
                        onClick = { pendingDelete = session; menuFor = null },
                    )
                }
            }
            Spacer(Modifier.size(6.dp))
            if (session.sessionId == connection.sessions.lastOrNull()?.sessionId) {
                LaunchedEffect(session.sessionId) { connection.loadMoreSessions() }
            }
        }
        item {
            if (connection.loadingMore) CircularProgressIndicator(Modifier.padding(12.dp))
            connection.listError?.let {
                Text(it, style = MaterialTheme.typography.labelSmall, color = Palette.gajaeRed, modifier = Modifier.padding(vertical = 8.dp))
            }
            if (connection.nextCursor == null && connection.sessions.isNotEmpty()) {
                Text(tr("세션 ${connection.sessions.size}개 · 호스트 ~/.gjc/agent/sessions", "${enCount(connection.sessions.size, "session", "sessions")} · host ~/.gjc/agent/sessions", "${connection.sessions.size} 个会话 · 主机 ~/.gjc/agent/sessions"), style = MaterialTheme.typography.labelSmall, color = Palette.muted, modifier = Modifier.padding(vertical = 8.dp))
            }
        }
    }

    pendingDelete?.let { session ->
        AlertDialog(
            onDismissRequest = { pendingDelete = null },
            title = { Text(tr("이 세션을 삭제할까요?", "Delete this session?", "删除此会话？")) },
            text = { Text(tr("${session.title ?: session.sessionId}\n호스트의 gjc 세션 기록이 지워집니다.", "${session.title ?: session.sessionId}\nThe gjc session history on the host is deleted.", "${session.title ?: session.sessionId}\n主机上的 gjc 会话记录将被删除。")) },
            confirmButton = {
                TextButton(onClick = {
                    pendingDelete = null
                    scope.launch { runCatching { connection.delete(session.sessionId) }.onFailure { error = it.userMessage() } }
                }) { Text(tr("삭제", "Delete", "删除"), color = Palette.gajaeRed) }
            },
            dismissButton = { TextButton(onClick = { pendingDelete = null }) { Text(tr("취소", "Cancel", "取消")) } },
        )
    }
    pendingForget?.let { host ->
        AlertDialog(
            onDismissRequest = { pendingForget = null },
            title = { Text(tr("이 호스트를 삭제할까요?", "Remove this host?", "移除此主机？")) },
            text = { Text(tr("${host.name}\n이 기기의 페어링만 지워집니다. 다시 쓰려면 QR로 다시 페어링하세요.", "${host.name}\nOnly this device's pairing is removed. To use it again, pair again with the QR code.", "${host.name}\n只会删除此设备上的配对。如需再次使用，请用二维码重新配对。")) },
            confirmButton = { TextButton(onClick = { pendingForget = null; model.forget(host) }) { Text(tr("삭제", "Delete", "删除"), color = Palette.gajaeRed) } },
            dismissButton = { TextButton(onClick = { pendingForget = null }) { Text(tr("취소", "Cancel", "取消")) } },
        )
    }
    error?.let {
        AlertDialog(
            onDismissRequest = { error = null },
            title = { Text(tr("오류", "Error", "错误")) },
            text = { Text(it) },
            confirmButton = { TextButton(onClick = { error = null }) { Text(tr("확인", "OK", "确定")) } },
        )
    }
}

@Composable
private fun SectionHeader(text: String) {
    Text(text, style = MaterialTheme.typography.labelMedium, color = Palette.muted, modifier = Modifier.padding(vertical = 8.dp))
}

@Composable
fun HostRow(connection: HostConnection, modifier: Modifier = Modifier) {
    val (color, label) = when (val s = connection.status) {
        HostConnection.Status.Connected -> Palette.visorGreen to tr("연결됨", "Connected", "已连接")
        HostConnection.Status.Connecting -> Palette.strawGold to tr("연결 중…", "Connecting…", "正在连接…")
        HostConnection.Status.Idle -> Palette.muted to tr("대기", "Idle", "空闲")
        is HostConnection.Status.Failed -> Palette.gajaeRed to s.reason
    }
    Column(modifier) {
        Text(connection.host.name, color = Palette.cream, maxLines = 1, overflow = TextOverflow.Ellipsis)
        Row(verticalAlignment = Alignment.CenterVertically) {
            Box(Modifier.size(7.dp).clip(CircleShape).background(color))
            Text(" $label", style = MaterialTheme.typography.labelSmall, color = Palette.muted, maxLines = 2, overflow = TextOverflow.Ellipsis)
        }
    }
}

fun displayPath(path: String): String {
    val parts = path.split('/').filter { it.isNotEmpty() }
    return if (parts.size > 3) "…/" + parts.takeLast(3).joinToString("/") else path
}

/** Coarse on purpose: enough to tell a fresh session from an old one, never ticking seconds. */
fun sessionAge(date: Instant, now: Instant = Instant.now()): String {
    val minutes = Duration.between(date, now).toMinutes()
    return when {
        minutes < 1 -> tr("방금", "just now", "刚刚")
        minutes < 60 -> tr("${minutes}분 전", "${minutes}m ago", "${minutes} 分钟前")
        minutes < 60 * 24 -> tr("${minutes / 60}시간 전", "${minutes / 60}h ago", "${minutes / 60} 小时前")
        minutes < 60 * 24 * 30 -> tr("${minutes / (60 * 24)}일 전", "${minutes / (60 * 24)}d ago", "${minutes / (60 * 24)} 天前")
        else -> DateTimeFormatter.ofPattern(tr("yyyy. M. d.", "MMM d, yyyy", "yyyy年M月d日"), Locale.ENGLISH).withZone(ZoneId.systemDefault()).format(date)
    }
}

@Composable
fun SessionRow(session: SessionSummary, modifier: Modifier = Modifier) {
    val now by produceState(Instant.now()) {
        while (true) {
            delay(60_000)
            value = Instant.now()
        }
    }
    Row(modifier, verticalAlignment = Alignment.CenterVertically) {
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(3.dp)) {
            Text(session.title ?: tr("제목 없음", "Untitled", "无标题"), color = Palette.cream, maxLines = 2, overflow = TextOverflow.Ellipsis)
            Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                if (session.running == true) {
                    val rate = session.tokensPerSecond?.takeIf { it > 0 }
                    Text(if (rate == null) "≈– tok/s" else "≈${Math.round(rate)} tok/s", style = MaterialTheme.typography.labelSmall, color = Palette.visorGreen)
                } else {
                    session.updatedInstant?.let { Text(sessionAge(it, now), style = MaterialTheme.typography.labelSmall, color = Palette.muted) }
                }
                Text(displayPath(session.cwd), style = MaterialTheme.typography.labelSmall, fontFamily = FontFamily.Monospace, color = Palette.muted, maxLines = 1, overflow = TextOverflow.Ellipsis)
            }
        }
        if (session.running == true) {
            CircularProgressIndicator(Modifier.size(16.dp), color = Palette.visorGreen, strokeWidth = 2.dp)
        }
    }
}
