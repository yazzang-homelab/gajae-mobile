package dev.gajae.gjcmobile.ui

import dev.gajae.gjcmobile.core.AppLanguage
import dev.gajae.gjcmobile.core.BridgeException
import dev.gajae.gjcmobile.core.L10n
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class HostStatusLocalizationTest {
    @After
    fun restoreKorean() {
        L10n.language = AppLanguage.KOREAN
    }

    @Test
    fun failedStatusAndStatusTextFollowLanguageSwitches() {
        L10n.language = AppLanguage.KOREAN
        val unpaired = HostConnection.Status.Failed(BridgeException.Rejected("unknown_device", "unpaired"))
        val unreachable = HostConnection.Status.Failed(BridgeException.NoReachableEndpoint())
        val protocol = HostConnection.Status.Failed(BridgeException.ProtocolViolation("bad frame"))
        val dropped = HostConnection.Status.Failed(BridgeException.Disconnected())

        assertTrue(unpaired.reason.contains("페어링되지 않은"))
        assertEquals(unpaired.reason, statusText(unpaired))
        assertEquals("브리지 프로토콜 오류: bad frame", statusText(protocol))
        assertEquals("호스트와 연결이 끊겼습니다.", statusText(dropped))

        L10n.language = AppLanguage.ENGLISH
        assertEquals("This device is not paired with this host. Pair again.", unpaired.reason)
        assertEquals(unpaired.reason, statusText(unpaired))
        assertEquals("Cannot reach the host. Check that you are on the same network or on Tailscale.", statusText(unreachable))
        assertEquals("Bridge protocol error: bad frame", statusText(protocol))
        assertEquals("Disconnected from the host.", statusText(dropped))

        L10n.language = AppLanguage.CHINESE
        assertEquals("此设备未与该主机配对。请重新配对。", unpaired.reason)
        assertEquals(unpaired.reason, statusText(unpaired))
        assertEquals("无法连接到主机。请确认已连接到同一网络或 Tailscale。", statusText(unreachable))
        assertEquals("桥接器协议错误：bad frame", statusText(protocol))
        assertEquals("与主机的连接已断开。", statusText(dropped))

        L10n.language = AppLanguage.KOREAN
        assertTrue(unpaired.reason.contains("페어링되지 않은"))
    }

    @Test
    fun userMessageRelocalizesBridgeRemoteAndKeepsPlainThrowableMessages() {
        val remote: Throwable = BridgeException.Remote(-32004, "raw korean", "terminal_session")
        L10n.language = AppLanguage.ENGLISH
        assertTrue(remote.userMessage().contains("/session delete"))
        assertTrue(remote.userMessage().contains("PC terminal"))

        L10n.language = AppLanguage.CHINESE
        assertTrue(remote.userMessage().contains("/session delete"))
        assertTrue(remote.userMessage().contains("电脑终端"))

        L10n.language = AppLanguage.KOREAN
        assertTrue(remote.userMessage().contains("PC 터미널"))

        assertEquals("plain failure", RuntimeException("plain failure").userMessage())
        assertTrue(RuntimeException().userMessage().contains("RuntimeException"))
    }
}
