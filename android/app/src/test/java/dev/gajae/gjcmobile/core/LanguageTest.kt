package dev.gajae.gjcmobile.core

import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.time.Instant

class LanguageTest {
    private val t0 = Instant.parse("2026-10-26T12:00:00Z")
    private fun min(n: Long) = t0.plusSeconds(n * 60)

    @After
    fun restoreKorean() {
        L10n.language = AppLanguage.KOREAN
    }

    @Test
    fun explicitChoiceWinsOverTheSystemLanguage() {
        assertEquals(AppLanguage.ENGLISH, AppLanguage.resolve("en", "ko"))
        assertEquals(AppLanguage.KOREAN, AppLanguage.resolve("ko", "en"))
        assertEquals(AppLanguage.CHINESE, AppLanguage.resolve("zh", "ko"))
        assertEquals(AppLanguage.ENGLISH, AppLanguage.resolve("en", "zh"))
    }

    @Test
    fun withoutChoiceKoreanAndChineseSystemsPickTheirOwnAndOthersPickEnglish() {
        assertEquals(AppLanguage.KOREAN, AppLanguage.resolve(null, "ko"))
        assertEquals(AppLanguage.KOREAN, AppLanguage.resolve(null, "KO"))
        assertEquals(AppLanguage.CHINESE, AppLanguage.resolve(null, "zh"))
        assertEquals(AppLanguage.CHINESE, AppLanguage.resolve(null, "ZH"))
        assertEquals(AppLanguage.ENGLISH, AppLanguage.resolve(null, "en"))
        assertEquals(AppLanguage.ENGLISH, AppLanguage.resolve(null, "ja"))
        assertEquals(AppLanguage.ENGLISH, AppLanguage.resolve(null, "pl"))
        assertEquals(AppLanguage.ENGLISH, AppLanguage.resolve(null, ""))
    }

    @Test
    fun unknownStoredValueFollowsTheSystem() {
        assertEquals(AppLanguage.KOREAN, AppLanguage.resolve("fr", "ko"))
        assertEquals(AppLanguage.ENGLISH, AppLanguage.resolve("fr", "de"))
    }

    @Test
    fun switchingLanguageChangesTextAlreadyBuiltLaterOnly() {
        L10n.language = AppLanguage.ENGLISH
        val english = codeFailureMessage(CodeFailure.CODE_WRONG, left = 2)
        L10n.language = AppLanguage.KOREAN
        assertEquals("The code does not match (check that it is from the latest `pair`). 2 attempts left.", english)
        assertEquals("코드가 맞지 않습니다(가장 최근 `pair`의 코드인지 확인). 남은 시도 2회", codeFailureMessage(CodeFailure.CODE_WRONG, left = 2))
    }

    @Test
    fun widgetTextInEnglish() {
        L10n.language = AppLanguage.ENGLISH
        assertEquals("No computer paired", WidgetState.present(emptyList(), t0).headline)
        val host = WidgetHost.observe(
            null, "h", "mac",
            listOf(SessionSummary("r", "/w/r", null, null, true), SessionSummary("w", "/w/w", null, null, true)),
            listOf(PermissionRequest.from(parseJson("""{"requestId":"q","sessionId":"w","toolCall":{"title":"x"},"options":[]}"""))!!),
            t0,
        )
        val state = WidgetState.present(listOf(host), min(2))
        assertEquals("1 waiting for you", state.headline)
        assertEquals("1 waiting · 1 working · 2m ago", state.summary(min(2)))
        assertEquals("just now", WidgetState.age(t0, t0.plusSeconds(30)))
        assertEquals("3h ago", WidgetState.age(t0, min(180)))
        assertEquals("2d ago", WidgetState.age(t0, min(2 * 24 * 60)))
    }

    @Test
    fun pairingProgressAndLabelsInEnglish() {
        L10n.language = AppLanguage.ENGLISH
        assertEquals("Connecting", STAGE_CONNECTING)
        assertEquals("Verifying · 3 attempts left", confirmingStage(3))
        assertEquals("Verifying", confirmingStage(null))
        assertEquals("Verifying · 1 attempt left", confirmingStage(1))
        assertEquals("The code does not match (check that it is from the latest `pair`). 1 attempt left.", codeFailureMessage(CodeFailure.CODE_WRONG, left = 1))
        assertEquals(listOf("Ask every time", "Allow automatically", "Deny all"), PermissionMode.entries.map { it.label })
        assertEquals("Reasoning effort", ConfigTarget.THINKING.label)
    }

    @Test
    fun labelsFollowTheLanguageBackToKorean() {
        L10n.language = AppLanguage.ENGLISH
        assertEquals("Model", ConfigTarget.MODEL.label)
        L10n.language = AppLanguage.KOREAN
        assertEquals("모델", ConfigTarget.MODEL.label)
        assertEquals("매번 묻기", PermissionMode.Prompt.label)
        assertEquals("연결 중", STAGE_CONNECTING)
    }
    @Test
    fun widgetTextInChinese() {
        L10n.language = AppLanguage.CHINESE
        assertEquals("没有已配对的电脑", WidgetState.present(emptyList(), t0).headline)
        val host = WidgetHost.observe(
            null, "h", "mac",
            listOf(SessionSummary("r", "/w/r", null, null, true), SessionSummary("w", "/w/w", null, null, true)),
            listOf(PermissionRequest.from(parseJson("""{"requestId":"q","sessionId":"w","toolCall":{"title":"x"},"options":[]}"""))!!),
            t0,
        )
        val state = WidgetState.present(listOf(host), min(2))
        assertEquals("1 个等你回复", state.headline)
        assertEquals("1 个等待 · 1 个运行中 · 2 分钟前", state.summary(min(2)))
        assertEquals("3 小时前", WidgetState.age(t0, min(180)))
    }

    @Test
    fun pairingProgressAndLabelsInChinese() {
        L10n.language = AppLanguage.CHINESE
        assertEquals("正在连接", STAGE_CONNECTING)
        assertEquals("正在验证 · 剩余 3 次尝试", confirmingStage(3))
        assertEquals(listOf("每次询问", "自动允许", "全部拒绝"), PermissionMode.entries.map { it.label })
        assertEquals("推理强度", ConfigTarget.THINKING.label)
        assertEquals("配对码不匹配（请确认是最近一次 `pair` 生成的配对码）。剩余 2 次尝试。", codeFailureMessage(CodeFailure.CODE_WRONG, left = 2))
    }

    @Test
    fun btwRejectionsFollowALaterSwitch() {
        L10n.language = AppLanguage.KOREAN
        assertEquals("질문을 입력하세요.", BtwConversation.Rejection.Empty.message)
        L10n.language = AppLanguage.ENGLISH
        assertEquals("Type a question.", BtwConversation.Rejection.Empty.message)
        assertEquals("Still waiting for the answer to the previous question.", BtwConversation.Rejection.Busy.message)
        L10n.language = AppLanguage.CHINESE
        assertEquals("请输入问题。", BtwConversation.Rejection.Empty.message)
        assertEquals("问题最多可发送 16KB。", BtwConversation.Rejection.TooLong(16384).message)
    }

    @Test
    fun remoteErrorCodesLocalizeInAllLanguagesAndUnknownKeepsRawDetail() {
        val codes = listOf(
            "host_turn",
            "no_pending_steer",
            "terminal_session",
            "session_busy",
            "config_not_flushed",
            "response_too_large",
            "prompt_too_large",
            "approval_channel_unavailable",
            "host_outdated",
            "profile_active",
        )
        val hangul = Regex("[\uAC00-\uD7A3]")
        val raw = "raw bridge detail"

        for (code in codes) {
            val error = BridgeException.Remote(-32020, raw, code)
            L10n.language = AppLanguage.KOREAN
            val ko = error.message
            L10n.language = AppLanguage.ENGLISH
            val en = error.message
            L10n.language = AppLanguage.CHINESE
            val zh = error.message

            assertTrue("$code ko should be Korean: $ko", hangul.containsMatchIn(ko))
            assertFalse("$code en must not contain Hangul: $en", hangul.containsMatchIn(en))
            assertFalse("$code zh must not contain Hangul: $zh", hangul.containsMatchIn(zh))
            assertNotEquals("$code en should not fall back to raw detail", raw, en)
            assertNotEquals("$code zh should not fall back to raw detail", raw, zh)
            assertNotEquals("$code en and zh should differ", en, zh)
        }

        // Interrupt vs cancel host_turn notices are distinct and localized in all 3 languages.
        val cancelHostTurn = BridgeException.Remote(-32004, "raw", "host_turn")
        L10n.language = AppLanguage.KOREAN
        assertTrue(cancelHostTurn.message.contains("Esc"))
        assertTrue(hostTurnInterruptMessage().contains("대기열"))
        L10n.language = AppLanguage.ENGLISH
        assertTrue(cancelHostTurn.message.contains("Esc"))
        assertTrue(hostTurnInterruptMessage().contains("queued"))
        assertFalse(hangul.containsMatchIn(hostTurnInterruptMessage()))
        L10n.language = AppLanguage.CHINESE
        assertTrue(cancelHostTurn.message.contains("Esc"))
        assertTrue(hostTurnInterruptMessage().contains("队列"))
        assertFalse(hangul.containsMatchIn(hostTurnInterruptMessage()))

        // Unknown codes and missing data.code keep the raw detail verbatim in every language.
        val unknown = BridgeException.Remote(-32099, "custom error from host", "some_future_code")
        val noCode = BridgeException.Remote(-32099, "plain error", null)
        for (lang in AppLanguage.entries) {
            L10n.language = lang
            assertEquals("custom error from host", unknown.message)
            assertEquals("plain error", noCode.message)
        }
    }

    @Test
    fun bridgeExceptionsRelocalizeAfterLanguageSwitch() {
        L10n.language = AppLanguage.KOREAN
        val rejected = BridgeException.Rejected("unknown_device", "unpaired")
        val rejectedOther = BridgeException.Rejected("other_code", "raw detail")
        val protocol = BridgeException.ProtocolViolation("bad frame")
        val disconnected = BridgeException.Disconnected()
        val unreachable = BridgeException.NoReachableEndpoint()
        val codeWrong = BridgeException.CodePairing(CodeFailure.CODE_WRONG, left = 2)
        val codeFormat = BridgeException.CodePairing(CodeFailure.CODE_FORMAT, position = 3)
        val address = (DeviceCode.decode("4PUXU36F4W") as DecodeResult.Ok).address
        val codeTimeout = BridgeException.CodePairing(CodeFailure.CONNECT_TIMEOUT, address = address)
        val dropEvent = BridgeEvent.Disconnected(protocol)

        assertTrue(rejected.message.contains("페어링되지 않은"))
        assertEquals("raw detail (other_code)", rejectedOther.message)
        assertEquals("브리지 프로토콜 오류: bad frame", protocol.message)
        assertEquals("호스트와 연결이 끊겼습니다.", disconnected.message)
        assertTrue(unreachable.message.contains("호스트에 연결할 수 없습니다"))
        assertTrue(codeWrong.message.contains("남은 시도 2회"))
        assertTrue(codeFormat.message.contains("3번째 글자"))
        assertTrue(codeTimeout.message.contains("100.85.215.116(Tailscale)"))
        assertEquals("브리지 프로토콜 오류: bad frame", dropEvent.reason)

        L10n.language = AppLanguage.ENGLISH
        assertEquals("This device is not paired with this host. Pair again.", rejected.message)
        assertEquals("raw detail (other_code)", rejectedOther.message)
        assertEquals("Bridge protocol error: bad frame", protocol.message)
        assertEquals("Disconnected from the host.", disconnected.message)
        assertEquals("Cannot reach the host. Check that you are on the same network or on Tailscale.", unreachable.message)
        assertTrue(codeWrong.message.contains("2 attempts left"))
        assertTrue(codeFormat.message.contains("character 3"))
        assertTrue(codeTimeout.message.contains("Cannot reach 100.85.215.116 (Tailscale)"))
        assertEquals("Bridge protocol error: bad frame", dropEvent.reason)

        L10n.language = AppLanguage.CHINESE
        assertEquals("此设备未与该主机配对。请重新配对。", rejected.message)
        assertEquals("桥接器协议错误：bad frame", protocol.message)
        assertEquals("与主机的连接已断开。", disconnected.message)
        assertEquals("无法连接到主机。请确认已连接到同一网络或 Tailscale。", unreachable.message)
        assertTrue(codeWrong.message.contains("剩余 2 次尝试"))
        assertTrue(codeFormat.message.contains("第 3 个字符"))
        assertTrue(codeTimeout.message.contains("无法连接到 100.85.215.116（Tailscale）"))
        assertEquals("桥接器协议错误：bad frame", dropEvent.reason)

        L10n.language = AppLanguage.KOREAN
        assertTrue(rejected.message.contains("페어링되지 않은"))
        assertEquals("브리지 프로토콜 오류: bad frame", dropEvent.reason)
    }

    @Test
    fun widgetFallbackLabelFollowsLanguageSwitchesAcrossJsonRoundTrip() {
        L10n.language = AppLanguage.KOREAN
        val host = WidgetHost.observe(
            null, "h", "mac",
            listOf(
                SessionSummary("named", "/w/proj", "리팩터", null, true),
                SessionSummary("root", "/", null, null, true),
            ),
            listOf(PermissionRequest.from(parseJson("""{"requestId":"q","sessionId":"unlisted","toolCall":{"title":"x"},"options":[]}"""))!!),
            t0,
        )
        val encoded = WidgetHost.encode(listOf(host))
        assertFalse("persisted JSON must not bake Korean fallback label", encoded.contains("세션"))
        assertFalse("persisted JSON must not bake English fallback label", encoded.contains("Session"))
        assertFalse("persisted JSON must not bake Chinese fallback label", encoded.contains("会话"))

        val reloaded = WidgetHost.list(encoded)
        val state = WidgetState.present(reloaded, min(1))
        val byId = state.rows.associateBy { it.sessionId }
        assertEquals("", byId.getValue("root").label)
        assertEquals("", byId.getValue("unlisted").label)
        assertEquals("리팩터", byId.getValue("named").displayLabel)
        assertEquals("세션", byId.getValue("root").displayLabel)
        assertEquals("세션", byId.getValue("unlisted").displayLabel)

        L10n.language = AppLanguage.ENGLISH
        assertEquals("리팩터", byId.getValue("named").displayLabel)
        assertEquals("Session", byId.getValue("root").displayLabel)
        assertEquals("Session", byId.getValue("unlisted").displayLabel)

        L10n.language = AppLanguage.CHINESE
        assertEquals("리팩터", byId.getValue("named").displayLabel)
        assertEquals("会话", byId.getValue("root").displayLabel)
        assertEquals("会话", byId.getValue("unlisted").displayLabel)
    }

    @Test
    fun ephemeralRemoteErrorCodesLocalizeInAllLanguages() {
        val codes = listOf("ephemeral_unsupported", "ephemeral_session_unrecoverable", "ephemeral_operation_unsupported")
        for (code in codes) {
            val err = BridgeException.Remote(-32020, "raw-$code", code)
            L10n.language = AppLanguage.KOREAN
            val ko = err.message
            L10n.language = AppLanguage.ENGLISH
            val en = err.message
            L10n.language = AppLanguage.CHINESE
            val zh = err.message
            assertTrue("ko for $code: $ko", ko != "raw-$code" && ko.isNotBlank())
            assertTrue("en for $code: $en", en != "raw-$code" && en != ko)
            assertTrue("zh for $code: $zh", zh != "raw-$code" && zh != ko && zh != en)
        }
    }
}
