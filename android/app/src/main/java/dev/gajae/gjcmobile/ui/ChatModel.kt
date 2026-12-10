package dev.gajae.gjcmobile.ui

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import dev.gajae.gjcmobile.core.BridgeClient
import dev.gajae.gjcmobile.core.BridgeException
import dev.gajae.gjcmobile.core.BtwConversation
import dev.gajae.gjcmobile.core.ConfigOption
import dev.gajae.gjcmobile.core.ConfigTarget
import dev.gajae.gjcmobile.core.OpenSnapshot
import dev.gajae.gjcmobile.core.PendingAttachment
import dev.gajae.gjcmobile.core.PermissionMode
import dev.gajae.gjcmobile.core.PermissionOption
import dev.gajae.gjcmobile.core.PermissionRequest
import dev.gajae.gjcmobile.core.QueuedMessage
import dev.gajae.gjcmobile.core.QueuedMessages
import dev.gajae.gjcmobile.core.SentPrompt
import dev.gajae.gjcmobile.core.SequencedUpdate
import dev.gajae.gjcmobile.core.SessionStatus
import dev.gajae.gjcmobile.core.SessionTranscript
import dev.gajae.gjcmobile.core.TranscriptItem
import dev.gajae.gjcmobile.core.bool
import dev.gajae.gjcmobile.core.get
import dev.gajae.gjcmobile.core.hostTurnInterruptMessage
import dev.gajae.gjcmobile.core.remoteErrorMessage
import dev.gajae.gjcmobile.core.promptBlocks
import dev.gajae.gjcmobile.core.str
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.launch
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import dev.gajae.gjcmobile.core.tr

/** A message with photos the phone holds until the running turn ends (gjc's `turn.steer` takes text only). */
data class HeldPhotoMessage(val text: String, val attachments: List<PendingAttachment>)

/** One chat: the folded transcript plus composer state. Mutated on the main dispatcher only. */
class ChatModel(
    val sessionId: String,
    val cwd: String,
    private val initialTitle: String?,
    private val connection: HostConnection,
    private val scope: CoroutineScope,
    val ephemeral: Boolean = false,
) {
    private val transcript = SessionTranscript()

    var items by mutableStateOf<List<TranscriptItem>>(emptyList()); private set
    var running by mutableStateOf(false); private set
    var phase by mutableStateOf<String?>(null); private set
    var configOptions by mutableStateOf<List<ConfigOption>>(emptyList()); private set
    private var transcriptTitle by mutableStateOf<String?>(null)
    var permissions by mutableStateOf<List<PermissionRequest>>(emptyList()); private set
    var loading by mutableStateOf(false); private set
    /** A send, steer, 끼어들기 or control in flight. Turning false re-checks a held photo message a turn end skipped. */
    private var sendingState by mutableStateOf(false)
    var sending: Boolean
        get() = sendingState
        private set(value) {
            sendingState = value
            if (!value && heldWakePending) sendHeldPhotoMessageIfIdle()
        }
    var uploadProgress by mutableStateOf<Double?>(null); private set
    /** Steers and follow-ups this phone sent during the current turn. */
    private var sentQueue by mutableStateOf<List<QueuedMessage>>(emptyList())
    /** gjc's own queue from `session.status`, including steers typed in the TUI; `null` until the bridge reports one. */
    private var hostQueue by mutableStateOf<List<QueuedMessage>?>(null)
    /** When the last report arrived: the clock the grace period runs on, so each report (once a second) recomposes. */
    private var hostQueueAtMs by mutableStateOf(0L)
    val queued: List<QueuedMessage> get() = QueuedMessages.merge(sentQueue, hostQueue, hostQueueAtMs)
    var fastMode by mutableStateOf<Boolean?>(null); private set
    var permissionMode by mutableStateOf<PermissionMode?>(null); private set
    /** Typing `/btw ` pops the composer out into the side-chat bubble, carrying what follows. */
    private var draftState by mutableStateOf("")
    var draft: String
        get() = draftState
        set(value) {
            val rest = if (attachments.isEmpty()) BtwConversation.trigger(value) else null
            if (rest == null) {
                draftState = value
            } else {
                draftState = ""
                openBtw()
                btwDraft = rest
            }
        }

    /** `/btw` side chat shown as a floating bubble; `null` when closed. Never written to the transcript. */
    var btw by mutableStateOf<BtwConversation?>(null); private set
    var btwDraft by mutableStateOf("")
    /** Bumped on every open/close so an answer that arrives after the bubble closed is dropped. */
    private var btwEpoch = 0
    var attachments by mutableStateOf<List<PendingAttachment>>(emptyList())
    /** Sent by the phone once no turn runs; see [steer]. Kept in memory only. */
    var heldPhotoMessage by mutableStateOf<HeldPhotoMessage?>(null); private set
    /** A turn ended while something else of this chat was in flight; the held message is tried once that settles. */
    private var heldWakePending = false
    /** The held message is on its way (taken out of [heldPhotoMessage] until the bridge answers). */
    private var heldInFlight = false
    /** This phone's prompt of the running turn, until its turn end: one marked `undelivered` (stopped before gjc ran
     *  it, so it never reached the model) puts it back in the composer. See [SentPrompt]. */
    private var promptInTurn: SentPrompt<HeldPhotoMessage>? = null
    var errorMessage by mutableStateOf<String?>(null)
    var unrecoverable by mutableStateOf(false); private set
    var isVisible = false

    val title: String
        get() = transcriptTitle ?: initialTitle ?: if (ephemeral) tr("임시 채팅", "Temporary chat", "临时聊天") else tr("새 세션", "New session", "新会话")
    val connected: Boolean get() = connection.connectedClient != null
    val hasQueuedSteer: Boolean get() = queued.any { !it.followUp }
    val canSend: Boolean
        get() {
            if (sending || !connected || unrecoverable) return false
            return draft.isNotBlank() || attachments.isNotEmpty()
        }

    fun configOption(target: ConfigTarget): ConfigOption? = configOptions.firstOrNull(target::matches)

    private fun publish() {
        items = transcript.items
        running = transcript.running
        phase = transcript.phase
        configOptions = transcript.configOptions
        transcriptTitle = transcript.title
        permissionMode = transcript.permissionMode
        if (ephemeral && transcript.ephemeralUnrecoverable && !unrecoverable) {
            markUnrecoverable()
        }
    }

    private fun markUnrecoverable() {
        transcript.markEphemeralUnrecoverable()
        unrecoverable = true
        running = false
        phase = "idle"
        permissions = emptyList()
        heldPhotoMessage = null
        sentQueue = emptyList()
        hostQueue = hostQueue?.let { emptyList() }
        closeBtw()
        connection.dropEphemeralLocally(sessionId)
    }

    private fun isUnrecoverableError(e: BridgeException.Remote): Boolean =
        ephemeral && (e.reason == "ephemeral_session_unrecoverable" || e.code == -32022)

    // Session lifecycle

    suspend fun open(using: BridgeClient? = null) {
        if (ephemeral && unrecoverable) return
        val client = using ?: connection.connectedClient ?: return
        loading = items.isEmpty()
        try {
            apply(client.openSession(sessionId, cwd, transcript.lastSeq, ephemeral = ephemeral))
        } catch (e: BridgeException.Remote) {
            if (isUnrecoverableError(e)) {
                markUnrecoverable()
                errorMessage = null
            } else {
                show(e)
            }
        } catch (e: Exception) {
            show(e)
        } finally {
            loading = false
        }
    }

    /**
     * The bridge answers -32002 when gjc dropped this process's attachment to the session. Reopen once
     * and retry instead of surfacing "SDK session attachment is stale".
     */
    private suspend fun <T> reopening(client: BridgeClient, body: suspend () -> T): T {
        if (ephemeral && unrecoverable) {
            throw BridgeException.Remote(-32022, "ephemeral_session_unrecoverable", "ephemeral_session_unrecoverable")
        }
        return try {
            body()
        } catch (e: BridgeException.Remote) {
            if (isUnrecoverableError(e)) {
                markUnrecoverable()
                throw e
            }
            if (e.code != -32002) throw e
            try {
                apply(client.openSession(sessionId, cwd, transcript.lastSeq, ephemeral = ephemeral))
            } catch (reopenErr: BridgeException.Remote) {
                if (isUnrecoverableError(reopenErr)) markUnrecoverable()
                throw reopenErr
            }
            body()
        }
    }

    /** Reconciles an off-screen ephemeral chat after reconnect: refreshes running/permissions or marks it lost. */
    suspend fun reconcileBackgroundEphemeral(using: BridgeClient) {
        if (!ephemeral || unrecoverable || isVisible || heldPhotoMessage != null) return
        try {
            val snapshot = using.openSession(sessionId, cwd, transcript.lastSeq, ephemeral = true)
            apply(snapshot)
            if (!isVisible && heldPhotoMessage == null) {
                runCatching { using.closeSession(sessionId) }
            }
        } catch (e: BridgeException.Remote) {
            if (isUnrecoverableError(e)) {
                markUnrecoverable()
                errorMessage = null
            }
        } catch (_: Exception) {
            // Transient transport drop: wait for the next reconnect or explicit open.
        }
    }

    fun apply(snapshot: OpenSnapshot) {
        transcript.apply(snapshot)
        permissions = snapshot.permissions
        // Its turn end may have come while this chat was away (reconnect, back from the background).
        settlePrompt(snapshot.updates, turnOver = !snapshot.running)
        publish()
        if (ephemeral && !unrecoverable) connection.syncEphemeralPermissions(sessionId, snapshot.permissions)
        sendHeldPhotoMessageIfIdle()
    }

    private fun settlePrompt(updates: List<SequencedUpdate>, turnOver: Boolean) {
        val sent = promptInTurn ?: return
        when (sent.settle(updates, turnOver)) {
            SentPrompt.Settled.WAITING -> return
            SentPrompt.Settled.DONE -> promptInTurn = null
            SentPrompt.Settled.GIVE_BACK -> {
                promptInTurn = null
                restore(sent.message)
                transcript.appendNotice(tr("멈춘 메시지는 모델에 닿지 않아 입력창으로 돌려놓았습니다.", "The stopped message never reached the model, so it is back in the input box.", "已停止的消息未送达模型，已放回输入框。"))
            }
        }
    }

    fun apply(update: SequencedUpdate) {
        transcript.apply(update)
        if (update.update["sessionUpdate"].str == "x_gjcm_turn_end") {
            sentQueue = emptyList()
            hostQueue = hostQueue?.let { emptyList() }
            settlePrompt(listOf(update), turnOver = false)
        }
        publish()
        // `running` covers turns started anywhere (the bridge's own and the terminal's), so this catches the end of
        // either; the bridge's -32003 holds the message again if another turn of this phone got in first.
        val kind = update.update["sessionUpdate"].str
        if (heldInFlight && (kind == "x_gjcm_turn_end" || kind == "x_gjcm_agent_exit" || update.update["_meta"]["running"].bool == false)) {
            // A turn end while the held message is on its way: if the bridge refuses it as busy, try again.
            heldWakePending = true
        }
        sendHeldPhotoMessageIfIdle()
    }

    fun apply(status: SessionStatus) {
        if (ephemeral && status.unrecoverable) {
            markUnrecoverable()
            return
        }
        if (ephemeral && !isVisible) {
            transcript.applyStatus(running = status.running)
            running = transcript.running
            phase = transcript.phase
        }
        val queue = status.queued ?: return
        hostQueue = queue
        hostQueueAtMs = System.currentTimeMillis()
    }

    fun add(permission: PermissionRequest) {
        permissions = permissions.filter { it.requestId != permission.requestId } + permission
    }

    fun removePermission(requestId: String) {
        permissions = permissions.filter { it.requestId != requestId }
    }

    fun leave() {
        isVisible = false
        if (ephemeral && unrecoverable) {
            connection.dropEphemeralLocally(sessionId)
            return
        }
        // Without the subscription the end of the turn would not arrive and the held message would wait for the
        // chat to be opened again.
        if (heldPhotoMessage != null || heldInFlight) return
        val client = connection.connectedClient ?: return
        scope.launch { runCatching { client.closeSession(sessionId) } }
    }

    // Composer

    /** Sends the draft on the model's own scope: the composer that triggered it may leave composition right away
     *  (the new-chat screen swaps to this chat), and a composition-scoped send would be cancelled mid-request. */
    fun launchSubmit() {
        scope.launch { submit() }
    }

    /** Sends the draft; while a turn runs, text steers the turn. */
    suspend fun submit() {
        if (running) steer(followUp = false) else send()
    }

    private suspend fun send() {
        val client = connection.connectedClient ?: return
        if (!canSend) return
        val message = HeldPhotoMessage(draft, attachments)
        try {
            prompt(message, client)
            clearSent(message)
        } catch (e: Exception) {
            show(e)
        }
    }

    /** Clears what was sent from the composer, keeping what was typed or attached while it was being sent. */
    private fun clearSent(message: HeldPhotoMessage) {
        if (draftState.trim() == message.text.trim()) draftState = ""
        val sent = message.attachments.map { it.id }.toSet()
        attachments = attachments.filter { it.id !in sent }
    }

    /** Sends text + attachments as a prompt, its photos re-encoded to fit gjc's inline budget together. */
    private suspend fun prompt(message: HeldPhotoMessage, client: BridgeClient) {
        sending = true
        errorMessage = null
        try {
            val fitted = fitInlinePhotos(message.attachments, message.text)
            val blocks = client.promptBlocks(message.text, fitted, sessionId) { f -> scope.launch { uploadProgress = f } }
            val turnId = reopening(client) { client.prompt(sessionId, blocks) }
            promptInTurn = turnId?.let { SentPrompt(message, it) }
            transcript.markRunning()
            publish()
        } finally {
            sending = false
            uploadProgress = null
        }
    }

    /**
     * `turn.steer` reaches the model at its next step; `turn.follow_up` waits for the turn to end.
     *
     * Both take text only, so a message with photos goes in as a prompt instead. During a turn started in the
     * terminal gjc queues that prompt and delivers it, photos included, at the turn's next step (or as a turn of its
     * own once that turn ends). During this phone's own turn the bridge refuses a second prompt (-32003), so the
     * message waits here and goes out once no turn runs; "턴이 끝나면 보내기" holds it here right away.
     */
    suspend fun steer(followUp: Boolean) {
        if (attachments.isNotEmpty()) {
            sendPhotosDuringTurn(holdUntilTurnEnd = followUp)
            return
        }
        val text = draft.trim()
        val client = connection.connectedClient ?: return
        if (!running || text.isEmpty()) return
        sending = true
        try {
            reopening(client) {
                client.sdkControl(sessionId, if (followUp) "turn.follow_up" else "turn.steer", buildJsonObject { put("text", text) })
            }
            // Keeps what came back to the composer meanwhile (a stopped message) or was typed since.
            if (draft.trim() == text) draft = ""
            sentQueue = sentQueue + QueuedMessage(text, followUp, System.currentTimeMillis())
            transcript.appendNotice(if (followUp) tr("턴이 끝나면 보낼 메시지를 대기열에 넣었습니다.", "Queued the message to send when the turn ends.", "已将消息加入队列，回合结束后发送。") else tr("진행 중인 턴에 지시를 끼워 넣었습니다.", "Added the instruction to the running turn.", "已将指令插入正在进行的回合。"))
            publish()
        } catch (e: Exception) {
            show(e)
        } finally {
            sending = false
        }
    }

    private suspend fun sendPhotosDuringTurn(holdUntilTurnEnd: Boolean) {
        val client = connection.connectedClient ?: return
        if (!running) return
        if (heldPhotoMessage != null) {
            errorMessage = tr("턴이 끝나면 보낼 사진 메시지가 이미 있습니다. 그 메시지가 나간 뒤 다시 보내세요.", "A photo message is already waiting for the turn to end. Send again after it goes out.", "已有一条带照片的消息等待回合结束后发送。请在它发出后再发送。")
            return
        }
        val message = HeldPhotoMessage(draft.trim(), attachments)
        if (holdUntilTurnEnd) {
            hold(message)
            return
        }
        try {
            prompt(message, client)
            clearSent(message)
            transcript.appendNotice(tr("사진 메시지를 진행 중인 턴에 넣었습니다. 턴의 다음 단계나 턴이 끝난 뒤 전달됩니다.", "Added the photo message to the running turn. It is delivered at the turn's next step or after the turn ends.", "已将带照片的消息加入正在进行的回合，将在回合的下一步或回合结束后送达。"))
            publish()
        } catch (e: BridgeException.Remote) {
            if (e.code == -32003) hold(message) else show(e)
        } catch (e: Exception) {
            show(e)
        }
    }

    private fun hold(message: HeldPhotoMessage) {
        heldPhotoMessage = message
        clearSent(message)
        transcript.appendNotice(tr("사진이 있는 메시지는 이 폰이 들고 있다가 턴이 끝나면 보냅니다. 앱을 닫으면 보내지 않습니다.", "This phone holds the message with photos and sends it when the turn ends. Closing the app drops it.", "带照片的消息由这台手机暂存，回合结束后发送。关闭应用则不会发送。"))
        publish()
        // The turn may have ended while the message was on its way.
        sendHeldPhotoMessageIfIdle()
    }

    /** Sends the held message once no turn runs and nothing else of this chat is in flight (a send, a 끼어들기). */
    private fun sendHeldPhotoMessageIfIdle() {
        if (heldPhotoMessage == null || running || !connected) return
        if (sending) {
            heldWakePending = true
            return
        }
        heldWakePending = false
        scope.launch { sendHeldPhotoMessage() }
    }

    private suspend fun sendHeldPhotoMessage() {
        val message = heldPhotoMessage ?: return
        if (running) return
        if (sending) {
            heldWakePending = true
            return
        }
        val client = connection.connectedClient ?: return
        heldPhotoMessage = null
        heldInFlight = true
        var retry = false
        try {
            prompt(message, client)
        } catch (e: BridgeException.Remote) {
            if (e.code == -32003) {
                // Another turn of this phone started first; it goes out when that one ends. Tried again right away
                // only when a turn end arrived while this one was in flight, so a busy bridge is not retried in a loop.
                heldPhotoMessage = message
                retry = heldWakePending
            } else {
                restore(message)
                show(e)
            }
        } catch (e: Exception) {
            restore(message)
            show(e)
        } finally {
            heldInFlight = false
            // A chat left with the message held kept its subscription for the turn end only (see [leave]).
            if (!isVisible) leave()
        }
        // After the finally: on Main.immediate the retry runs at once, and the finally above must not clear its flag.
        if (retry) sendHeldPhotoMessageIfIdle()
    }

    /** Puts the held message back into the composer instead of sending it. */
    fun cancelHeldPhotoMessage() {
        val message = heldPhotoMessage ?: return
        heldPhotoMessage = null
        restore(message)
    }

    private fun restore(message: HeldPhotoMessage) {
        draftState = when {
            draftState.isBlank() -> message.text
            message.text.isEmpty() -> draftState
            else -> message.text + "\n" + draftState
        }
        attachments = message.attachments + attachments
    }

    /** "끼어들기": stop the turn now and send the waiting steers. */
    suspend fun interrupt() {
        val client = connection.connectedClient ?: return
        if (!running || !hasQueuedSteer) return
        sending = true
        try {
            reopening(client) { client.interrupt(sessionId) }
            dropSteers()
            transcript.appendNotice(tr("진행 중인 턴을 중단하고 대기 중인 지시를 바로 보냈습니다.", "Stopped the running turn and sent the waiting instructions now.", "已中断正在进行的回合，并立即发送等待中的指令。"))
            publish()
        } catch (e: BridgeException.Remote) {
            if (e.code == -32005) {
                dropSteers()
                transcript.appendNotice(tr("대기 중인 지시는 이미 모델에 전달됐습니다.", "The waiting instructions already reached the model.", "等待中的指令已送达模型。"))
                publish()
            } else if (e.code == -32004 && e.reason == "host_turn") {
                // Not a failure: the turn keeps running and the waiting steers reach it at its next step.
                transcript.appendNotice(hostTurnInterruptMessage())
                publish()
            } else {
                show(e)
            }
        } catch (e: Exception) {
            show(e)
        } finally {
            sending = false
        }
    }

    private fun dropSteers() {
        sentQueue = sentQueue.filter { it.followUp }
        hostQueue = hostQueue?.filter { it.followUp }
    }

    suspend fun cancel() {
        val client = connection.connectedClient ?: return
        // Stopping the turn is no cue to start the next one: the held message stays out of the turn end's reach while
        // the stop is on its way, and the chat keeps its subscription for it (see [leave]).
        val held = heldPhotoMessage
        if (held != null) {
            heldPhotoMessage = null
            heldInFlight = true
        }
        var stopped = false
        try {
            reopening(client) { client.cancel(sessionId) }
            stopped = true
        } catch (e: BridgeException.Remote) {
            // Only the terminal can stop this turn (gjc lets a client stop only its own runs): it runs on.
            if (e.code == -32004 && e.reason == "host_turn") transcript.appendNotice(e.userMessage()) else show(e)
        } catch (e: Exception) {
            show(e)
        } finally {
            if (held != null) heldInFlight = false
        }
        if (held != null) {
            if (stopped) {
                restore(held)
                transcript.appendNotice(tr("턴을 멈춰서 보내려던 사진 메시지를 입력창으로 돌려놓았습니다.", "The turn was stopped, so the photo message is back in the input box.", "回合已停止，待发送的照片消息已放回输入框。"))
            } else if (heldPhotoMessage == null) {
                // Not stopped: the held message still goes out once the turn ends.
                heldPhotoMessage = held
                sendHeldPhotoMessageIfIdle()
            } else {
                restore(held)
            }
        }
        publish()
        if (held != null && !isVisible) leave()
    }

    suspend fun respond(request: PermissionRequest, option: PermissionOption?) {
        val client = connection.connectedClient ?: return
        try {
            client.respondPermission(request.requestId, option?.optionId)
            removePermission(request.requestId)
        } catch (e: Exception) {
            show(e)
        }
    }

    /** Session-only change (gjc's ACP config option). */
    suspend fun setConfig(target: ConfigTarget, value: String) {
        val client = connection.connectedClient ?: return
        val option = configOption(target) ?: return
        try {
            transcript.setConfigOptions(reopening(client) { client.setConfig(sessionId, option.id, value) })
            publish()
        } catch (e: Exception) {
            show(e)
        }
    }

    suspend fun setFast(on: Boolean) {
        val client = connection.connectedClient ?: return
        sending = true
        try {
            reopening(client) {
                client.sdkControl(sessionId, "service_tier.set", buildJsonObject { put("tier", if (on) "priority" else "none") })
            }
            fastMode = on
            transcript.appendNotice(if (on) tr("우선 처리 티어를 켰습니다.", "Priority tier on.", "已开启优先处理层级。") else tr("우선 처리 티어를 껐습니다.", "Priority tier off.", "已关闭优先处理层级。"))
            publish()
        } catch (e: Exception) {
            show(e)
        } finally {
            sending = false
        }
    }

    /** The session menu's permission-mode item: each tap moves to the next mode (prompt → allow → deny). */
    suspend fun cyclePermissionMode() {
        val current = permissionMode ?: return
        val client = connection.connectedClient ?: return
        val mode = current.next
        sending = true
        try {
            // The bridge's x_gjcm_permission_mode update moves the menu label, here and on other phones.
            reopening(client) { client.setPermissionMode(sessionId, mode) }
            transcript.appendNotice(tr("권한모드를 '${mode.label}'(으)로 바꿨습니다.", "Permission mode set to '${mode.label}'.", "权限模式已设为“${mode.label}”。"))
            publish()
        } catch (e: Exception) {
            show(e)
        } finally {
            sending = false
        }
    }

    suspend fun deleteSelf() {
        try {
            connection.delete(sessionId)
            connection.startNewChat(cwd)
        } catch (e: Exception) {
            show(e)
        }
    }

    fun startFreshChatAfterUnrecoverable() {
        connection.dropEphemeralLocally(sessionId)
        connection.startNewChat(cwd)
    }

    // /btw side chat

    fun openBtw() {
        if (unrecoverable || btw != null) return
        btw = BtwConversation()
        btwEpoch++
    }

    fun closeBtw() {
        btw = null
        btwDraft = ""
        btwEpoch++
    }

    /** Sends the bubble's draft on the model's own scope (the bubble may close mid-request). */
    fun launchAskBtw() {
        scope.launch { askBtw() }
    }

    suspend fun askBtw() {
        val conversation = btw ?: return
        val client = connection.connectedClient ?: return
        val asked = conversation.ask(btwDraft)
        if (asked is BtwConversation.Asked.Rejected) {
            errorMessage = asked.rejection.message
            return
        }
        asked as BtwConversation.Asked.Accepted
        btw = asked.conversation
        btwDraft = ""
        val epoch = btwEpoch
        try {
            val result = reopening(client) { client.sdkControl(sessionId, "turn.btw", asked.input) }
            if (epoch == btwEpoch) btw = btw?.finish(result)
        } catch (e: Exception) {
            if (epoch == btwEpoch) btw = btw?.fail(e.userMessage())
        }
    }

    /** Forks this session and opens the copy with the side chat as its draft, so it can be continued there. */
    fun launchForkBtw() {
        if (ephemeral) {
            errorMessage = remoteErrorMessage("ephemeral_operation_unsupported", "")
            return
        }
        val conversation = btw?.takeIf { it.hasAnswer && !it.isPending } ?: return
        scope.launch {
            sending = true
            try {
                val forked = connection.fork(sessionId, title)
                forked.draft = conversation.forkDraft
                closeBtw()
                connection.activeChat = forked
            } catch (e: Exception) {
                show(e)
            } finally {
                sending = false
            }
        }
    }

    val lastAgentText: String?
        get() = items.asReversed().firstNotNullOfOrNull { (it.kind as? TranscriptItem.Kind.Agent)?.text?.takeIf(String::isNotEmpty) }

    fun notice(text: String) {
        transcript.appendNotice(text)
        publish()
    }

    private fun show(error: Throwable) {
        errorMessage = error.userMessage()
    }
}
