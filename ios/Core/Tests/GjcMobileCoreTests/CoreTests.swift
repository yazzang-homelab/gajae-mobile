import Crypto
import Foundation
import XCTest
@testable import GjcMobileCore

final class E2EEVectorTests: XCTestCase {
    func testSwiftDerivesTheBridgeKeysAndOpensItsFrames() throws {
        let v = try Fixtures.json("e2ee-vector.json")
        func bytes(_ key: String) throws -> Data { try XCTUnwrap(v[key]?.string.flatMap(Data.init(base64URL:)), key) }
        let device = try DeviceIdentity(rawPrivateKey: bytes("devicePrivate"))
        let clientEph = try Curve25519.KeyAgreement.PrivateKey(rawRepresentation: bytes("clientEphPrivate"))
        let keys = try E2EE.clientKeys(device: device.privateKey, clientEph: clientEph, transcript: .init(
            deviceKey: device.publicKey,
            hostKey: bytes("hostPublic"),
            clientEph: clientEph.publicKey.rawRepresentation,
            serverEph: bytes("serverEphPublic"),
            clientNonce: bytes("clientNonce"),
            serverNonce: bytes("serverNonce")
        ))
        XCTAssertEqual(keys.c2s, try bytes("c2s"))
        XCTAssertEqual(keys.s2c, try bytes("s2c"))

        var phone = FrameCipher(sendKey: keys.c2s, recvKey: keys.s2c)
        let frames = try XCTUnwrap(v["serverFrames"]?.array).compactMap { $0.string.flatMap(Data.init(base64URL:)) }
        XCTAssertEqual(String(decoding: try phone.open(frames[0]), as: UTF8.self), v["plaintext"]?.string)
        XCTAssertEqual(String(decoding: try phone.open(frames[1]), as: UTF8.self), "{}")
        XCTAssertThrowsError(try phone.open(frames[0])) { XCTAssertEqual($0 as? E2EEError, .replayedFrame) }

        let proof = E2EE.pairingProof(secret: try bytes("pairingSecret"), deviceKey: device.publicKey, clientEph: clientEph.publicKey.rawRepresentation)
        XCTAssertEqual(proof, try bytes("pairingProof"))
    }

    func testTamperedFrameIsRejectedWithoutAdvancingState() throws {
        let key = Data(repeating: 9, count: 32)
        var a = FrameCipher(sendKey: key, recvKey: key)
        var b = FrameCipher(sendKey: key, recvKey: key)
        var frame = try a.seal(Data("hello".utf8))
        frame[frame.count - 1] ^= 1
        XCTAssertThrowsError(try b.open(frame)) { XCTAssertEqual($0 as? E2EEError, .authenticationFailed) }
        XCTAssertEqual(try b.open(a.seal(Data("next".utf8))), Data("next".utf8))
    }
}

final class TranscriptTests: XCTestCase {
    func testRecordedGjcTurnFoldsIntoUserToolAndAgentRows() throws {
        var transcript = SessionTranscript()
        for update in try Fixtures.recordedUpdates("acp-echo-permission.trace") { transcript.apply(update) }
        transcript.apply(SequencedUpdate(seq: transcript.lastSeq + 1, update: ["sessionUpdate": "x_gjcm_turn_end", "stopReason": "end_turn"]))

        XCTAssertEqual(transcript.items.count, 3)
        guard case let .user(text, attachments) = transcript.items[0].kind else { return XCTFail("user row") }
        XCTAssertTrue(text.hasPrefix("bash 도구로"))
        XCTAssertTrue(attachments.isEmpty)
        guard case let .tool(call) = transcript.items[1].kind else { return XCTFail("tool row") }
        XCTAssertEqual(call.status, "completed")
        XCTAssertEqual(call.kind, "execute")
        XCTAssertTrue(call.output.contains("hello-acp"))
        XCTAssertEqual(call.rawInput?["command"]?.string, "echo hello-acp")
        guard case let .agent(answer) = transcript.items[2].kind else { return XCTFail("agent row") }
        XCTAssertEqual(answer, "`echo hello-acp`를 실행했고, 출력은 `hello-acp`였습니다.")
        XCTAssertFalse(transcript.running)
        XCTAssertTrue(transcript.availableCommands.contains { $0.hasPrefix("skill:") })
    }

    func testSnapshotResetAndLiveOverlapAreIdempotent() {
        let chunk: (Int, String) -> SequencedUpdate = { seq, text in
            SequencedUpdate(seq: seq, update: ["sessionUpdate": "agent_message_chunk", "content": ["type": "text", "text": .string(text)]])
        }
        var transcript = SessionTranscript()
        transcript.apply(chunk(1, "가"))
        transcript.apply(chunk(2, "재"))
        transcript.apply(chunk(2, "재")) // duplicate from snapshot/live overlap
        XCTAssertEqual(transcript.items.map(\.kind), [.agent(text: "가재")])

        let snapshot = OpenSnapshot(sessionId: "s", cwd: "/", configOptions: [], running: true, seq: 1, reset: true,
                                    updates: [chunk(1, "새")], permissions: [])
        transcript.apply(snapshot: snapshot)
        XCTAssertEqual(transcript.items.map(\.kind), [.agent(text: "새")])
        XCTAssertTrue(transcript.running)
    }

    func testPermissionModeCyclesAndFollowsSnapshotAndUpdates() {
        XCTAssertEqual([PermissionMode.prompt.next, .allow.next, .deny.next], [.allow, .deny, .prompt])
        var t = SessionTranscript()
        XCTAssertNil(t.permissionMode)
        let changed = SequencedUpdate(seq: 1, update: ["sessionUpdate": "x_gjcm_permission_mode", "mode": "allow"])
        // The snapshot's mode is the current one even when its replayed updates still carry an older change.
        t.apply(snapshot: OpenSnapshot(sessionId: "s", cwd: "/", configOptions: [], running: false, seq: 1, reset: true,
                                       updates: [changed], permissions: [], permissionMode: "deny"))
        XCTAssertEqual(t.permissionMode, .deny)
        t.apply(SequencedUpdate(seq: 2, update: ["sessionUpdate": "x_gjcm_permission_mode", "mode": "prompt"]))
        XCTAssertEqual(t.permissionMode, .prompt)
        t.apply(SequencedUpdate(seq: 3, update: ["sessionUpdate": "x_gjcm_permission_mode", "mode": "bogus"]))
        XCTAssertEqual(t.permissionMode, .prompt)
        XCTAssertTrue(t.items.isEmpty)
    }

    func testAttachmentsAndCancelledTurn() {
        var t = SessionTranscript()
        t.apply(SequencedUpdate(seq: 1, update: ["sessionUpdate": "user_message_chunk", "content": ["type": "text", "text": "봐줘"]]))
        t.apply(SequencedUpdate(seq: 2, update: ["sessionUpdate": "user_message_chunk", "content": ["type": "image", "mimeType": "image/jpeg", "data": "AAAA"]]))
        t.apply(SequencedUpdate(seq: 3, update: ["sessionUpdate": "user_message_chunk",
                                                 "content": ["type": "resource_link", "uri": "file:///h/u/a-보고서.pdf", "name": "보고서.pdf", "size": 10]]))
        t.apply(SequencedUpdate(seq: 4, update: ["sessionUpdate": "tool_call", "toolCallId": "t", "title": "read", "status": "pending"]))
        t.apply(SequencedUpdate(seq: 5, update: ["sessionUpdate": "x_gjcm_turn_end", "stopReason": "cancelled"]))
        guard case let .user(text, attachments) = t.items[0].kind else { return XCTFail() }
        XCTAssertEqual(text, "봐줘")
        XCTAssertEqual(attachments.map(\.name), ["이미지", "보고서.pdf"])
        guard case let .tool(call) = t.items[1].kind else { return XCTFail() }
        XCTAssertEqual(call.status, "failed")
        XCTAssertEqual(t.items[2].kind, .turnEnded(stopReason: "cancelled", error: nil))
    }
}

final class HostAskTests: XCTestCase {
    private let input: JSONValue = ["questions": [["id": "q", "question": "배포할까요?", "options": [["label": "예"], ["label": "아니오"]], "multi": true]]]
    private let meta: JSONValue = ["gjcm": ["hostAsk": true]]

    private func askCall(_ t: SessionTranscript) -> ToolCall? {
        guard t.items.count == 1, case let .tool(call) = t.items[0].kind else { return nil }
        return call
    }

    func testHostAskToolCallParsesQuestionsAndOptions() throws {
        var t = SessionTranscript()
        t.apply(SequencedUpdate(seq: 1, update: ["sessionUpdate": "tool_call", "toolCallId": "a", "title": "ask: 배포할까요?", "status": "pending", "rawInput": input, "_meta": meta]))
        let call = try XCTUnwrap(askCall(t))
        XCTAssertTrue(call.hostAsk)
        XCTAssertEqual(call.terminalQuestions, [TerminalQuestion(question: "배포할까요?", options: ["예", "아니오"], multi: true)])
    }

    func testHostAskAfterOriginalToolCallUpgradesSameRow() throws {
        var t = SessionTranscript()
        t.apply(SequencedUpdate(seq: 1, update: ["sessionUpdate": "tool_call", "toolCallId": "a", "title": "ask", "status": "pending", "rawInput": input]))
        XCTAssertFalse(try XCTUnwrap(askCall(t)).hostAsk)
        t.apply(SequencedUpdate(seq: 2, update: ["sessionUpdate": "tool_call", "toolCallId": "a", "title": "ask: 배포할까요?", "status": "pending", "rawInput": input, "_meta": meta]))
        XCTAssertTrue(try XCTUnwrap(askCall(t)).hostAsk)
    }

    func testHostAskCompletedKeepsMarkerAndShowsAnswer() throws {
        var t = SessionTranscript()
        t.apply(SequencedUpdate(seq: 1, update: ["sessionUpdate": "tool_call", "toolCallId": "a", "title": "ask", "status": "pending", "rawInput": input, "_meta": meta]))
        t.apply(SequencedUpdate(seq: 2, update: ["sessionUpdate": "tool_call_update", "toolCallId": "a", "status": "completed",
                                                 "content": [["type": "content", "content": ["type": "text", "text": "예"]]]]))
        let call = try XCTUnwrap(askCall(t))
        XCTAssertTrue(call.hostAsk)
        XCTAssertEqual(call.status, "completed")
        XCTAssertEqual(call.output, "예")
        XCTAssertEqual(call.terminalQuestions.count, 1)
    }

    func testAskWithoutHostMarkerStaysOrdinaryTool() throws {
        var t = SessionTranscript()
        t.apply(SequencedUpdate(seq: 1, update: ["sessionUpdate": "tool_call", "toolCallId": "a", "title": "ask", "status": "pending", "rawInput": input]))
        t.apply(SequencedUpdate(seq: 2, update: ["sessionUpdate": "tool_call_update", "toolCallId": "a", "status": "completed"]))
        let call = try XCTUnwrap(askCall(t))
        XCTAssertFalse(call.hostAsk)
        XCTAssertEqual(call.status, "completed")
    }

    func testTurnEndFailsOpenTerminalQuestionWithoutWaitingNotice() throws {
        var t = SessionTranscript()
        t.apply(SequencedUpdate(seq: 1, update: ["sessionUpdate": "tool_call", "toolCallId": "a", "title": "ask", "status": "pending", "rawInput": input, "_meta": meta,
                                                 "content": [["type": "content", "content": ["type": "text", "text": "배포할까요?\n터미널에서 답을 기다리는 질문입니다."]]]]))
        t.apply(SequencedUpdate(seq: 2, update: ["sessionUpdate": "x_gjcm_turn_end", "stopReason": "end_turn"]))
        let call = try XCTUnwrap(t.items.compactMap { item -> ToolCall? in if case let .tool(c) = item.kind { return c } else { return nil } }.first)
        XCTAssertEqual(call.status, "failed")
        XCTAssertEqual(call.output, "")
    }

    func testReplayedFailedAskReturnsToPendingTerminalQuestion() throws {
        // A reload replays a waiting ask as failed (no result yet); the bridge then shows it again as pending.
        var t = SessionTranscript()
        t.apply(SequencedUpdate(seq: 1, update: ["sessionUpdate": "tool_call", "toolCallId": "a", "title": "ask", "status": "failed", "rawInput": input]))
        t.apply(SequencedUpdate(seq: 2, update: ["sessionUpdate": "tool_call", "toolCallId": "a", "title": "ask: 배포할까요?", "status": "pending", "rawInput": input, "_meta": meta]))
        let call = try XCTUnwrap(askCall(t))
        XCTAssertTrue(call.hostAsk)
        XCTAssertEqual(call.status, "pending")
    }
}

final class ModelTests: XCTestCase {
    func testPairingOfferParsing() throws {
        let offer: JSONValue = [
            "v": 1, "hostId": "h1", "name": "pve", "hostKey": .string(Data(repeating: 1, count: 32).base64URL),
            "endpoints": ["ws://100.64.0.1:7787/ws"], "pairingId": "p1",
            "secret": .string(Data(repeating: 2, count: 32).base64URL), "exp": "2999-01-01T00:00:00.000Z",
        ]
        let url = "gjcm://pair?o=" + (try JSONEncoder().encode(offer)).base64URL
        let parsed = try PairingOffer.parse(url)
        XCTAssertEqual(parsed.endpoints, ["ws://100.64.0.1:7787/ws"])
        XCTAssertThrowsError(try PairingOffer.parse(url, now: Date(timeIntervalSince1970: 40_000_000_000))) {
            XCTAssertEqual($0 as? PairingOffer.ParseError, .expired)
        }
        XCTAssertThrowsError(try PairingOffer.parse("https://example.com")) {
            XCTAssertEqual($0 as? PairingOffer.ParseError, .notGjcmURL)
        }
        let host = PairedHost(offer: parsed)
        var moved = host
        moved.lastEndpoint = "ws://192.168.0.2:7787/ws"
        moved.endpoints.append("ws://192.168.0.2:7787/ws")
        XCTAssertEqual(moved.endpointsToTry.first, "ws://192.168.0.2:7787/ws")
    }

    func testPairingDispositionDistinguishesNewSameAndChangedKey() throws {
        let key = Data(repeating: 1, count: 32).base64URL
        let offer: JSONValue = [
            "v": 1, "hostId": "h1", "name": "pve", "hostKey": .string(key),
            "endpoints": ["ws://100.64.0.1:7787/ws"], "pairingId": "p1",
            "secret": .string(Data(repeating: 2, count: 32).base64URL), "exp": "2999-01-01T00:00:00.000Z",
        ]
        let parsed = try PairingOffer.parse("gjcm://pair?o=" + (try JSONEncoder().encode(offer)).base64URL)
        let other = PairedHost(hostId: "h2", name: "other", hostKey: "zzz", endpoints: [])
        XCTAssertEqual(parsed.disposition(among: []), .newHost)
        XCTAssertEqual(parsed.disposition(among: [other]), .newHost)
        let same = PairedHost(hostId: "h1", name: "pve", hostKey: key, endpoints: [])
        XCTAssertEqual(parsed.disposition(among: [other, same]), .sameKey)
        let changed = PairedHost(hostId: "h1", name: "pve", hostKey: Data(repeating: 9, count: 32).base64URL, endpoints: [])
        XCTAssertEqual(parsed.disposition(among: [other, changed]), .keyChanged)
    }

    func testLinksAreAlwaysConfirmedAndKeyChangeNeedsApproval() throws {
        let key = Data(repeating: 1, count: 32).base64URL
        let offer: JSONValue = [
            "v": 1, "hostId": "h1", "name": "pve", "hostKey": .string(key),
            "endpoints": ["ws://100.64.0.1:7787/ws"], "pairingId": "p1",
            "secret": .string(Data(repeating: 2, count: 32).base64URL), "exp": "2999-01-01T00:00:00.000Z",
        ]
        let parsed = try PairingOffer.parse("gjcm://pair?o=" + (try JSONEncoder().encode(offer)).base64URL)
        let same = [PairedHost(hostId: "h1", name: "pve", hostKey: key, endpoints: [])]
        let changed = [PairedHost(hostId: "h1", name: "pve", hostKey: Data(repeating: 9, count: 32).base64URL, endpoints: [])]

        XCTAssertEqual(parsed.confirmation(among: [], fromLink: true), .connect)
        XCTAssertEqual(parsed.confirmation(among: same, fromLink: true), .connect)
        XCTAssertEqual(parsed.confirmation(among: [], fromLink: false), PairingConfirmation.none)
        XCTAssertEqual(parsed.confirmation(among: same, fromLink: false), PairingConfirmation.none)
        XCTAssertEqual(parsed.confirmation(among: changed, fromLink: true), .replaceKey)
        XCTAssertEqual(parsed.confirmation(among: changed, fromLink: false), .replaceKey)

        XCTAssertFalse(parsed.isAllowed(among: changed, keyChangeApproved: false))
        XCTAssertTrue(parsed.isAllowed(among: changed, keyChangeApproved: true))
        XCTAssertTrue(parsed.isAllowed(among: same, keyChangeApproved: false))
        XCTAssertTrue(parsed.isAllowed(among: [], keyChangeApproved: false))
    }

    /// Hosts saved by 1.0.1 (the Keychain list in `JSONEncoder`'s shape, without `preferredCwd`) must still load,
    /// keys intact; a failed decode would make the app forget every paired host.
    func testHostsSavedBeforePreferredCwdStillDecode() throws {
        let saved = #"[{"hostId":"h1","name":"pve","hostKey":"AQID","endpoints":["ws://100.64.0.1:7787/ws"],"lastEndpoint":"ws://100.64.0.1:7787/ws","pairedAt":815000000}]"#
        let hosts = try JSONDecoder().decode([PairedHost].self, from: Data(saved.utf8))
        XCTAssertEqual(hosts.count, 1)
        XCTAssertEqual(hosts[0].hostKey, "AQID")
        XCTAssertEqual(hosts[0].lastEndpoint, "ws://100.64.0.1:7787/ws")
        XCTAssertNil(hosts[0].preferredCwd)

        var host = hosts[0]
        host.preferredCwd = #"C:\AI\shared"#
        let reloaded = try JSONDecoder().decode([PairedHost].self, from: JSONEncoder().encode([host]))
        XCTAssertEqual(reloaded[0].preferredCwd, #"C:\AI\shared"#)
        XCTAssertEqual(reloaded[0].hostKey, "AQID")
    }

    func testNewChatCwdPrefersThisChatThenSavedDefaultThenBridge() {
        var host = PairedHost(hostId: "h", name: "n", hostKey: "k", endpoints: [])
        XCTAssertEqual(host.newChatCwd(explicit: nil, bridgeDefault: "/home/u"), "/home/u")
        XCTAssertEqual(host.newChatCwd(explicit: nil, bridgeDefault: nil), "")
        host.preferredCwd = "/srv/work"
        XCTAssertEqual(host.newChatCwd(explicit: nil, bridgeDefault: "/home/u"), "/srv/work")
        XCTAssertEqual(host.newChatCwd(explicit: "/tmp/once", bridgeDefault: "/home/u"), "/tmp/once")
        host.preferredCwd = nil
        XCTAssertEqual(host.newChatCwd(explicit: nil, bridgeDefault: "/home/u"), "/home/u")
    }

    func testConfigOptionsDecodeFlatAndGroupedChoices() throws {
        let raw: JSONValue = [
            ["id": "model", "name": "Model", "currentValue": "b", "options": [
                ["name": "Anthropic", "options": [["value": "a", "name": "A"], ["value": "b", "name": "B"]]],
                ["value": "c", "name": "C"],
            ]],
        ]
        let options = try raw.decode([ConfigOption].self)
        XCTAssertEqual(options[0].choices.map(\.value), ["a", "b", "c"])
        XCTAssertEqual(options[0].choices[0].group, "Anthropic")
        XCTAssertEqual(options[0].currentChoiceName, "B")
    }

    func testSessionStatusEventUpdatesTheListRow() throws {
        let event = BridgeEvent(name: "session.status", payload: ["sessionId": "s1", "running": true, "tokensPerSecond": 42.5])
        guard case let .sessionStatus(status)? = event else { return XCTFail("not a session.status event") }
        let row = SessionSummary(sessionId: "s1", cwd: "/tmp", title: "t", updatedAt: nil, running: false)
        let updated = row.with(status: status)
        XCTAssertEqual(updated.running, true)
        XCTAssertEqual(updated.tokensPerSecond, 42.5)
        XCTAssertEqual(updated.title, "t")
        let idle = BridgeEvent(name: "session.status", payload: ["sessionId": "s1", "running": false])
        guard case let .sessionStatus(stopped)? = idle else { return XCTFail("idle status without a rate must still decode") }
        XCTAssertNil(updated.with(status: stopped).tokensPerSecond)
        XCTAssertNil(BridgeEvent(name: "session.status", payload: ["running": true]))
    }

    func testModelSelectorSplitsOnlyAKnownThinkingSuffix() {
        let full = ModelSelector(raw: "oci-opencodex/anthropic/claude-opus-5-5:xhigh")
        XCTAssertEqual(full.model, "oci-opencodex/anthropic/claude-opus-5-5")
        XCTAssertEqual(full.thinking, "xhigh")
        XCTAssertEqual(full.raw, "oci-opencodex/anthropic/claude-opus-5-5:xhigh")
        // A colon inside the model id (ollama tags) is not an effort.
        let tagged = ModelSelector(raw: "ollama/qwen3:8b")
        XCTAssertEqual(tagged.model, "ollama/qwen3:8b")
        XCTAssertNil(tagged.thinking)
        XCTAssertEqual(ModelSelector(raw: "a/b:inherit").raw, "a/b")
        XCTAssertEqual(ModelSelector(model: "a/b", thinking: "inherit").raw, "a/b")
        XCTAssertEqual(ModelSelector(model: "a/b", thinking: "low").raw, "a/b:low")
    }

    func testModelRolesDecodeTheBridgeShape() throws {
        let json = #"{"roles":[{"id":"default","name":"기본","value":"p/m:high"},{"id":"critic","name":"Critic"}],"profile":"ox-luna"}"#
        let roles = try JSONDecoder().decode(ModelRoles.self, from: Data(json.utf8))
        XCTAssertEqual(roles.roles.first?.selector, ModelSelector(model: "p/m", thinking: "high"))
        XCTAssertNil(roles.roles.last?.selector)
        XCTAssertEqual(roles.profile, "ox-luna")
        let none = try JSONDecoder().decode(ModelRoles.self, from: Data(#"{"roles":[]}"#.utf8))
        XCTAssertNil(none.profile)
    }

    func testPromptBlocksMatchAcpShapes() {
        XCTAssertEqual(PromptBlock.image(data: Data([1, 2]), mimeType: "image/jpeg").json,
                       ["type": "image", "mimeType": "image/jpeg", "data": "AQI="])
        let link = PromptBlock.resourceLink(StoredUpload(uri: "file:///x/a.pdf", path: "/x/a.pdf", name: "a.pdf", mimeType: "application/pdf", size: 3))
        XCTAssertEqual(link.json["type"], "resource_link")
        XCTAssertEqual(link.json["size"]?.int, 3)
    }

    func testEphemeralModelsErrorsAndTranscriptUnrecoverable() throws {
        let supported = try JSONDecoder().decode(
            HostInfo.self,
            from: Data(#"{"hostName":"pve","defaultCwd":"/w","bridgeVersion":"0.1.7","ephemeralSessions":true}"#.utf8)
        )
        XCTAssertTrue(supported.supportsEphemeralSessions)
        let legacy = try JSONDecoder().decode(
            HostInfo.self,
            from: Data(#"{"hostName":"old","defaultCwd":"/w","bridgeVersion":"0.1.6"}"#.utf8)
        )
        XCTAssertFalse(legacy.supportsEphemeralSessions)

        let event = BridgeEvent(name: "session.status", payload: ["sessionId": "eph-1", "running": true, "ephemeral": true])
        guard case let .sessionStatus(status)? = event else { return XCTFail("expected sessionStatus") }
        XCTAssertTrue(status.isEphemeral)
        XCTAssertFalse(status.isUnrecoverable)

        let lostEvent = BridgeEvent(name: "session.status", payload: ["sessionId": "eph-1", "running": false, "ephemeral": true, "unrecoverable": true])
        guard case let .sessionStatus(lostStatus)? = lostEvent else { return XCTFail("expected lost sessionStatus") }
        XCTAssertTrue(lostStatus.isEphemeral)
        XCTAssertTrue(lostStatus.isUnrecoverable)
        XCTAssertFalse(lostStatus.running)

        XCTAssertTrue((BridgeError.remote(code: -32020, message: "", reason: "ephemeral_unsupported").errorDescription ?? "").contains("임시 세션"))
        XCTAssertTrue((BridgeError.remote(code: -32022, message: "", reason: "ephemeral_session_unrecoverable").errorDescription ?? "").contains("복구할 수 없습니다"))
        XCTAssertTrue((BridgeError.remote(code: -32020, message: "", reason: "ephemeral_operation_unsupported").errorDescription ?? "").contains("저장된 기록이 없어"))

        var normal = SessionTranscript()
        normal.apply(SequencedUpdate(seq: 1, update: ["sessionUpdate": "x_gjcm_agent_exit", "code": 1]))
        XCTAssertFalse(normal.ephemeralUnrecoverable)

        var ephExit = SessionTranscript()
        ephExit.apply(SequencedUpdate(seq: 1, update: ["sessionUpdate": "x_gjcm_agent_exit", "code": 1, "ephemeralUnrecoverable": true]))
        XCTAssertTrue(ephExit.ephemeralUnrecoverable)
        if case let .notice(msg)? = ephExit.items.last?.kind {
            XCTAssertTrue(msg.contains("복구할 수 없습니다"))
            XCTAssertFalse(msg.contains("다시 시작"))
        } else {
            XCTFail("expected notice")
        }

        var ephTurn = SessionTranscript()
        ephTurn.apply(SequencedUpdate(seq: 1, update: [
            "sessionUpdate": "x_gjcm_turn_end",
            "stopReason": "error",
            "code": "ephemeral_session_unrecoverable",
            "error": "gone",
        ]))
        XCTAssertTrue(ephTurn.ephemeralUnrecoverable)

        var midTurn = SessionTranscript()
        midTurn.markRunning()
        XCTAssertTrue(midTurn.running)
        midTurn.applyStatus(running: false)
        XCTAssertFalse(midTurn.running)
        XCTAssertEqual(midTurn.phase, "idle")
        midTurn.applyStatus(running: true)
        XCTAssertTrue(midTurn.running)
        midTurn.markEphemeralUnrecoverable()
        XCTAssertFalse(midTurn.running)
        XCTAssertTrue(midTurn.ephemeralUnrecoverable)
        midTurn.applyStatus(running: true)
        XCTAssertFalse(midTurn.running)
    }
}
