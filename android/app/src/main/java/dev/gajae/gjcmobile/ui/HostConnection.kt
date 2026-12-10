package dev.gajae.gjcmobile.ui

import android.os.SystemClock
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import dev.gajae.gjcmobile.core.ActivityAlerts
import dev.gajae.gjcmobile.core.BridgeClient
import dev.gajae.gjcmobile.core.BridgeEvent
import dev.gajae.gjcmobile.core.BridgeException
import dev.gajae.gjcmobile.core.DeviceIdentity
import dev.gajae.gjcmobile.core.HostInfo
import dev.gajae.gjcmobile.core.PairedHost
import dev.gajae.gjcmobile.core.PermissionRequest
import dev.gajae.gjcmobile.core.ReconnectBackoff
import dev.gajae.gjcmobile.core.SessionListFailure
import dev.gajae.gjcmobile.core.SessionSummary
import dev.gajae.gjcmobile.widget.WidgetStore
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import java.time.Instant
import dev.gajae.gjcmobile.core.tr

/**
 * Live link to one paired host's bridge. Reconnects with backoff and re-opens visible chats with
 * `afterSeq`, so a phone that slept or changed networks catches up without reloading history.
 * All state is Compose snapshot state mutated on the main dispatcher ([scope]).
 */
class HostConnection(
    host: PairedHost,
    private val device: DeviceIdentity,
    private val deviceName: String,
    private val scope: CoroutineScope,
    private val notifier: ActivityNotifier,
    private val widget: WidgetStore,
    private val onHostChange: (PairedHost) -> Unit,
) {
    sealed class Status {
        data object Idle : Status()
        data object Connecting : Status()
        data object Connected : Status()
        /** Holds [error] itself so [reason] follows later language switches. */
        data class Failed(val error: Throwable) : Status() {
            val reason: String get() = error.userMessage()
        }
    }

    var host by mutableStateOf(host); private set
    var status by mutableStateOf<Status>(Status.Idle); private set
    var info by mutableStateOf<HostInfo?>(null); private set
    var sessions by mutableStateOf<List<SessionSummary>>(emptyList()); private set
    /** In-memory temporary chats on this connection; never persisted to saved lists, widgets or OS notifications. */
    var ephemeralChats by mutableStateOf<List<ChatModel>>(emptyList()); private set
    var permissions by mutableStateOf<List<PermissionRequest>>(emptyList()); private set
    var nextCursor by mutableStateOf<String?>(null); private set
    var loadingMore by mutableStateOf(false); private set
    /** Why the last session-list request failed while the connection stayed up (an error reply from the bridge). */
    private var listFailure by mutableStateOf<Throwable?>(null)
    val listError: String? get() = listFailure?.userMessage()
    var searchQuery by mutableStateOf(""); private set
    /** The host home's chat (null shows the new-chat composer) and that composer's directory. */
    var activeChat by mutableStateOf<ChatModel?>(null)
    var draftCwd by mutableStateOf<String?>(null)

    private val chats = mutableMapOf<String, ChatModel>()
    private var client: BridgeClient? = null
    private var eventJob: Job? = null
    private var connectJob: Job? = null
    private val backoff = ReconnectBackoff()
    private val alerts = ActivityAlerts()
    /** The widget may only record what this connection fully knows: the unfiltered list and every waiting ask. */
    private var listKnown = false
    private var waitingKnown = false
    /** Asks delivered live on this connection: kept when the `permission.list` reply, possibly older, lacks them. */
    private val arrivedSinceAttach = mutableSetOf<String>()

    val connectedClient: BridgeClient? get() = if (status == Status.Connected) client else null

    fun ensureConnected(afterMs: Long = 0) {
        if (status == Status.Connected || connectJob?.isActive == true) return
        connectJob = scope.launch { connectLoop(afterMs) }
    }

    fun disconnect() {
        connectJob?.cancel()
        connectJob = null
        eventJob?.cancel()
        client?.close()
        client = null
        listFailure = null
        status = Status.Idle
    }

    /**
     * Takes over a client that was just created by pairing, together with the host record that pairing produced.
     * Re-pairing a known host may bring new endpoints, a new name or a new key, so the old record (and any retry
     * loop still dialing it) must not outlive the pairing.
     */
    fun adopt(client: BridgeClient, endpoint: String, paired: PairedHost) {
        disconnect()
        host = paired
        attach(client, endpoint)
    }

    private suspend fun connectLoop(afterMs: Long) {
        if (afterMs > 0) delay(afterMs)
        while (scope.isActive) {
            status = Status.Connecting
            try {
                val (client, endpoint) = BridgeClient.connectAny(host, device, deviceName)
                // Cancelled meanwhile (disconnect, or a pairing adopted its own client): do not replace that client.
                if (!currentCoroutineContext().isActive) {
                    client.close()
                    return
                }
                attach(client, endpoint)
                return
            } catch (e: BridgeException.Rejected) {
                // A cancelled loop must not overwrite the state of whatever replaced it (e.g. an adopted pairing).
                currentCoroutineContext().ensureActive()
                status = Status.Failed(e)
                return // unpaired: retrying cannot help
            } catch (e: Exception) {
                if (e is CancellationException) throw e
                currentCoroutineContext().ensureActive()
                status = Status.Failed(e)
                delay(backoff.failedDial())
            }
        }
    }

    private fun attach(client: BridgeClient, endpoint: String) {
        // The previous client's socket and event queue outlive a plain overwrite; the bridge would keep both links.
        // Stop its collector first so the Disconnected event that close() emits is never handled as a drop.
        eventJob?.cancel()
        this.client?.takeIf { it !== client }?.close()
        this.client = client
        status = Status.Connected
        listFailure = null
        listKnown = false
        waitingKnown = false
        arrivedSinceAttach.clear()
        backoff.attached(SystemClock.elapsedRealtime())
        if (host.lastEndpoint != endpoint) {
            host = host.copy(lastEndpoint = endpoint)
            onHostChange(host)
        }
        eventJob = scope.launch { client.events.collect(::handle) }
        scope.launch {
            info = runCatching { client.hostInfo() }.getOrNull()
            // Asks raised while this phone was away are only re-offered inside an opened chat; fetch them all.
            runCatching { client.pendingPermissions() }.onSuccess { pending ->
                val live = permissions.associateBy { it.requestId }
                val listed = pending.map { it.requestId }.toSet()
                // Drops asks remembered from before a disconnect that were settled meanwhile.
                permissions = pending.map { live[it.requestId] ?: it } +
                    permissions.filter { it.requestId in arrivedSinceAttach && it.requestId !in listed }
                pending.filter { !it.ephemeral && chats[it.sessionId]?.ephemeral != true }.forEach { notify(alerts.permission(it)) }
                waitingKnown = true
            }
            refreshSessions()
            // A chat holding a photo message stays subscribed after it is left (see ChatModel.leave).
            chats.values.filter { it.isVisible || it.heldPhotoMessage != null }.forEach { it.open(client) }
            // Reconcile off-screen ephemeral chats so finished turns, pending asks, or bridge restarts reflect immediately.
            ephemeralChats.toList()
                .filter { !it.isVisible && it.heldPhotoMessage == null && !it.unrecoverable }
                .forEach { it.reconcileBackgroundEphemeral(client) }
        }
    }

    private fun handle(event: BridgeEvent) {
        when (event) {
            is BridgeEvent.SessionUpdate -> chats[event.sessionId]?.apply(event.update)
            is BridgeEvent.Permission -> {
                if (event.request.ephemeral && chats[event.request.sessionId] == null) return
                permissions = permissions.filter { it.requestId != event.request.requestId } + event.request
                arrivedSinceAttach += event.request.requestId
                chats[event.request.sessionId]?.add(event.request)
                val isEphemeral = event.request.ephemeral || chats[event.request.sessionId]?.ephemeral == true
                if (!isEphemeral) {
                    notify(alerts.permission(event.request))
                    recordWidget()
                }
            }
            is BridgeEvent.PermissionResolved -> {
                val wasEphemeral = permissions.firstOrNull { it.requestId == event.requestId }?.ephemeral == true ||
                    chats[event.sessionId]?.ephemeral == true
                permissions = permissions.filter { it.requestId != event.requestId }
                chats[event.sessionId]?.removePermission(event.requestId)
                if (!wasEphemeral) {
                    notifier.withdrawAsk(event.requestId)
                    recordWidget()
                }
            }
            is BridgeEvent.Status -> {
                val isEphemeral = event.status.ephemeral || chats[event.status.sessionId]?.ephemeral == true
                if (!isEphemeral) {
                    sessions = sessions.map { if (it.sessionId == event.status.sessionId) it.with(event.status) else it }
                }
                chats[event.status.sessionId]?.apply(event.status)
                if (!isEphemeral) {
                    notify(alerts.status(event.status.sessionId, event.status.running))
                    recordWidget()
                }
            }
            is BridgeEvent.Disconnected -> {
                client = null
                listKnown = false
                waitingKnown = false
                listFailure = null
                status = Status.Failed(event.cause ?: BridgeException.Disconnected())
                // A drop right after attaching waits before the next dial (see ReconnectBackoff).
                ensureConnected(backoff.dropped(SystemClock.elapsedRealtime()))
            }
        }
    }

    private fun notify(alert: ActivityAlerts.Alert?) {
        alert ?: return
        notifier.post(alert, sessionLabel(alert.sessionId), host.name)
    }

    private fun sessionLabel(sessionId: String): String {
        chats[sessionId]?.let { return it.title }
        val summary = sessions.firstOrNull { it.sessionId == sessionId } ?: return tr("세션", "Session", "会话")
        return summary.title?.takeIf { it.isNotEmpty() } ?: summary.cwd.substringAfterLast('/')
    }

    /** First page of gjc's saved sessions, newest first. */
    suspend fun refreshSessions() {
        val client = connectedClient ?: return
        try {
            val list = client.listSessions(query = searchQuery)
            alerts.sessions(list.sessions).forEach(::notify)
            sessions = list.sessions
            nextCursor = list.nextCursor
            listFailure = null
            if (searchQuery.isEmpty()) {
                listKnown = true
                recordWidget()
            }
        } catch (e: Exception) {
            handleListFailure(e)
        }
    }

    /** Cancellation is rethrown, a drop is left to the event stream, an error reply only marks the list. */
    private fun handleListFailure(e: Exception) {
        when (SessionListFailure.classify(e)) {
            SessionListFailure.Cancelled -> throw e
            SessionListFailure.Disconnected -> Unit // the event stream reports the drop and reconnects
            SessionListFailure.Remote -> listFailure = e
            SessionListFailure.Transport -> status = Status.Failed(e)
        }
    }

    private fun recordWidget() {
        if (status != Status.Connected || !listKnown || !waitingKnown || searchQuery.isNotEmpty()) return
        val persistentPermissions = permissions.filter { !it.ephemeral && chats[it.sessionId]?.ephemeral != true }
        widget.observe(host, sessions, persistentPermissions)
    }

    /** Server-side title/id/cwd search. */
    suspend fun search(query: String) {
        val trimmed = query.trim()
        if (trimmed == searchQuery) return
        val previous = searchQuery
        searchQuery = trimmed
        try {
            refreshSessions()
        } catch (e: CancellationException) {
            // The list still shows the previous query's results: typing the same text again must search again.
            searchQuery = SessionListFailure.queryAfterCancelledSearch(searchQuery, trimmed, previous)
            throw e
        }
    }

    suspend fun loadMoreSessions() {
        val client = connectedClient ?: return
        val cursor = nextCursor ?: return
        if (loadingMore) return
        loadingMore = true
        try {
            val page = client.listSessions(query = searchQuery, cursor = cursor)
            val known = sessions.map { it.sessionId }.toSet()
            alerts.sessions(page.sessions).forEach(::notify)
            sessions = sessions + page.sessions.filter { it.sessionId !in known }
            nextCursor = page.nextCursor
            listFailure = null
        } catch (e: Exception) {
            handleListFailure(e)
        } finally {
            loadingMore = false
        }
    }

    /** Deletes the session on the host (or tears down an in-memory ephemeral session). The bridge refuses while a turn is running. */
    suspend fun delete(sessionId: String) {
        val chat = chats[sessionId]
        val isEphemeral = chat?.ephemeral == true
        val client = connectedClient
        if (isEphemeral && chat?.unrecoverable == true) {
            if (client != null) runCatching { client.deleteSession(sessionId, ephemeral = true) }
        } else {
            val activeClient = client ?: throw BridgeException.Disconnected()
            try {
                activeClient.deleteSession(sessionId, ephemeral = isEphemeral)
            } catch (e: BridgeException.Remote) {
                val alreadyGone = isEphemeral && (
                    e.code == -32022 || e.code == -32002 ||
                        e.reason == "ephemeral_session_unrecoverable" || e.reason == "not_found"
                    )
                if (!alreadyGone) throw e
            }
        }
        chats.remove(sessionId)
        ephemeralChats = ephemeralChats.filter { it.sessionId != sessionId }
        permissions = permissions.filter { it.sessionId != sessionId }
        if (activeChat?.sessionId == sessionId) activeChat = null
        sessions = sessions.filter { it.sessionId != sessionId }
    }

    /** Keeps in-app sidebar/badge permissions for an owned ephemeral chat in sync without notifications or widgets. */
    fun syncEphemeralPermissions(sessionId: String, active: List<PermissionRequest>) {
        if (chats[sessionId]?.ephemeral != true) return
        permissions = permissions.filter { it.sessionId != sessionId } + active
    }

    /** Drops an unrecoverable ephemeral session from the active in-memory sidebar without disturbing an open read-only view. */
    fun dropEphemeralLocally(sessionId: String) {
        ephemeralChats = ephemeralChats.filter { it.sessionId != sessionId }
        permissions = permissions.filter { it.sessionId != sessionId }
        if (activeChat?.sessionId != sessionId) chats.remove(sessionId)
    }

    fun chat(session: SessionSummary): ChatModel =
        chats.getOrPut(session.sessionId) { ChatModel(session.sessionId, session.cwd, session.title, this, scope) }

    fun chatForPermission(sessionId: String): ChatModel? =
        ephemeralChats.firstOrNull { it.sessionId == sessionId }
            ?: sessions.firstOrNull { it.sessionId == sessionId }?.let(::chat)

    suspend fun createSession(cwd: String?, ephemeral: Boolean = false): ChatModel {
        val client = connectedClient ?: throw BridgeException.Disconnected()
        if (ephemeral && info?.ephemeralSessions != true) {
            throw BridgeException.Remote(-32020, "ephemeral_unsupported", "ephemeral_unsupported")
        }
        val snapshot = client.newSession(cwd?.takeIf { it.isNotEmpty() }, ephemeral = ephemeral)
        if (ephemeral && !snapshot.ephemeral) {
            runCatching { client.deleteSession(snapshot.sessionId) }
            throw BridgeException.Remote(-32020, "ephemeral_unsupported", "ephemeral_unsupported")
        }
        val chat = ChatModel(snapshot.sessionId, snapshot.cwd, null, this, scope, ephemeral = ephemeral)
        chat.apply(snapshot)
        chats[snapshot.sessionId] = chat
        if (ephemeral) {
            ephemeralChats = listOf(chat) + ephemeralChats.filter { it.sessionId != snapshot.sessionId }
        } else {
            sessions = listOf(SessionSummary(snapshot.sessionId, snapshot.cwd, null, Instant.now().toString(), false)) + sessions
        }
        return chat
    }

    /** Copies a session (gjc `session/fork`) and returns the open copy. */
    suspend fun fork(sessionId: String, title: String?): ChatModel {
        if (chats[sessionId]?.ephemeral == true) {
            throw BridgeException.Remote(-32020, "ephemeral_operation_unsupported", "ephemeral_operation_unsupported")
        }
        val client = connectedClient ?: throw BridgeException.Disconnected()
        val snapshot = client.forkSession(sessionId)
        val chat = ChatModel(snapshot.sessionId, snapshot.cwd, title?.let { tr("$it (포크)", "$it (fork)", "$it（分叉）") }, this, scope)
        chat.apply(snapshot)
        chats[snapshot.sessionId] = chat
        sessions = listOf(SessionSummary(snapshot.sessionId, snapshot.cwd, chat.title, Instant.now().toString(), false)) + sessions
        return chat
    }

    fun startNewChat(cwd: String?) {
        draftCwd = cwd
        activeChat = null
    }

    /**
     * Saves (or with null clears) the directory new chats on this host start in. Only an explicit user action
     * calls this; a path picked for one chat stays in [draftCwd].
     */
    fun setPreferredCwd(cwd: String?) {
        if (host.preferredCwd == cwd) return
        host = host.copy(preferredCwd = cwd)
        onHostChange(host)
    }
}
