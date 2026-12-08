import { afterEach, describe, expect, test } from "bun:test";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { BridgeClient, BridgeClientError, fetchOfferWithCode } from "../src/client";
import { CPaceInitiator } from "../src/cpace";
import { encodeCode } from "../src/device-code";
import { generateKeyPair } from "../src/crypto";
import { AGENT_EXIT, foldBtwExchanges, PERMISSION_MODE_UPDATE, TURN_END, supportedConfigOptions } from "../src/hub";
import { parseOfferUrl, offerUrl } from "../src/offer";
import { rpcFailureLine } from "../src/server";
import { CHUNK_BYTES } from "../src/uploads";
import { FAKE_AGENT, startTestBridge } from "./helpers";

const running: Array<Awaited<ReturnType<typeof startTestBridge>>> = [];
afterEach(async () => {
	await Promise.all(running.splice(0).map(b => b.stop()));
});
async function useBridge(env: Record<string, string> = {}) {
	const bridge = await startTestBridge(undefined, undefined, env);
	running.push(bridge);
	return bridge;
}

const turnEnd = (sessionId: string) => (e: { ev: string; p: any }) =>
	e.ev === "session.update" && e.p.sessionId === sessionId && e.p.update.sessionUpdate === TURN_END;

describe("pairing and authentication", () => {
	test("offer URL round-trips", async () => {
		const bridge = await useBridge();
		const offer = await bridge.offer();
		expect(parseOfferUrl(offerUrl(offer))).toEqual(offer);
	});

	test("pairing enrolls the device once; reconnect works without the secret", async () => {
		const bridge = await useBridge();
		const { client, identity } = await bridge.pairedClient("내 아이폰");
		expect((await client.request("ping")).pong).toBeNumber();
		client.close();
		expect(bridge.state.devices().map(d => d.name)).toEqual(["내 아이폰"]);
		const again = await BridgeClient.connect(bridge.endpoint, identity);
		expect((await again.request("host.info")).agentInfo.name).toBe("fake-gjc");
		again.close();
	});

	test("a used or forged pairing secret is rejected", async () => {
		const bridge = await useBridge();
		const offer = await bridge.offer();
		const first = await BridgeClient.connect(bridge.endpoint, BridgeClient.identityFromOffer(offer), {
			pairing: { id: offer.pairingId, secret: offer.secret },
		});
		first.close();
		const reuse = BridgeClient.connect(bridge.endpoint, BridgeClient.identityFromOffer(offer), {
			pairing: { id: offer.pairingId, secret: offer.secret },
		});
		await expect(reuse).rejects.toMatchObject({ code: "pairing_invalid" });
		const o2 = await bridge.offer();
		const forged = BridgeClient.connect(bridge.endpoint, BridgeClient.identityFromOffer(o2), {
			pairing: { id: o2.pairingId, secret: Buffer.alloc(32).toString("base64url") },
		});
		await expect(forged).rejects.toMatchObject({ code: "pairing_invalid" });
		expect(bridge.state.devices()).toHaveLength(1);
		// A wrong proof does not burn the code: its owner can still pair with it, once.
		const owner = await BridgeClient.connect(bridge.endpoint, BridgeClient.identityFromOffer(o2), {
			pairing: { id: o2.pairingId, secret: o2.secret },
		});
		owner.close();
		expect(bridge.state.devices()).toHaveLength(2);
		const again = BridgeClient.connect(bridge.endpoint, BridgeClient.identityFromOffer(o2), {
			pairing: { id: o2.pairingId, secret: o2.secret },
		});
		await expect(again).rejects.toMatchObject({ code: "pairing_invalid" });
	});

	test("unknown devices are refused and wrong host keys never get a response", async () => {
		const bridge = await useBridge();
		const offer = await bridge.offer();
		await expect(BridgeClient.connect(bridge.endpoint, BridgeClient.identityFromOffer(offer))).rejects.toMatchObject({
			code: "unknown_device",
		});
		const { identity } = await bridge.pairedClient();
		const impostorView = { device: identity.device, hostKey: generateKeyPair().publicKey };
		const client = await BridgeClient.connect(bridge.endpoint, impostorView);
		const request = client.request("host.info");
		await expect(request).rejects.toBeInstanceOf(BridgeClientError);
		expect((await client.closed).reason).toBe("decrypt_failed");
	});

	test("a hello with an all-zero ephemeral key is refused and the bridge keeps serving", async () => {
		const bridge = await useBridge();
		const { identity } = await bridge.pairedClient("known phone");
		const zeroEphHello = (deviceKey: Uint8Array) =>
			new Promise<{ reply: any; code: number }>((resolve, reject) => {
				const ws = new WebSocket(bridge.endpoint);
				let reply: any;
				ws.onopen = () =>
					ws.send(
						JSON.stringify({
							t: "hello",
							v: 1,
							deviceKey: Buffer.from(deviceKey).toString("base64url"),
							eph: Buffer.alloc(32).toString("base64url"),
							nonce: crypto.randomBytes(16).toString("base64url"),
						}),
					);
				ws.onmessage = e => {
					reply = JSON.parse(String(e.data));
				};
				ws.onclose = e => resolve({ reply, code: e.code });
				ws.onerror = () => reject(new Error("websocket error"));
			});
		const known = await zeroEphHello(identity.device.publicKey);
		expect(known.reply).toMatchObject({ t: "error", code: "bad_hello" });
		expect(known.code).toBe(4401);
		const unknown = await zeroEphHello(generateKeyPair().publicKey);
		expect(unknown.reply).toMatchObject({ t: "error", code: "unknown_device" });
		// The same bridge process still completes a normal handshake.
		const again = await BridgeClient.connect(bridge.endpoint, identity);
		await expect(again.request("ping")).resolves.toHaveProperty("pong");
		again.close();
	});

	test("a hello that makes the handler throw closes that connection and the bridge keeps serving", async () => {
		const bridge = await useBridge();
		const { identity } = await bridge.pairedClient("known phone");
		// `String(proof)` throws on an object whose toString is not a function; nothing before the handshake guards it.
		const code = await new Promise<number>((resolve, reject) => {
			const ws = new WebSocket(bridge.endpoint);
			ws.onopen = () =>
				ws.send(
					JSON.stringify({
						t: "hello",
						v: 1,
						deviceKey: Buffer.from(generateKeyPair().publicKey).toString("base64url"),
						eph: Buffer.from(generateKeyPair().publicKey).toString("base64url"),
						nonce: crypto.randomBytes(16).toString("base64url"),
						pairing: { id: "x", proof: { toString: 1 } },
					}),
				);
			ws.onclose = e => resolve(e.code);
			ws.onerror = () => reject(new Error("websocket error"));
		});
		expect(code).toBe(1011);
		const again = await BridgeClient.connect(bridge.endpoint, identity);
		await expect(again.request("ping")).resolves.toHaveProperty("pong");
		again.close();
	});

	test("revoked devices are disconnected on their next frame", async () => {
		const bridge = await useBridge();
		const { client, identity } = await bridge.pairedClient("old phone");
		await client.request("ping");
		bridge.state.revokeDevice("old phone");
		await expect(client.request("ping")).rejects.toBeInstanceOf(BridgeClientError);
		expect((await client.closed).reason).toBe("device_revoked");
		await expect(BridgeClient.connect(bridge.endpoint, identity)).rejects.toMatchObject({ code: "unknown_device" });
	});
});

describe("device-code pairing (gjcm-code-v1, #128)", () => {
	/** A raw pake session that stops after `pake.reply` (holds the bridge's one in-flight slot until closed). */
	const openPake = (endpoint: string, code: string, message?: Record<string, unknown>) =>
		new Promise<{ ws: WebSocket; reply: any; cpace: CPaceInitiator }>((resolve, reject) => {
			const ws = new WebSocket(endpoint);
			const cpace = new CPaceInitiator(Buffer.from(code));
			ws.onopen = () =>
				ws.send(JSON.stringify(message ?? { t: "pake", v: 1, sid: cpace.sid.toString("base64url"), ya: cpace.ya.toString("base64url") }));
			ws.onmessage = e => resolve({ ws, reply: JSON.parse(String(e.data)), cpace });
			ws.onerror = () => reject(new Error("websocket error"));
		});
	const attemptsLeft = (home: string) =>
		JSON.parse(fs.readFileSync(path.join(home, "pairings.json"), "utf8")).find((r: any) => r.code)?.code.attemptsLeft;

	test("the code pairs the device, retires the QR, and reconnects work", async () => {
		const bridge = await useBridge();
		const { code, offer: qr } = await bridge.codeOffer();
		const { client, identity, offer } = await BridgeClient.pairWithCode(code, { dial: bridge.endpoint, name: "코드 폰" });
		expect((await client.request("ping")).pong).toBeNumber();
		client.close();
		expect(offer.pairingId).toBe(qr.pairingId);
		expect(offer.secret).not.toBe(qr.secret);
		expect(bridge.state.devices().map(d => d.name)).toEqual(["코드 폰"]);
		const again = await BridgeClient.connect(bridge.endpoint, identity);
		expect((await again.request("host.info")).agentInfo.name).toBe("fake-gjc");
		again.close();
		// The QR shown next to the code is spent too.
		await expect(
			BridgeClient.connect(bridge.endpoint, BridgeClient.identityFromOffer(qr), { pairing: { id: qr.pairingId, secret: qr.secret } }),
		).rejects.toMatchObject({ code: "pairing_invalid" });
		// The log tells what happened and never carries the code or a secret.
		const log = bridge.logText();
		expect(log).toContain("pake start left=4");
		expect(log).toContain("pake ok");
		for (const secret of [code, qr.secret, offer.secret]) expect(log).not.toContain(secret);
	});

	test("the QR first leaves the code expired", async () => {
		const bridge = await useBridge();
		const { code, offer: qr } = await bridge.codeOffer();
		const first = await BridgeClient.connect(bridge.endpoint, BridgeClient.identityFromOffer(qr), {
			pairing: { id: qr.pairingId, secret: qr.secret },
		});
		first.close();
		await expect(BridgeClient.pairWithCode(code, { dial: bridge.endpoint })).rejects.toMatchObject({ code: "code_expired" });
		expect(bridge.logText()).toContain("pake expired");
	});

	test("a newer pair retires the older code; its QR stays valid", async () => {
		const bridge = await useBridge();
		const older = await bridge.codeOffer(0x11111);
		const newer = await bridge.codeOffer(0x22222);
		// The bridge only knows its one active code, so the older one is simply wrong (and takes an attempt).
		await expect(BridgeClient.pairWithCode(older.code, { dial: bridge.endpoint })).rejects.toMatchObject({
			code: "code_wrong",
			data: { left: 4 },
		});
		const viaQr = await BridgeClient.connect(bridge.endpoint, BridgeClient.identityFromOffer(older.offer), {
			pairing: { id: older.offer.pairingId, secret: older.offer.secret },
		});
		viaQr.close();
		const viaCode = await BridgeClient.pairWithCode(newer.code, { dial: bridge.endpoint });
		viaCode.client.close();
		expect(bridge.state.devices()).toHaveLength(2);
	});

	test("wrong codes count down and lock the code after five", async () => {
		const bridge = await useBridge();
		const { code } = await bridge.codeOffer(0x33333);
		const wrong = (secret: number) => BridgeClient.pairWithCode(encodeCode({ ip: "100.100.1.2", port: 7787 }, secret), { dial: bridge.endpoint });
		for (const left of [4, 3, 2, 1]) {
			const error = await wrong(left).catch(e => e);
			expect(error).toMatchObject({ code: "code_wrong", data: { left } });
			// Kept in pairings.json, so a serve restart does not refill the attempts.
			expect(attemptsLeft(bridge.home)).toBe(left);
		}
		await expect(wrong(5)).rejects.toMatchObject({ code: "code_locked" });
		await expect(BridgeClient.pairWithCode(code, { dial: bridge.endpoint })).rejects.toMatchObject({ code: "code_expired" });
		expect(bridge.state.devices()).toHaveLength(0);
		expect(bridge.logText()).toContain("pake wrong left=1");
		expect(bridge.logText()).toContain("pake locked");
	});

	test("the right code on the last attempt still pairs", async () => {
		const bridge = await useBridge();
		const { code } = await bridge.codeOffer(0x44444);
		for (let i = 1; i <= 4; i++)
			await expect(
				BridgeClient.pairWithCode(encodeCode({ ip: "100.100.1.2", port: 7787 }, i), { dial: bridge.endpoint }),
			).rejects.toMatchObject({ code: "code_wrong" });
		const { client } = await BridgeClient.pairWithCode(code, { dial: bridge.endpoint });
		client.close();
		expect(bridge.state.devices()).toHaveLength(1);
	});

	test("pake.ok without the hello registers nothing and spends the code (key-change cancel)", async () => {
		const bridge = await useBridge();
		const { code } = await bridge.codeOffer();
		const offer = await fetchOfferWithCode(bridge.endpoint, code);
		expect(bridge.state.devices()).toHaveLength(0);
		await expect(fetchOfferWithCode(bridge.endpoint, code)).rejects.toMatchObject({ code: "code_expired" });
		// Retrying the hello from memory still works while the pairing lives.
		const client = await BridgeClient.connect(bridge.endpoint, BridgeClient.identityFromOffer(offer), {
			pairing: { id: offer.pairingId, secret: offer.secret },
		});
		client.close();
		expect(bridge.state.devices()).toHaveLength(1);
	});

	test("an expired code is reported as expired", async () => {
		const bridge = await useBridge();
		const { code } = await bridge.codeOffer();
		const file = path.join(bridge.home, "pairings.json");
		const rows = JSON.parse(fs.readFileSync(file, "utf8"));
		rows[0].expiresAt = new Date(Date.now() - 1000).toISOString();
		fs.writeFileSync(file, JSON.stringify(rows));
		await expect(BridgeClient.pairWithCode(code, { dial: bridge.endpoint })).rejects.toMatchObject({ code: "code_expired" });
	});

	test("one code session at a time: a second gets code_busy without spending an attempt", async () => {
		const bridge = await useBridge();
		const { code } = await bridge.codeOffer();
		const held = await openPake(bridge.endpoint, code);
		expect(held.reply).toMatchObject({ t: "pake.reply", left: 4 });
		await expect(BridgeClient.pairWithCode(code, { dial: bridge.endpoint })).rejects.toMatchObject({ code: "code_busy" });
		expect(attemptsLeft(bridge.home)).toBe(4);
		held.ws.close();
		await Bun.sleep(100);
		// A session that starts the moment `code_wrong` arrives gets its reply, not `code_busy`. fail() frees the slot
		// with the answer; Bun also runs the close handler inside ws.close, so this pins the behaviour rather than
		// catching a missing endPake.
		const wrong = await openPake(bridge.endpoint, encodeCode({ ip: "100.100.1.2", port: 7787 }, 1));
		const next = new WebSocket(bridge.endpoint);
		await new Promise(resolve => {
			next.onopen = resolve;
		});
		const nextReply = new Promise<any>(resolve => {
			next.onmessage = e => resolve(JSON.parse(String(e.data)));
		});
		const retype = new CPaceInitiator(Buffer.from(code));
		const wrongAnswer = new Promise<any>(resolve => {
			wrong.ws.onmessage = e => {
				next.send(JSON.stringify({ t: "pake", v: 1, sid: retype.sid.toString("base64url"), ya: retype.ya.toString("base64url") }));
				resolve(JSON.parse(String(e.data)));
			};
		});
		const wrongSession = wrong.cpace.finish(Buffer.from(wrong.reply.yb, "base64url"))!;
		wrong.ws.send(JSON.stringify({ t: "pake.confirm", ta: wrongSession.ta.toString("base64url") }));
		expect(await wrongAnswer).toMatchObject({ t: "error", code: "code_wrong", left: 3 });
		expect(await nextReply).toMatchObject({ t: "pake.reply", left: 2 });
		next.close();
		await Bun.sleep(100);
		const { client } = await BridgeClient.pairWithCode(code, { dial: bridge.endpoint });
		client.close();
	});

	test("malformed pake messages get bad_pake; a low-order point spends the attempt", async () => {
		const bridge = await useBridge();
		const { code } = await bridge.codeOffer();
		const short = await openPake(bridge.endpoint, code, { t: "pake", v: 1, sid: "AAAA", ya: Buffer.alloc(32, 9).toString("base64url") });
		expect(short.reply).toMatchObject({ t: "error", code: "bad_pake" });
		expect(attemptsLeft(bridge.home)).toBe(5);
		const zero = await openPake(bridge.endpoint, code, {
			t: "pake",
			v: 1,
			sid: Buffer.alloc(16, 1).toString("base64url"),
			ya: Buffer.alloc(32).toString("base64url"),
		});
		expect(zero.reply).toMatchObject({ t: "error", code: "bad_pake" });
		expect(attemptsLeft(bridge.home)).toBe(4);
		// A binary frame in the middle of a session.
		const held = await openPake(bridge.endpoint, code);
		const closed = new Promise<any>(resolve => {
			held.ws.onmessage = e => resolve(JSON.parse(String(e.data)));
		});
		held.ws.send(new Uint8Array([1, 2, 3]));
		expect(await closed).toMatchObject({ t: "error", code: "bad_pake" });
	});

	test("a new pair while a code session is open leaves that session expired", async () => {
		const bridge = await useBridge();
		const { code } = await bridge.codeOffer(0x55555);
		const held = await openPake(bridge.endpoint, code);
		expect(held.reply).toMatchObject({ t: "pake.reply", left: 4 });
		await bridge.codeOffer(0x66666);
		const session = held.cpace.finish(Buffer.from(held.reply.yb, "base64url"))!;
		const answer = new Promise<any>(resolve => {
			held.ws.onmessage = e => resolve(JSON.parse(String(e.data)));
		});
		held.ws.send(JSON.stringify({ t: "pake.confirm", ta: session.ta.toString("base64url") }));
		expect(await answer).toMatchObject({ t: "error", code: "code_expired" });
		expect(bridge.state.devices()).toHaveLength(0);
	});

	test("a serve restart keeps the attempts left", async () => {
		const first = await useBridge();
		const { code } = await first.codeOffer(0x77777);
		const wrong = encodeCode({ ip: "100.100.1.2", port: 7787 }, 7);
		for (const left of [4, 3])
			await expect(BridgeClient.pairWithCode(wrong, { dial: first.endpoint })).rejects.toMatchObject({ data: { left } });
		await first.halt();
		// The second bridge owns the home now (its stop removes it); the first must not remove it under it.
		running.splice(running.indexOf(first), 1);
		const second = await useBridge({ GJCM_HOME: first.home });
		await expect(BridgeClient.pairWithCode(wrong, { dial: second.endpoint })).rejects.toMatchObject({ code: "code_wrong", data: { left: 2 } });
		const { client } = await BridgeClient.pairWithCode(code, { dial: second.endpoint });
		client.close();
		expect(second.state.devices()).toHaveLength(1);
	});

	test("a pairings.lock held by another process makes serve answer busy, spending nothing", async () => {
		const bridge = await useBridge();
		const { code, offer: qr } = await bridge.codeOffer();
		const lock = path.join(bridge.home, "pairings.lock");
		fs.writeFileSync(lock, "another pair\n");
		await expect(BridgeClient.pairWithCode(code, { dial: bridge.endpoint })).rejects.toMatchObject({ code: "code_busy" });
		await expect(
			BridgeClient.connect(bridge.endpoint, BridgeClient.identityFromOffer(qr), { pairing: { id: qr.pairingId, secret: qr.secret } }),
		).rejects.toMatchObject({ code: "pairing_busy" });
		expect(bridge.logText()).toContain("pake busy (pairings locked)");
		fs.rmSync(lock);
		expect(attemptsLeft(bridge.home)).toBe(5);
		const { client } = await BridgeClient.pairWithCode(code, { dial: bridge.endpoint });
		client.close();
		expect(bridge.state.devices()).toHaveLength(1);
	});

	test("the hello path is unchanged for a pake-unaware app (hello v1)", async () => {
		const bridge = await useBridge();
		await bridge.codeOffer();
		const { client } = await bridge.pairedClient("1.0.6 앱");
		expect((await client.request("ping")).pong).toBeNumber();
		client.close();
	});
});

describe("revocation of an attached device", () => {
	test("a revoked device that sends nothing is closed and stops receiving; another device still does", async () => {
		const bridge = await useBridge();
		const { client: lost } = await bridge.pairedClient("lost phone");
		const { client: kept } = await bridge.pairedClient("kept phone");
		await lost.request("ping");
		await kept.request("ping");
		bridge.state.revokeDevice("lost phone");
		const sid = (await kept.request("session.new", {})).sessionId;
		await kept.request("session.prompt", { sessionId: sid, prompt: [{ type: "text", text: "tool" }] });
		await kept.waitFor(e => e.ev === "permission.request");
		expect((await lost.closed).reason).toBe("device_revoked");
		expect(lost.events.some(e => e.ev === "permission.request")).toBe(false);
		expect(bridge.state.devices().map(d => d.name)).toEqual(["kept phone"]);
	});

	test("an unreadable device list closes the connection it was checked for and the bridge keeps serving", async () => {
		const bridge = await useBridge();
		const { client } = await bridge.pairedClient("phone");
		const sid = (await client.request("session.new", {})).sessionId;
		const devicesFile = path.join(bridge.state.home, "devices.json");
		const saved = fs.readFileSync(devicesFile, "utf8");
		// A running turn makes the bridge send on its own (the status tick), with no frame from the phone in between.
		void client.request("session.prompt", { sessionId: sid, prompt: [{ type: "text", text: "slow" }] }).catch(() => {});
		await client.waitFor(e => e.ev === "session.update" && JSON.stringify(e.p).includes("one"));
		fs.writeFileSync(devicesFile, "{");
		expect((await client.closed).reason).toBe("internal_error");
		fs.writeFileSync(devicesFile, saved);
		const { client: next } = await bridge.pairedClient("next phone");
		expect(await next.request("ping")).toBeDefined();
	});
});

describe("gjc ACP process failures", () => {
	test("a gjc that dies before answering initialize reports its exit code and stderr", async () => {
		const dying = [
			process.execPath,
			"-e",
			"console.error('starting'); console.error('\\x1b[31mError: No models available.\\x1b[39m'); process.exit(3)",
		];
		const bridge = await startTestBridge(dying);
		running.push(bridge);
		const { client } = await bridge.pairedClient();
		const failure = await client.request("host.info").catch(error => error);
		expect(failure).toBeInstanceOf(BridgeClientError);
		expect(failure.code).toBe(-32000);
		expect(failure.message).toBe("gjc ACP process exited (code 3): starting | Error: No models available.");
	});

	test("a failed rpc log line names gjc's error kind but never its free-text details", () => {
		const data = { code: "prompt_failed", details: "model rejected: <the user's prompt text>" };
		expect(rpcFailureLine("session.new", -32603, 2552, "Internal error", data)).toBe(
			"rpc session.new failed -32603 (prompt_failed) 2552ms: Internal error",
		);
		// A code that is not a plain identifier is free text too.
		expect(rpcFailureLine("session.new", -32603, 1, "Internal error", { code: "see: my secret prompt" })).toBe(
			"rpc session.new failed -32603 1ms: Internal error",
		);
		expect(rpcFailureLine("host.info", -32000, 5, "gjc ACP process exited", undefined)).toBe(
			"rpc host.info failed -32000 5ms: gjc ACP process exited",
		);
	});
});

describe("sessions over the bridge", () => {
	test("new session, prompt with permission approval, streamed updates, turn end", async () => {
		const bridge = await useBridge();
		const { client } = await bridge.pairedClient();
		const opened = await client.request("session.new", { cwd: "/tmp" });
		expect(opened.configOptions.map((c: any) => c.id)).toEqual(["model", "thinking"]);
		const sid = opened.sessionId;
		const accepted = await client.request("session.prompt", { sessionId: sid, prompt: [{ type: "text", text: "run a tool" }] });
		expect(accepted).toEqual({ accepted: true, turnId: expect.any(String) });
		const perm = await client.waitFor(e => e.ev === "permission.request");
		expect(perm.p.sessionId).toBe(sid);
		expect(perm.p.options.map((o: any) => o.optionId)).toEqual(["allow_once", "reject_once"]);
		await expect(client.request("permission.respond", { requestId: perm.p.requestId, optionId: "nope" })).rejects.toBeInstanceOf(BridgeClientError);
		expect(await client.request("permission.respond", { requestId: perm.p.requestId, optionId: "allow_once" })).toEqual({ ok: true });
		const end = await client.waitFor(turnEnd(sid));
		expect(end.p.update.stopReason).toBe("end_turn");
		expect(end.p.update.turnId).toBe(accepted.turnId);
		// gjc emits session_info_update right after the session/new reply, so it may land in the
		// snapshot or arrive live; the phone merges both by seq, so check the union.
		const live = client.events.filter(e => e.ev === "session.update").map(e => e.p);
		const all = [...opened.updates, ...live];
		const seqs = all.map((u: any) => u.seq);
		expect(seqs).toEqual(Array.from({ length: seqs.length }, (_, i) => i + 1));
		const kinds = all.map((u: any) => u.update.sessionUpdate).filter((k: string) => k !== "session_info_update");
		expect(kinds).toEqual(["user_message_chunk", "tool_call", "tool_call_update", "agent_message_chunk", "agent_message_chunk", TURN_END]);
		expect(client.events.some(e => e.ev === "permission.resolved")).toBe(true);
	});

	test("malformed ACP lines are dropped and the turn after them still completes", async () => {
		const bridge = await useBridge();
		const { client } = await bridge.pairedClient();
		const sid = (await client.request("session.new", {})).sessionId;
		await client.request("session.prompt", { sessionId: sid, prompt: [{ type: "text", text: "malformed" }] });
		const end = await client.waitFor(turnEnd(sid));
		expect(end.p.update.stopReason).toBe("end_turn");
		expect((await client.request("ping")).pong).toBeNumber();
		expect(client.events.some(e => e.ev === "session.update" && e.p.update.sessionUpdate === "agent_message_chunk")).toBe(true);
	});

	test("reconnecting with afterSeq gets only the missed updates; pending permission is re-offered", async () => {
		const bridge = await useBridge();
		const { client, identity } = await bridge.pairedClient();
		const sid = (await client.request("session.new", {})).sessionId;
		await client.request("session.prompt", { sessionId: sid, prompt: [{ type: "text", text: "hello" }] });
		await client.waitFor(turnEnd(sid));
		const lastSeq = Math.max(...client.events.filter(e => e.ev === "session.update").map(e => e.p.seq));
		client.close();

		const second = await BridgeClient.connect(bridge.endpoint, identity);
		const resumed = await second.request("session.open", { sessionId: sid, afterSeq: lastSeq });
		expect(resumed.reset).toBe(false);
		expect(resumed.updates).toEqual([]);
		await second.request("session.prompt", { sessionId: sid, prompt: [{ type: "text", text: "tool please" }] });
		await second.waitFor(e => e.ev === "permission.request");
		second.close();

		const third = await BridgeClient.connect(bridge.endpoint, identity);
		// A phone that reconnects without opening the chat (widget refresh) still learns what is waiting.
		const pending = await third.request("permission.list", {});
		expect(pending.requests.map((r: any) => r.sessionId)).toEqual([sid]);
		const snap = await third.request("session.open", { sessionId: sid, afterSeq: lastSeq });
		expect(snap.running).toBe(true);
		expect(snap.permissions).toHaveLength(1);
		expect(snap.updates[0].seq).toBe(lastSeq + 1);
		await third.request("permission.respond", { requestId: snap.permissions[0].requestId, optionId: "reject_once" });
		const end = await third.waitFor(turnEnd(sid));
		expect(end.p.update.stopReason).toBe("cancelled");
		const fresh = await third.request("session.open", { sessionId: sid, afterSeq: 0 });
		expect(fresh.reset).toBe(true);
		expect(fresh.updates[0].seq).toBe(1);
	});

	test("a second turn is refused while one is running; cancel resolves the parked permission", async () => {
		const bridge = await useBridge();
		const { client } = await bridge.pairedClient();
		const sid = (await client.request("session.new", {})).sessionId;
		await client.request("session.prompt", { sessionId: sid, prompt: [{ type: "text", text: "tool" }] });
		await client.waitFor(e => e.ev === "permission.request");
		await expect(client.request("session.prompt", { sessionId: sid, prompt: [{ type: "text", text: "x" }] })).rejects.toMatchObject({ code: -32003 });
		await client.request("session.cancel", { sessionId: sid });
		expect((await client.waitFor(turnEnd(sid))).p.update.stopReason).toBe("cancelled");
	});

	test("a prompt over gjc's frame limit is refused in Korean before a turn starts", async () => {
		const bridge = await useBridge();
		const { client } = await bridge.pairedClient();
		const sid = (await client.request("session.new", {})).sessionId;
		const photo = { type: "image", mimeType: "image/jpeg", data: "A".repeat(256 * 1024) };
		const refused = await client.request("session.prompt", { sessionId: sid, prompt: [{ type: "text", text: "봐" }, photo] }).catch(e => e);
		expect(refused).toMatchObject({ code: -32602, data: { code: "prompt_too_large", limit: 256 * 1024 - 1024 } });
		expect(refused.message).toContain("256KiB");
		expect(refused.message).toContain("글 1KiB");
		// Nothing started: the next prompt is a turn of its own, not refused as "already running".
		const fits = { ...photo, data: "A".repeat(240_000) };
		await client.request("session.prompt", { sessionId: sid, prompt: [{ type: "text", text: "봐" }, fits] });
		expect((await client.waitFor(turnEnd(sid))).p.update.stopReason).toBe("end_turn");
	});

	test("the replay buffer counts the UTF-8 bytes a snapshot sends, so Korean text cannot swell it past its cap", async () => {
		const cap = 4000;
		const bridge = await useBridge({ GJCM_TEST_MAX_BUFFERED_BYTES: String(cap) });
		const { client } = await bridge.pairedClient();
		const sid = (await client.request("session.new", {})).sessionId;
		// 1000 Hangul syllables: 1000 UTF-16 units, 3000 UTF-8 bytes.
		for (const word of ["가", "나"]) {
			await client.request("session.prompt", { sessionId: sid, prompt: [{ type: "text", text: word.repeat(1000) }] });
			await client.waitFor(e => turnEnd(sid)(e) && client.events.filter(turnEnd(sid)).length === (word === "가" ? 1 : 2));
		}
		const snap = await client.request("session.open", { sessionId: sid, afterSeq: 0 });
		const sent = snap.updates.reduce((sum: number, u: any) => sum + Buffer.byteLength(JSON.stringify(u.update)), 0);
		expect(sent).toBeLessThanOrEqual(cap);
		const said = snap.updates.map((u: any) => u.update.content?.text).filter((t: unknown) => typeof t === "string" && t.length === 1000);
		expect(said).toEqual(["나".repeat(1000)]);
	});

	test("an answer over the frame limit is an error the phone can show, not a frame that drops its connection", async () => {
		// The buffer limit is raised here so that one update over the frame limit stays in the buffer: then neither the
		// live event nor a snapshot holding it fits a frame.
		const bridge = await useBridge({ GJCM_TEST_MAX_BUFFERED_BYTES: String(64 * 1024 * 1024) });
		const { client } = await bridge.pairedClient();
		const sid = (await client.request("session.new", {})).sessionId;
		await client.request("session.prompt", { sessionId: sid, prompt: [{ type: "text", text: "huge" }] });
		expect((await client.waitFor(turnEnd(sid), 20_000)).p.update.stopReason).toBe("end_turn");
		expect(client.events.some(e => e.ev === "session.update" && (e.p.update.content?.text?.length ?? 0) > 1024 * 1024)).toBe(false);
		const refused = await client.request("session.open", { sessionId: sid, afterSeq: 0 }).catch((e: any) => e);
		expect(refused.code).toBe(-32030);
		expect(refused.data).toMatchObject({ code: "response_too_large", limit: 32 * 1024 * 1024 });
		expect(refused.data.bytes).toBeGreaterThan(33 * 1024 * 1024);
		expect(refused.message).toContain("폰으로 보낼 수 없습니다");
		// Still connected: the next call is answered on the same connection.
		expect((await client.request("session.list", {})).sessions.map((s: any) => s.sessionId)).toContain(sid);
	}, 30_000);

	test("session.open on a session not loaded in this process replays history via session/load", async () => {
		const bridge = await useBridge();
		const { client } = await bridge.pairedClient();
		const sid = (await client.request("session.new", {})).sessionId;
		await client.request("session.prompt", { sessionId: sid, prompt: [{ type: "text", text: "기억해" }] });
		await client.waitFor(turnEnd(sid));
		const listed = await client.request("session.list", {});
		expect(listed.sessions.map((s: any) => s.sessionId)).toContain(sid);
		// The agent dies mid-turn: the turn ends with an error, and the next open must reload
		// history from gjc's own session store instead of serving the dead process's buffer.
		await client.request("session.prompt", { sessionId: sid, prompt: [{ type: "text", text: "crash" }] });
		const died = await client.waitFor(e => turnEnd(sid)(e) && e.p.update.stopReason === "error");
		expect(client.events.some(e => e.ev === "session.update" && e.p.update.sessionUpdate === AGENT_EXIT)).toBe(true);
		expect(died.p.update.error).toContain("exited");
		const reopened = await client.request("session.open", { sessionId: sid, afterSeq: 3 });
		expect(reopened.reset).toBe(true);
		expect(reopened.updates.map((u: any) => u.update.content?.text)).toEqual(["기억해", "crash"]);
	});

	test("a reopen after an ACP restart does not replay the history onto another phone showing the chat", async () => {
		const bridge = await useBridge();
		const { client: a } = await bridge.pairedClient("phone-a");
		const { client: b } = await bridge.pairedClient("phone-b");
		const sid = (await a.request("session.new", {})).sessionId;
		await b.request("session.open", { sessionId: sid });
		await a.request("session.prompt", { sessionId: sid, prompt: [{ type: "text", text: "기억해" }] });
		await b.waitFor(turnEnd(sid));
		const texts = (c: typeof a) => c.events.filter(e => e.ev === "session.update" && e.p.sessionId === sid && e.p.update.sessionUpdate === "user_message_chunk").map(e => e.p.update.content?.text);
		expect(texts(b)).toEqual(["기억해"]);
		const seenByB = b.events.length;
		bridge.hangup();
		await Bun.sleep(200);
		expect((await a.request("session.setConfig", { sessionId: sid, configId: "model", value: "fake/model-b" }).catch((e: any) => e)).code).toBe(-32002);
		const reopened = await a.request("session.open", { sessionId: sid });
		// Control: the phone that reopened gets the replay as its snapshot.
		expect(reopened.reset).toBe(true);
		expect(reopened.updates.map((u: any) => u.update.content?.text)).toContain("기억해");
		await Bun.sleep(200);
		// The other phone got no replay as live updates, so its chat shows the message once.
		expect(b.events.slice(seenByB).some(e => e.ev === "session.update" && e.p.sessionId === sid)).toBe(false);
		expect(texts(b)).toEqual(["기억해"]);
		// Live news after the reload still reaches it, with a seq past the replay.
		await a.request("session.prompt", { sessionId: sid, prompt: [{ type: "text", text: "다시" }] });
		await b.waitFor(e => turnEnd(sid)(e) && e.p.seq > reopened.seq);
		const live = b.events.filter(e => e.ev === "session.update" && e.p.sessionId === sid && e.p.update.sessionUpdate === "user_message_chunk").at(-1)!;
		expect(live.p.update.content.text).toBe("다시");
		expect(live.p.seq).toBeGreaterThan(reopened.seq);
		expect(texts(b)).toEqual(["기억해", "다시"]);
		// Its next open, with the last seq it really saw, is a full snapshot once, because live updates hid the gap.
		const lastSeen = b.events.filter(e => e.ev === "session.update" && e.p.sessionId === sid).at(-1)!.p.seq;
		const next = await b.request("session.open", { sessionId: sid, afterSeq: lastSeen });
		expect(next.reset).toBe(true);
		expect(next.updates.map((u: any) => u.update.content?.text)).toContain("기억해");
		expect((await b.request("session.open", { sessionId: sid, afterSeq: next.seq })).reset).toBe(false);
	});

	test("a turn that ends while another phone's reopen reloads the session still ends on the phone that showed the chat", async () => {
		const bridge = await useBridge({ FAKE_LOAD_SETTLES_PROMPT: "1" });
		const { client: a } = await bridge.pairedClient("phone-a");
		const { client: b } = await bridge.pairedClient("phone-b");
		const sid = (await a.request("session.new", {})).sessionId;
		await b.request("session.open", { sessionId: sid });
		await a.request("session.prompt", { sessionId: sid, prompt: [{ type: "text", text: "slow" }] });
		await b.waitFor(e => e.ev === "session.update" && e.p.sessionId === sid && e.p.update._meta?.gjcPhase === "working");
		// The attachment goes stale with the prompt still unsettled; the reopen reloads, and the prompt ends inside that load.
		expect((await a.request("sdk.query", { sessionId: sid, op: "usage.get" }).catch((e: any) => e)).code).toBe(-32002);
		await a.request("session.open", { sessionId: sid });
		const ended = await b.waitFor(turnEnd(sid), 5000);
		expect(ended.p.update.stopReason).toBe("cancelled");
		// The replay of the load itself stayed away from it.
		expect(b.events.filter(e => e.ev === "session.update" && e.p.update.sessionUpdate === "user_message_chunk")).toHaveLength(1);
	});

	test("config changes go through session/set_config_option", async () => {
		const bridge = await useBridge();
		const { client } = await bridge.pairedClient();
		const sid = (await client.request("session.new", {})).sessionId;
		const res = await client.request("session.setConfig", { sessionId: sid, configId: "model", value: "fake/model-b" });
		expect(res.configOptions.find((c: any) => c.id === "model").currentValue).toBe("fake/model-b");
	});

	test("an effort change uses gjc's thinking.set, not the catalog-rebuilding set_config_option, and tells every client", async () => {
		const bridge = await useBridge();
		const { client } = await bridge.pairedClient();
		const sid = (await client.request("session.new", {})).sessionId;
		const started = Date.now();
		const res = await client.request("session.setConfig", { sessionId: sid, configId: "thinking", value: "high" });
		expect(Date.now() - started).toBeLessThan(1000);
		expect(res.configOptions.find((c: any) => c.id === "thinking").currentValue).toBe("high");
		const update = await client.waitFor(e => e.ev === "session.update" && e.p.update.sessionUpdate === "config_option_update");
		expect(update.p.update.configOptions.find((c: any) => c.id === "thinking").currentValue).toBe("high");
		const bad = await client.request("session.setConfig", { sessionId: sid, configId: "thinking", value: "ultra" }).catch((e: any) => e);
		expect(bad.code).toBe(-32602);
	});

	test("permission mode: allow skips the prompt, deny rejects, and the mode survives an ACP restart", async () => {
		const bridge = await useBridge();
		const { client } = await bridge.pairedClient();
		const opened = await client.request("session.new", {});
		const sid = opened.sessionId;
		expect(opened.permissionMode).toBe("prompt");
		const bad = await client.request("session.setPermissionMode", { sessionId: sid, mode: "yolo" }).catch((e: any) => e);
		expect(bad.code).toBe(-32602);
		// Not a raw passthrough any more: the bridge must see every change to reapply it after a reload.
		const raw = await client.request("sdk.control", { sessionId: sid, op: "permission_mode.set", input: { mode: "allow" } }).catch((e: any) => e);
		expect(raw.code).toBe(-32601);

		expect(await client.request("session.setPermissionMode", { sessionId: sid, mode: "allow" })).toEqual({ mode: "allow" });
		const changed = await client.waitFor(e => e.ev === "session.update" && e.p.update.sessionUpdate === PERMISSION_MODE_UPDATE);
		expect(changed.p.update.mode).toBe("allow");
		await client.request("session.prompt", { sessionId: sid, prompt: [{ type: "text", text: "tool" }] });
		expect((await client.waitFor(turnEnd(sid))).p.update.stopReason).toBe("end_turn");
		expect(client.events.some(e => e.ev === "permission.request")).toBe(false);

		// gjc resets the mode on every attachment; after the ACP process dies the reload must reapply it.
		await client.request("session.prompt", { sessionId: sid, prompt: [{ type: "text", text: "crash" }] });
		await client.waitFor(e => turnEnd(sid)(e) && e.p.update.stopReason === "error");
		const reopened = await client.request("session.open", { sessionId: sid, afterSeq: 0 });
		expect(reopened.permissionMode).toBe("allow");
		client.events.length = 0;
		await client.request("session.prompt", { sessionId: sid, prompt: [{ type: "text", text: "tool" }] });
		expect((await client.waitFor(turnEnd(sid))).p.update.stopReason).toBe("end_turn");
		expect(client.events.some(e => e.ev === "permission.request")).toBe(false);

		await client.request("session.setPermissionMode", { sessionId: sid, mode: "deny" });
		client.events.length = 0;
		await client.request("session.prompt", { sessionId: sid, prompt: [{ type: "text", text: "tool" }] });
		expect((await client.waitFor(turnEnd(sid))).p.update.stopReason).toBe("cancelled");
		expect(client.events.some(e => e.ev === "permission.request")).toBe(false);
	});

	test("switching to allow settles a prompt that is already waiting", async () => {
		const bridge = await useBridge();
		const { client } = await bridge.pairedClient();
		const sid = (await client.request("session.new", {})).sessionId;
		await client.request("session.prompt", { sessionId: sid, prompt: [{ type: "text", text: "tool" }] });
		await client.waitFor(e => e.ev === "permission.request");
		await client.request("session.setPermissionMode", { sessionId: sid, mode: "allow" });
		expect((await client.waitFor(turnEnd(sid))).p.update.stopReason).toBe("end_turn");
		expect(client.events.some(e => e.ev === "permission.resolved")).toBe(true);
	});

	test("a config change after an ACP restart asks the phone to reopen instead of failing with Unknown session", async () => {
		const bridge = await useBridge();
		const { client } = await bridge.pairedClient();
		const sid = (await client.request("session.new", {})).sessionId;
		const before = (await client.request("host.info", {})).agentInfo.version;
		bridge.hangup();
		await Bun.sleep(200);
		expect((await client.request("host.info", {})).agentInfo.version).not.toBe(before);
		const stale = await client.request("session.setConfig", { sessionId: sid, configId: "model", value: "fake/model-b" }).catch((e: any) => e);
		expect(stale.code).toBe(-32002);
		await client.request("session.open", { sessionId: sid });
		const res = await client.request("session.setConfig", { sessionId: sid, configId: "model", value: "fake/model-b" });
		expect(res.configOptions.find((c: any) => c.id === "model").currentValue).toBe("fake/model-b");
	});

	test("per-role models are read from config.yml and written through gjc's config.patch", async () => {
		const bridge = await useBridge();
		const { client } = await bridge.pairedClient();
		const configFile = path.join(bridge.home, "agent", "config.yml");
		fs.mkdirSync(path.dirname(configFile), { recursive: true });
		fs.writeFileSync(
			configFile,
			"modelRoles:\n  default: fake/model-a:medium\ntask:\n  agentModelOverrides:\n    executor: fake/model-b:high\n    critic: fake/model-a:xhigh\ntheme:\n  dark: x\n",
		);
		const read = await client.request("model.roles", {});
		expect(read.roles.map((r: any) => [r.id, r.value ?? null])).toEqual([
			["default", "fake/model-a:medium"],
			["executor", "fake/model-b:high"],
			["architect", null],
			["planner", null],
			["critic", "fake/model-a:xhigh"],
		]);
		const sid = (await client.request("session.new", {})).sessionId;
		const set = await client.request("model.setRole", { sessionId: sid, role: "planner", value: "fake/model-b:low" });
		expect(set.roles.find((r: any) => r.id === "planner").value).toBe("fake/model-b:low");
		await client.request("model.setRole", { sessionId: sid, role: "executor", value: null });
		const written = Bun.YAML.parse(fs.readFileSync(configFile, "utf8")) as any;
		// Other roles and unrelated settings survive; the cleared role falls back to gjc's default.
		expect(written.task.agentModelOverrides).toEqual({ critic: "fake/model-a:xhigh", planner: "fake/model-b:low" });
		expect(written.modelRoles).toEqual({ default: "fake/model-a:medium" });
		expect(written.theme).toEqual({ dark: "x" });

		const bad = await client.request("model.setRole", { sessionId: sid, role: "image", value: "fake/model-a" }).catch((e: any) => e);
		expect(bad.code).toBe(-32602);
		const junk = await client.request("model.setRole", { sessionId: sid, role: "critic", value: "x; rm -rf /" }).catch((e: any) => e);
		expect(junk.code).toBe(-32602);
		// The generic passthrough still refuses config.patch from the phone.
		const raw = await client.request("sdk.control", { sessionId: sid, op: "config.patch", input: { patch: {} } }).catch((e: any) => e);
		expect(raw.code).toBe(-32601);

		fs.appendFileSync(configFile, "modelProfile:\n  default: ox-luna\n");
		expect((await client.request("model.roles", {})).profile).toBe("ox-luna");
		const shadowed = await client.request("model.setRole", { sessionId: sid, role: "critic", value: "fake/model-b" }).catch((e: any) => e);
		expect(shadowed.code).toBe(-32020);
		expect(shadowed.message).toContain("ox-luna");
	});

	test("a role change while the open session is busy rides on an idle session, or fails fast when all are busy", async () => {
		const bridge = await useBridge();
		const { client } = await bridge.pairedClient();
		const configFile = path.join(bridge.home, "agent", "config.yml");
		const busy = (await client.request("session.new", {})).sessionId;
		const idle = (await client.request("session.new", {})).sessionId;
		await client.request("session.prompt", { sessionId: busy, prompt: [{ type: "text", text: "slow" }] });
		await client.waitFor(e => e.ev === "session.status" && e.p.sessionId === busy && e.p.running);

		const set = await client.request("model.setRole", { sessionId: busy, role: "planner", value: "fake/model-b:low" });
		expect(set.roles.find((r: any) => r.id === "planner").value).toBe("fake/model-b:low");
		expect((Bun.YAML.parse(fs.readFileSync(configFile, "utf8")) as any).task.agentModelOverrides.planner).toBe("fake/model-b:low");

		await client.request("session.prompt", { sessionId: idle, prompt: [{ type: "text", text: "slow" }] });
		await client.waitFor(e => e.ev === "session.status" && e.p.sessionId === idle && e.p.running);
		const started = Date.now();
		const refused = await client.request("model.setRole", { sessionId: busy, role: "critic", value: "fake/model-a" }).catch((e: any) => e);
		expect(refused.code).toBe(-32020);
		expect(refused.message).toContain("턴이 끝난 뒤");
		expect(Date.now() - started).toBeLessThan(2000);
		for (const sessionId of [busy, idle]) await client.request("session.cancel", { sessionId });
	});

	test("gjc's unselectable plan mode is not offered, so the mode option with one choice disappears", async () => {
		const bridge = await useBridge();
		const { client } = await bridge.pairedClient();
		const created = await client.request("session.new", {});
		expect(created.configOptions.map((c: any) => c.id)).toEqual(["model", "thinking"]);
		const res = await client.request("session.setConfig", { sessionId: created.sessionId, configId: "model", value: "fake/model-a" });
		expect(res.configOptions.map((c: any) => c.id)).toEqual(["model", "thinking"]);
		expect(supportedConfigOptions([{ id: "mode", options: [{ value: "default" }, { value: "plan" }, { value: "auto" }] }])).toEqual([
			{ id: "mode", options: [{ value: "default" }, { value: "auto" }] },
		]);
	});

	test("session.new refuses a cwd missing on the host before gjc spawns a session host", async () => {
		const bridge = await useBridge();
		const { client } = await bridge.pairedClient();
		const missing = await client.request("session.new", { cwd: "/nonexistent/gjcm" }).catch((e: any) => e);
		expect(missing.code).toBe(-32602);
		expect(missing.message).toContain("/nonexistent/gjcm");
	});

	test("a stale SDK attachment asks the phone to reopen, and the reopened session works", async () => {
		const bridge = await useBridge();
		const { client } = await bridge.pairedClient();
		const sid = (await client.request("session.new", {})).sessionId;
		await client.request("session.prompt", { sessionId: sid, prompt: [{ type: "text", text: "하나" }] });
		await client.waitFor(turnEnd(sid));
		const stale = await client.request("sdk.query", { sessionId: sid, op: "usage.get" }).catch((e: any) => e);
		expect(stale.code).toBe(-32002);
		const notOpen = await client.request("sdk.query", { sessionId: sid, op: "context.get" }).catch((e: any) => e);
		expect(notOpen.code).toBe(-32002);
		await client.request("session.open", { sessionId: sid, afterSeq: 0 });
		const ctx = await client.request("sdk.query", { sessionId: sid, op: "context.get" });
		expect(ctx.items[0].usage.contextWindow).toBe(100000);
	});

	test("a rename shows in the session list (gjc writes it as a trailing header_patch)", async () => {
		const bridge = await useBridge();
		const { client } = await bridge.pairedClient();
		const sid = (await client.request("session.new", {})).sessionId;
		await client.request("session.prompt", { sessionId: sid, prompt: [{ type: "text", text: "하나" }] });
		await client.waitFor(turnEnd(sid));
		expect((await client.request("session.list", {})).sessions[0].title).toBe(`title ${sid}`);
		await client.request("sdk.control", { sessionId: sid, op: "session.rename", input: { name: "새 이름" } });
		expect((await client.request("session.list", {})).sessions[0]).toMatchObject({ sessionId: sid, title: "새 이름" });
	});

	test("session.list comes from saved transcripts newest first, plus this bridge's unprompted sessions", async () => {
		const bridge = await useBridge();
		const { client } = await bridge.pairedClient();
		const first = (await client.request("session.new", {})).sessionId;
		await client.request("session.prompt", { sessionId: first, prompt: [{ type: "text", text: "하나" }] });
		await client.waitFor(turnEnd(first));
		const fresh = (await client.request("session.new", {})).sessionId;
		const listed = await client.request("session.list", {});
		expect(listed.sessions.map((s: any) => s.sessionId)).toEqual([fresh, first]);
		expect(listed.sessions[1].title).toBe(`title ${first}`);
		const found = await client.request("session.list", { query: first });
		expect(found.sessions.map((s: any) => s.sessionId)).toEqual([first]);
	});

	test("fork opens a copy with the source history; delete removes it from the list", async () => {
		const bridge = await useBridge();
		const { client } = await bridge.pairedClient();
		const source = (await client.request("session.new", {})).sessionId;
		await client.request("session.prompt", { sessionId: source, prompt: [{ type: "text", text: "원본" }] });
		await client.waitFor(turnEnd(source));
		const fork = await client.request("session.fork", { sessionId: source });
		expect(fork.sessionId).not.toBe(source);
		expect(fork.reset).toBe(true);
		expect(fork.updates.map((u: any) => u.update.content?.text)).toEqual(["원본"]);
		const listed = await client.request("session.list", {});
		expect(listed.sessions.map((s: any) => s.sessionId)).toContain(fork.sessionId);
		await client.request("session.delete", { sessionId: fork.sessionId });
		const after = await client.request("session.list", {});
		expect(after.sessions.map((s: any) => s.sessionId)).not.toContain(fork.sessionId);
		expect(after.sessions.map((s: any) => s.sessionId)).toContain(source);
		const running = (await client.request("session.new", {})).sessionId;
		await client.request("session.prompt", { sessionId: running, prompt: [{ type: "text", text: "tool" }] });
		await client.waitFor(e => e.ev === "permission.request");
		const refused = await client.request("session.delete", { sessionId: running }).catch((e: any) => e);
		expect(refused.code).toBe(-32003);
		await client.request("session.cancel", { sessionId: running });
	});

	test("a resume lost to a dead broker socket recycles the idle gjc process", async () => {
		const bridge = await useBridge();
		const { client } = await bridge.pairedClient();
		const before = (await client.request("host.info", {})).agentInfo.version;
		const lost = await client.request("session.open", { sessionId: "broker-lost", cwd: "/tmp" }).catch((e: any) => e);
		expect(lost.message).toContain("outcome is uncertain");
		const after = (await client.request("host.info", {})).agentInfo.version;
		expect(after).not.toBe(before);
		expect((await client.request("session.new", {})).sessionId).toBeString();
	});

	test("session.status reports working/idle and an output rate to every phone", async () => {
		const bridge = await useBridge();
		const { client } = await bridge.pairedClient();
		const { client: watcher } = await bridge.pairedClient("watcher");
		await watcher.request("ping"); // the hub attaches a phone on its first decrypted frame
		const sid = (await client.request("session.new", {})).sessionId;
		await client.request("session.prompt", { sessionId: sid, prompt: [{ type: "text", text: "hello" }] });
		const started = await watcher.waitFor(e => e.ev === "session.status" && e.p.sessionId === sid && e.p.running);
		expect(started.p.running).toBe(true);
		await watcher.waitFor(e => e.ev === "session.status" && e.p.sessionId === sid && !e.p.running);
		const row = (await client.request("session.list", {})).sessions.find((s: any) => s.sessionId === sid);
		expect(row.running).toBe(false);
		expect(row.tokensPerSecond).toBeGreaterThan(0);
	});

	test("session.interrupt stops the busy turn and runs the waiting steers as the next turn (TUI Esc with a queued steer)", async () => {
		const bridge = await useBridge();
		const { client } = await bridge.pairedClient();
		const sid = (await client.request("session.new", {})).sessionId;
		await client.request("session.prompt", { sessionId: sid, prompt: [{ type: "text", text: "slow count" }] });
		await client.waitFor(e => e.ev === "session.update" && e.p.update.sessionUpdate === "agent_message_chunk");
		const none = await client.request("session.interrupt", { sessionId: sid }).catch((e: any) => e);
		expect(none.code).toBe(-32005);
		await client.request("sdk.control", { sessionId: sid, op: "turn.steer", input: { text: "이거 먼저" } });
		await client.request("sdk.control", { sessionId: sid, op: "turn.steer", input: { text: "taken" } });
		await client.request("sdk.control", { sessionId: sid, op: "turn.steer", input: { text: "그리고 이것도" } });
		const res = await client.request("session.interrupt", { sessionId: sid });
		expect(res.text).toBe("이거 먼저\n\n그리고 이것도");
		const ended = (n: number) => () => client.events.filter(turnEnd(sid)).length >= n;
		await client.waitFor(ended(2));
		expect(client.events.filter(turnEnd(sid)).map(e => e.p.update.stopReason)).toEqual(["cancelled", "end_turn"]);
		const users = client.events
			.filter(e => e.ev === "session.update" && e.p.sessionId === sid && e.p.update.sessionUpdate === "user_message_chunk")
			.map(e => e.p.update.content.text);
		expect(users).toEqual(["slow count", "이거 먼저\n\n그리고 이것도"]);
		// The steers the cancel left queued were removed, so they cannot replay into a later turn.
		expect((await client.request("sdk.query", { sessionId: sid, op: "queue.messages.list" })).items).toEqual([]);
	});

	test("a prompt sent while 끼어들기 restarts the turn is refused, so the waiting steers keep their turn", async () => {
		const bridge = await useBridge();
		const { client } = await bridge.pairedClient();
		const sid = (await client.request("session.new", {})).sessionId;
		await client.request("session.prompt", { sessionId: sid, prompt: [{ type: "text", text: "slow count" }] });
		await client.waitFor(e => e.ev === "session.update" && e.p.update.sessionUpdate === "agent_message_chunk");
		await client.request("sdk.control", { sessionId: sid, op: "turn.steer", input: { text: "이거 먼저" } });
		const interrupted = client.request("session.interrupt", { sessionId: sid });
		// The phone sends its held photo message the moment the cancelled turn ends.
		await client.waitFor(turnEnd(sid));
		const held = await client.request("session.prompt", { sessionId: sid, prompt: [{ type: "text", text: "사진 메시지" }] }).catch((e: any) => e);
		expect(held.code).toBe(-32003);
		expect((await interrupted).text).toBe("이거 먼저");
		await client.waitFor(() => client.events.filter(turnEnd(sid)).length >= 2);
		const users = client.events
			.filter(e => e.ev === "session.update" && e.p.sessionId === sid && e.p.update.sessionUpdate === "user_message_chunk")
			.map(e => e.p.update.content.text);
		expect(users).toEqual(["slow count", "이거 먼저"]);
	});

	test("session.interrupt does not resend a steer gjc delivered itself before the cancel landed", async () => {
		const bridge = await useBridge();
		const { client } = await bridge.pairedClient();
		const sid = (await client.request("session.new", {})).sessionId;
		const users = () =>
			client.events
				.filter(e => e.ev === "session.update" && e.p.sessionId === sid && e.p.update.sessionUpdate === "user_message_chunk")
				.map(e => e.p.update.content.text);

		await client.request("session.prompt", { sessionId: sid, prompt: [{ type: "text", text: "slow count" }] });
		await client.waitFor(e => e.ev === "session.update" && e.p.update.sessionUpdate === "agent_message_chunk");
		await client.request("sdk.control", { sessionId: sid, op: "turn.steer", input: { text: "boundary KIWI" } });
		await client.request("sdk.control", { sessionId: sid, op: "turn.steer", input: { text: "이것도" } });
		const res = await client.request("session.interrupt", { sessionId: sid });
		expect(res.text).toBe("이것도");
		await client.waitFor(() => client.events.filter(turnEnd(sid)).length >= 2);
		expect(users()).toEqual(["slow count", "boundary KIWI", "이것도"]);

		// Every waiting steer was delivered by gjc itself: nothing is re-prompted.
		await client.request("session.prompt", { sessionId: sid, prompt: [{ type: "text", text: "slow again" }] });
		await client.waitFor(e => e.ev === "session.update" && e.p.sessionId === sid && e.p.update.content?.text === "slow again");
		await client.request("sdk.control", { sessionId: sid, op: "turn.steer", input: { text: "boundary only" } });
		const none = await client.request("session.interrupt", { sessionId: sid }).catch((e: any) => e);
		expect(none.code).toBe(-32005);
		await Bun.sleep(200);
		expect(client.events.filter(turnEnd(sid)).length).toBe(3);
		expect(users().filter(t => t === "boundary only")).toHaveLength(1);
	});

	test("session.interrupt refuses a turn typed in the TUI at once: gjc lets only the turn's owner stop it", async () => {
		const bridge = await useBridge();
		const { client } = await bridge.pairedClient();
		const sid = (await client.request("session.new", {})).sessionId;
		await client.request("sdk.control", { sessionId: sid, op: "turn.steer", input: { text: "terminal turn" } });
		await client.waitFor(e => e.ev === "session.status" && e.p.sessionId === sid && e.p.running);
		await client.request("sdk.control", { sessionId: sid, op: "turn.steer", input: { text: "대기 중" } });
		const started = Date.now();
		const refused = await client.request("session.interrupt", { sessionId: sid }).catch((e: any) => e);
		expect(refused.code).toBe(-32004);
		expect(refused.message).toContain("터미널에서 시작한 턴");
		expect(Date.now() - started).toBeLessThan(1000);
		// The steer stays queued for gjc to deliver at the turn's next step.
		expect((await client.request("sdk.query", { sessionId: sid, op: "queue.messages.list" })).items.map((m: any) => m.text)).toEqual(["대기 중"]);
	});

	test("a chat opened during a TUI turn is shown as running", async () => {
		const bridge = await useBridge();
		const { client } = await bridge.pairedClient();
		const sid = (await client.request("session.new", {})).sessionId;
		expect((await client.request("session.open", { sessionId: sid, afterSeq: 0 })).running).toBe(false);
		await client.request("sdk.control", { sessionId: sid, op: "turn.steer", input: { text: "terminal turn" } });
		await client.waitFor(e => e.ev === "session.status" && e.p.sessionId === sid && e.p.running);
		const snap = await client.request("session.open", { sessionId: sid, afterSeq: 0 });
		expect(snap.running).toBe(true);
	});

	test("session.interrupt leaves a phone prompt queued behind a TUI turn alone, photo included", async () => {
		// Measured 2026-11-06 on pve3 with gjc 0.19.3: a photo+text sent while a TUI turn ran waited in gjc's queue as a
		// steer; 끼어들기's cancel left the TUI turn running but purged that prompt ("Prompt submission failed."), and
		// only its text was sent again.
		const bridge = await useBridge();
		const { client } = await bridge.pairedClient();
		const sid = (await client.request("session.new", {})).sessionId;
		await client.request("sdk.control", { sessionId: sid, op: "turn.steer", input: { text: "terminal turn" } });
		await client.waitFor(e => e.ev === "session.status" && e.p.sessionId === sid && e.p.running);
		const photo = { type: "image", mimeType: "image/png", data: "iVBORw0KGgo=" };
		await client.request("session.prompt", { sessionId: sid, prompt: [photo, { type: "text", text: "이 사진 봐" }] });
		const queued = async () => (await client.request("sdk.query", { sessionId: sid, op: "queue.messages.list" })).items.map((m: any) => m.text);
		while ((await queued()).length === 0) await Bun.sleep(20);

		const refused = await client.request("session.interrupt", { sessionId: sid }).catch((e: any) => e);
		expect(refused.code).toBe(-32004);
		expect(refused.message).toContain("터미널에서 시작한 턴 뒤에서 기다리고");
		expect(await queued()).toEqual(["이 사진 봐"]);

		// The TUI turn's next step takes the phone's own prompt, photo included, and the phone's turn ends cleanly:
		// nothing was cancelled and nothing was sent again as text only.
		await client.request("sdk.control", { sessionId: sid, op: "turn.steer", input: { text: "terminal done" } });
		const end = await client.waitFor(turnEnd(sid));
		expect(end.p.update.stopReason).toBe("end_turn");
		const said = client.events
			.filter(e => e.ev === "session.update" && e.p.sessionId === sid && e.p.update.sessionUpdate === "agent_message_chunk")
			.map(e => e.p.update.content.text);
		expect(said).toEqual(["받은 블록: image,text"]);
		const texts = client.events
			.filter(e => e.ev === "session.update" && e.p.sessionId === sid && e.p.update.sessionUpdate === "user_message_chunk")
			.filter(e => e.p.update.content.type === "text")
			.map(e => e.p.update.content.text);
		expect(texts).toEqual(["이 사진 봐"]);
	});

	describe("a phone prompt queued behind a TUI turn", () => {
		const photo = { type: "image", mimeType: "image/png", data: "iVBORw0KGgo=" };
		const startTerminalTurn = async () => {
			const bridge = await useBridge();
			const { client } = await bridge.pairedClient();
			const sid = (await client.request("session.new", {})).sessionId;
			await client.request("sdk.control", { sessionId: sid, op: "turn.steer", input: { text: "terminal turn" } });
			await client.waitFor(e => e.ev === "session.status" && e.p.sessionId === sid && e.p.running);
			const users = () =>
				client.events
					.filter(e => e.ev === "session.update" && e.p.sessionId === sid && e.p.update.sessionUpdate === "user_message_chunk")
					.map(e => e.p.update.content.type);
			return { client, sid, users };
		};

		// Measured 2026-11-07 on pve3 (gjc 0.19.3): gjc echoed the photo+text at once, kept it queued as a steer for
		// 25s until the TUI turn's tool ended, and announced no hand-over; the phone drew it mid-turn while also
		// listing it as waiting.
		const file = { type: "resource_link", uri: "file:///tmp/gjcm/a.txt", name: "a.txt", mimeType: "text/plain", size: 3 };
		// steerAhead: a steer typed in the TUI just before, so two new queue entries leave only the listed text to tell
		// them apart.
		const cases: { name: string; prompt: unknown[]; listed: string; echoed: string[]; followUpAhead?: boolean; steerAhead?: boolean }[] = [
			{ name: "text and photo", prompt: [{ type: "text", text: "이 사진 봐" }, photo], listed: "이 사진 봐", echoed: ["text", "image"] },
			// gjc lists a message without text as "[Image]".
			{ name: "photo only", prompt: [photo], listed: "[Image]", echoed: ["image"], steerAhead: true },
			// gjc renders file links into the listed text and does not echo them.
			{ name: "file and photo", prompt: [{ type: "text", text: "파일" }, file, photo], listed: "파일\n[Resource: a.txt]", echoed: ["text", "image"], steerAhead: true },
			// gjc queues it as a follow-up when one already waits ahead of it.
			{ name: "behind a follow-up", prompt: [{ type: "text", text: "뒤에 줄 선 사진" }, photo], listed: "뒤에 줄 선 사진", echoed: ["text", "image"], followUpAhead: true },
		];
		for (const c of cases)
			test(`shows its message only once gjc hands it to the model, not while it waits in the queue: ${c.name}`, async () => {
				const { client, sid, users } = await startTerminalTurn();
				if (c.followUpAhead) await client.request("sdk.control", { sessionId: sid, op: "turn.follow_up", input: { text: "먼저 온 후속" } });
				if (c.steerAhead) await client.request("sdk.control", { sessionId: sid, op: "turn.steer", input: { text: "터미널 지시" } });
				await client.request("session.prompt", { sessionId: sid, prompt: c.prompt });
				const waiting = await client.waitFor(
					e => e.ev === "session.status" && e.p.sessionId === sid && e.p.queued.some((m: any) => m.text.startsWith(c.listed)),
					3000,
				);
				expect(waiting.p.running).toBe(true);
				await Bun.sleep(2000); // past the grace for a message never listed, and more queue reads: still waiting
				expect(users()).toEqual([]);
				const snap = await client.request("session.open", { sessionId: sid, afterSeq: 0 });
				expect(snap.updates.filter((u: any) => u.update.sessionUpdate === "user_message_chunk")).toEqual([]);

				// Right after a once-a-second read, so the next one is ~1s away: the tool end that hands the prompt over
				// triggers a read of its own.
				const ticks = client.events.length;
				await client.waitFor(e => e.ev === "session.status" && e.p.sessionId === sid && client.events.indexOf(e) >= ticks, 3000);
				await client.request("sdk.control", { sessionId: sid, op: "turn.steer", input: { text: "terminal step" } });
				const shown = await client.waitFor(
					e => e.ev === "session.update" && e.p.sessionId === sid && e.p.update.sessionUpdate === "user_message_chunk",
					600,
				);
				const stepEnd = client.events.findIndex(e => e.ev === "session.update" && e.p.update.toolCallId === "terminal-tool");
				expect(client.events.indexOf(shown)).toBeGreaterThan(stepEnd);
				await client.request("sdk.control", { sessionId: sid, op: "turn.steer", input: { text: "terminal done" } });
				expect((await client.waitFor(turnEnd(sid))).p.update.stopReason).toBe("end_turn");
				expect(users()).toEqual(c.echoed);
				const replay = await client.request("session.open", { sessionId: sid, afterSeq: 0 });
				expect(replay.updates.filter((u: any) => u.update.sessionUpdate === "user_message_chunk")).toHaveLength(c.echoed.length);
			});

		test("goes back to the phone when gjc fails it while it still waits, though the TUI turn streamed meanwhile", async () => {
			// gjc 0.22.3 fails a prompt behind a run that outlasts its 30s wait with "Prompt submission failed."; the TUI
			// turn's own output before that is not the prompt's.
			const { client, sid } = await startTerminalTurn();
			const { turnId } = await client.request("session.prompt", { sessionId: sid, prompt: [{ type: "text", text: "기다리는 지시" }] });
			await client.waitFor(e => e.ev === "session.status" && e.p.sessionId === sid && e.p.queued.some((m: any) => m.text === "기다리는 지시"), 3000);
			await client.request("sdk.control", { sessionId: sid, op: "turn.steer", input: { text: "terminal says" } });
			await client.waitFor(e => e.ev === "session.update" && e.p.sessionId === sid && e.p.update.sessionUpdate === "agent_message_chunk", 3000);
			await client.request("sdk.control", { sessionId: sid, op: "turn.steer", input: { text: "terminal drops it" } });
			expect((await client.waitFor(turnEnd(sid), 3000)).p.update).toEqual({
				sessionUpdate: TURN_END,
				stopReason: "error",
				error: "Prompt submission failed.",
				undelivered: true,
				turnId,
			});
		});

		test("goes back to the phone when gjc never listed it and fails it after the TUI turn streamed", async () => {
			// gjc 0.22.3 keeps a prompt in its 30s idle wait outside the queue ("즉시" makes the fake never list it): the echo
			// is shown after the grace, but the TUI turn's output still is not the prompt's.
			const { client, sid } = await startTerminalTurn();
			const { turnId } = await client.request("session.prompt", { sessionId: sid, prompt: [{ type: "text", text: "즉시 기다리는 지시" }] });
			await client.waitFor(e => e.ev === "session.update" && e.p.sessionId === sid && e.p.update.sessionUpdate === "user_message_chunk", 5000);
			await client.request("sdk.control", { sessionId: sid, op: "turn.steer", input: { text: "terminal says" } });
			await client.waitFor(e => e.ev === "session.update" && e.p.sessionId === sid && e.p.update.sessionUpdate === "agent_message_chunk", 3000);
			await client.request("sdk.control", { sessionId: sid, op: "turn.steer", input: { text: "terminal drops it" } });
			expect((await client.waitFor(turnEnd(sid), 3000)).p.update).toEqual({
				sessionUpdate: TURN_END,
				stopReason: "error",
				error: "Prompt submission failed.",
				undelivered: true,
				turnId,
			});
		});

		test("is not given back when gjc never listed it but marks its failure as after the run started", async () => {
			// Its own output is not counted (see the test above), so gjc's `phase: "post_start"` alone tells that it ran.
			const { client, sid } = await startTerminalTurn();
			const { turnId } = await client.request("session.prompt", { sessionId: sid, prompt: [{ type: "text", text: "즉시 실행된 지시" }] });
			await client.waitFor(e => e.ev === "session.update" && e.p.sessionId === sid && e.p.update.sessionUpdate === "user_message_chunk", 5000);
			await client.request("sdk.control", { sessionId: sid, op: "turn.steer", input: { text: "terminal says" } });
			await client.waitFor(e => e.ev === "session.update" && e.p.sessionId === sid && e.p.update.sessionUpdate === "agent_message_chunk", 3000);
			await client.request("sdk.control", { sessionId: sid, op: "turn.steer", input: { text: "terminal fails it" } });
			const end = (await client.waitFor(turnEnd(sid), 3000)).p.update;
			expect(end.stopReason).toBe("error");
			expect(end.turnId).toBe(turnId);
			expect(end.undelivered).toBeUndefined();
		});

		test("is not given back when gjc fails it after the TUI turn took it and answered", async () => {
			const { client, sid } = await startTerminalTurn();
			const { turnId } = await client.request("session.prompt", { sessionId: sid, prompt: [{ type: "text", text: "넘겨진 지시" }] });
			await client.waitFor(e => e.ev === "session.status" && e.p.sessionId === sid && e.p.queued.some((m: any) => m.text === "넘겨진 지시"), 3000);
			await client.request("sdk.control", { sessionId: sid, op: "turn.steer", input: { text: "terminal step" } });
			await client.waitFor(e => e.ev === "session.update" && e.p.sessionId === sid && e.p.update.sessionUpdate === "user_message_chunk", 3000);
			await client.request("sdk.control", { sessionId: sid, op: "turn.steer", input: { text: "terminal says" } });
			await client.waitFor(e => e.ev === "session.update" && e.p.sessionId === sid && e.p.update.sessionUpdate === "agent_message_chunk", 3000);
			await client.request("sdk.control", { sessionId: sid, op: "turn.steer", input: { text: "terminal drops it" } });
			expect((await client.waitFor(turnEnd(sid), 3000)).p.update).toEqual({ sessionUpdate: TURN_END, stopReason: "error", error: "Prompt submission failed.", turnId });
		});

		test("is not shown when a queue read lands between gjc's echo and its queueing", async () => {
			// The fake, like gjc, queues the prompt only after echoing it (here 400ms later, see fake-acp-agent.ts).
			const { client, sid, users } = await startTerminalTurn();
			const ticks = client.events.length;
			await client.waitFor(e => e.ev === "session.status" && e.p.sessionId === sid && client.events.indexOf(e) >= ticks, 3000);
			await Bun.sleep(800); // the next once-a-second read lands inside the 400ms gap
			// A steer typed in the TUI meanwhile is the only new entry that read sees; it is not this prompt.
			await client.request("sdk.control", { sessionId: sid, op: "turn.steer", input: { text: "터미널 지시" } });
			await client.request("session.prompt", { sessionId: sid, prompt: [photo] });
			await Bun.sleep(1200);
			expect(users()).toEqual([]);
			const later = client.events.length;
			await client.waitFor(e => e.ev === "session.status" && e.p.sessionId === sid && client.events.indexOf(e) >= later, 3000);
			await client.request("sdk.control", { sessionId: sid, op: "turn.steer", input: { text: "terminal step" } });
			await client.waitFor(
				e => e.ev === "session.update" && e.p.sessionId === sid && e.p.update.sessionUpdate === "user_message_chunk",
				600,
			);
			await client.request("sdk.control", { sessionId: sid, op: "turn.steer", input: { text: "terminal done" } });
			await client.waitFor(turnEnd(sid));
			expect(users()).toEqual(["image"]);
		});

		test("shows its message when gjc took it before any queue read listed it", async () => {
			const { client, sid, users } = await startTerminalTurn();
			await client.request("session.prompt", { sessionId: sid, prompt: [{ type: "text", text: "즉시 받음" }, photo] });
			await client.waitFor(
				e => e.ev === "session.update" && e.p.sessionId === sid && e.p.update.sessionUpdate === "user_message_chunk",
				4000,
			);
			await Bun.sleep(50);
			expect(users()).toEqual(["text", "image"]);
			await client.request("sdk.control", { sessionId: sid, op: "turn.steer", input: { text: "terminal done" } });
			await client.waitFor(turnEnd(sid));
			expect(users()).toEqual(["text", "image"]);
		});

		test("stays queued, photo included, when the phone's stop is refused instead of letting gjc purge it", async () => {
			// Measured 2026-11-08 on gjc 0.19.3: session/cancel left the TUI turn running and purged this prompt.
			const { client, sid, users } = await startTerminalTurn();
			await client.request("session.prompt", { sessionId: sid, prompt: [photo, { type: "text", text: "멈추려던 사진" }] });
			await client.waitFor(e => e.ev === "session.status" && e.p.sessionId === sid && e.p.queued.length > 0, 3000);
			const started = Date.now();
			const refused = await client.request("session.cancel", { sessionId: sid }).catch((e: any) => e);
			expect(refused.code).toBe(-32004);
			expect(refused.data).toEqual({ code: "host_turn" });
			expect(refused.message).toContain("터미널에서 Esc");
			expect(Date.now() - started).toBeLessThan(1000);
			await Bun.sleep(1700); // past the 1.5s a purged prompt takes to fail
			expect(client.events.some(turnEnd(sid))).toBe(false);
			const queued = (await client.request("sdk.query", { sessionId: sid, op: "queue.messages.list" })).items.map((m: any) => m.text);
			expect(queued).toEqual(["멈추려던 사진"]);
			await client.request("sdk.control", { sessionId: sid, op: "turn.steer", input: { text: "terminal done" } });
			expect((await client.waitFor(turnEnd(sid))).p.update.stopReason).toBe("end_turn");
			expect(users()).toEqual(["image", "text"]);
		});
	});

	describe("the phone's stop on a turn only the terminal can stop", () => {
		const photo = { type: "image", mimeType: "image/png", data: "iVBORw0KGgo=" };
		const terminalTurn = async (env: Record<string, string> = {}) => {
			const bridge = await useBridge(env);
			const { client } = await bridge.pairedClient();
			const sid = (await client.request("session.new", {})).sessionId;
			await client.request("sdk.control", { sessionId: sid, op: "turn.steer", input: { text: "terminal turn" } });
			await client.waitFor(e => e.ev === "session.status" && e.p.sessionId === sid && e.p.running);
			return { client, sid };
		};
		/** A phone prompt the TUI turn took, then the terminal's Esc: the host is idle but gjc never answers the prompt. */
		const stuckPhoneTurn = async (env: Record<string, string> = {}) => {
			const { client, sid } = await terminalTurn(env);
			await client.request("session.prompt", { sessionId: sid, prompt: [photo, { type: "text", text: "이어진 사진" }] });
			await client.waitFor(e => e.ev === "session.status" && e.p.sessionId === sid && e.p.queued.length > 0, 3000);
			await client.request("sdk.control", { sessionId: sid, op: "turn.steer", input: { text: "terminal step" } });
			await client.request("sdk.control", { sessionId: sid, op: "turn.steer", input: { text: "terminal esc" } });
			return { client, sid };
		};
		const stillStuck = async (client: BridgeClient, sid: string) =>
			((await client.request("session.prompt", { sessionId: sid, prompt: [{ type: "text", text: "다음" }] }).catch((e: any) => e)) as any).code === -32003;

		test("is refused at once on a turn typed in the TUI", async () => {
			const { client, sid } = await terminalTurn();
			const refused = await client.request("session.cancel", { sessionId: sid }).catch((e: any) => e);
			expect(refused.code).toBe(-32004);
			expect(refused.data).toEqual({ code: "host_turn" });
			expect(refused.message).toBe("터미널에서 시작한 턴은 앱에서 멈출 수 없습니다. 터미널에서 Esc로 멈추세요.");
			await client.request("sdk.control", { sessionId: sid, op: "turn.steer", input: { text: "terminal done" } });
			await client.waitFor(e => e.ev === "session.status" && e.p.sessionId === sid && !e.p.running, 3000);
			// Once the terminal is done, the stop is the plain one again (nothing to stop, nothing refused).
			expect(await client.request("session.cancel", { sessionId: sid })).toEqual({ ok: true });
		});

		test("is refused on the phone's prompt the TUI turn took while that turn still runs", async () => {
			const { client, sid } = await terminalTurn();
			await client.request("session.prompt", { sessionId: sid, prompt: [photo, { type: "text", text: "받은 사진" }] });
			await client.waitFor(e => e.ev === "session.status" && e.p.sessionId === sid && e.p.queued.length > 0, 3000);
			await client.request("sdk.control", { sessionId: sid, op: "turn.steer", input: { text: "terminal step" } });
			const refused = await client.request("session.cancel", { sessionId: sid }).catch((e: any) => e);
			expect(refused.code).toBe(-32004);
			expect(refused.message).toBe("보낸 메시지는 터미널에서 시작한 턴에 이어져 있어 앱에서 멈출 수 없습니다. 터미널에서 Esc로 멈추세요.");
			await client.request("sdk.control", { sessionId: sid, op: "turn.steer", input: { text: "terminal done" } });
			expect((await client.waitFor(turnEnd(sid))).p.update.stopReason).toBe("end_turn");
		});

		test("releases a phone turn gjc ACP never ends once the terminal stopped it, and the chat goes on", async () => {
			const { client, sid } = await stuckPhoneTurn();
			expect(await stillStuck(client, sid)).toBe(true);
			expect(await client.request("session.cancel", { sessionId: sid })).toEqual({ ok: true });
			const end = client.events.find(turnEnd(sid));
			expect(end?.p.update.stopReason).toBe("cancelled");
			await client.waitFor(e => e.ev === "session.status" && e.p.sessionId === sid && !e.p.running, 3000);
			await client.request("session.prompt", { sessionId: sid, prompt: [{ type: "text", text: "다시 됐나" }] });
			const next = await client.waitFor(e => turnEnd(sid)(e) && e !== end, 3000);
			expect(next.p.update.stopReason).toBe("end_turn");
		});

		test("releases such a turn by itself once the host stays idle with nothing new", async () => {
			const { client, sid } = await stuckPhoneTurn({ GJCM_TEST_STUCK_TURN_MS: "200" });
			const end = await client.waitFor(turnEnd(sid), 6000);
			expect(end.p.update.stopReason).toBe("cancelled");
			// Sent the moment the phone sees the turn end: it waits for the session to be loaded again.
			await client.request("session.prompt", { sessionId: sid, prompt: [{ type: "text", text: "다시 됐나" }] });
			expect((await client.waitFor(e => turnEnd(sid)(e) && e !== end, 3000)).p.update.stopReason).toBe("end_turn");
		}, 15_000);

		test("ends a released turn itself when gjc's close leaves it unanswered, and a late answer ends nothing", async () => {
			const { client, sid } = await terminalTurn();
			await client.request("session.prompt", { sessionId: sid, prompt: [photo, { type: "text", text: "잊힌 사진" }] });
			await client.request("sdk.control", { sessionId: sid, op: "turn.steer", input: { text: "terminal step" } });
			await client.request("sdk.control", { sessionId: sid, op: "turn.steer", input: { text: "terminal esc, orphaned" } });
			const started = Date.now();
			expect(await client.request("session.cancel", { sessionId: sid })).toEqual({ ok: true });
			expect(Date.now() - started).toBeGreaterThan(4000); // waited for gjc's answer first
			const ends = () => client.events.filter(turnEnd(sid));
			expect(ends().map(e => e.p.update.stopReason)).toEqual(["cancelled"]);
			// gjc answers the old prompt after all: the turn already ended once.
			await client.request("sdk.control", { sessionId: sid, op: "turn.steer", input: { text: "terminal done" } });
			await Bun.sleep(300);
			expect(ends()).toHaveLength(1);
			await client.request("session.prompt", { sessionId: sid, prompt: [{ type: "text", text: "다시 됐나" }] });
			await client.waitFor(e => turnEnd(sid)(e) && ends().length === 2, 3000);
			expect(ends()[1]!.p.update.stopReason).toBe("end_turn");
		}, 15_000);

		test("does not release a turn by itself while the host compacts, which isStreaming does not cover", async () => {
			const { client, sid } = await stuckPhoneTurn({ GJCM_TEST_STUCK_TURN_MS: "200" });
			await client.request("sdk.control", { sessionId: sid, op: "turn.steer", input: { text: "host compacting" } });
			await Bun.sleep(3500);
			expect(client.events.some(turnEnd(sid))).toBe(false);
			await client.request("sdk.control", { sessionId: sid, op: "turn.steer", input: { text: "host compacted" } });
			expect((await client.waitFor(turnEnd(sid), 6000)).p.update.stopReason).toBe("cancelled");
		}, 15_000);

		test("a phone prompt stopped before gjc ran it ends as stopped and undelivered, not as an error, and the chat goes on", async () => {
			// Measured 2026-11-08 on gjc 0.19.3 and 0.20.0 with an idle TUI host: a stop right after a photo prompt fails
			// session/prompt with "Prompt preflight was cancelled before execution." and the message never reaches the transcript.
			const bridge = await useBridge();
			const { client } = await bridge.pairedClient();
			const sid = (await client.request("session.new", {})).sessionId;
			const { turnId } = await client.request("session.prompt", { sessionId: sid, prompt: [{ type: "text", text: "preflight 보이냐" }, photo] });
			await client.waitFor(e => e.ev === "session.update" && e.p.sessionId === sid && e.p.update.sessionUpdate === "user_message_chunk");
			expect(await client.request("session.cancel", { sessionId: sid })).toEqual({ ok: true });
			const end = (await client.waitFor(turnEnd(sid))).p.update;
			// The id from the prompt reply marks the turn end as this phone's, so only it takes the message back.
			expect(end).toEqual({ sessionUpdate: TURN_END, stopReason: "cancelled", undelivered: true, turnId });
			const again = await client.request("session.prompt", { sessionId: sid, prompt: [{ type: "text", text: "다시 됐나" }] });
			expect(again.turnId).not.toBe(turnId);
			const next = await client.waitFor(e => turnEnd(sid)(e) && e.p.update !== end, 3000);
			expect(next.p.update).toEqual({ sessionUpdate: TURN_END, stopReason: "end_turn", turnId: again.turnId });
		});

		test("a phone prompt gjc refused before running it goes back to the phone with the error, and the chat goes on", async () => {
			// Measured 2026-12-03 on gjc 0.22.3 with a TUI host: a prompt sent while the host compacted failed as busy, one
			// sent behind a run that outlasted gjc's 30s wait as "Prompt submission failed."; neither reached the session.
			const bridge = await useBridge();
			const { client } = await bridge.pairedClient();
			const sid = (await client.request("session.new", {})).sessionId;
			const seen = new Set<unknown>();
			const nextEnd = async () => {
				const end = (await client.waitFor(e => turnEnd(sid)(e) && !seen.has(e.p.update), 3000)).p.update;
				seen.add(end);
				return end;
			};
			const busy = await client.request("session.prompt", { sessionId: sid, prompt: [{ type: "text", text: "compacting 보이냐" }] });
			expect(await nextEnd()).toEqual({
				sessionUpdate: TURN_END,
				stopReason: "error",
				error: "Internal error: Cannot submit work while compact is in progress.",
				undelivered: true,
				turnId: busy.turnId,
			});
			const behind = await client.request("session.prompt", { sessionId: sid, prompt: [{ type: "text", text: "behind 보이냐" }] });
			expect(await nextEnd()).toEqual({
				sessionUpdate: TURN_END,
				stopReason: "error",
				error: "Internal error: Prompt submission failed.",
				undelivered: true,
				turnId: behind.turnId,
			});
			const noauth = await client.request("session.prompt", { sessionId: sid, prompt: [{ type: "text", text: "noauth 보이냐" }] });
			expect(await nextEnd()).toEqual({
				sessionUpdate: TURN_END,
				stopReason: "error",
				error: 'Authentication required: Model preset "claude-mythos" has no usable provider credentials.',
				undelivered: true,
				turnId: noauth.turnId,
			});
			// A turn that failed after the agent had started answering did reach the model: not handed back.
			const died = await client.request("session.prompt", { sessionId: sid, prompt: [{ type: "text", text: "died 보이냐" }] });
			expect(await nextEnd()).toEqual({ sessionUpdate: TURN_END, stopReason: "error", error: "Internal error: Prompt submission failed.", turnId: died.turnId });
			const again = await client.request("session.prompt", { sessionId: sid, prompt: [{ type: "text", text: "다시 됐나" }] });
			expect(await nextEnd()).toEqual({ sessionUpdate: TURN_END, stopReason: "end_turn", turnId: again.turnId });
		});

		test("stops as before in a session gjc ACP hosts itself: no terminal to point at", async () => {
			const { client, sid } = await terminalTurn({ FAKE_SURFACE: "sdk" });
			expect(await client.request("session.cancel", { sessionId: sid })).toEqual({ ok: true });
		});

		test("still keeps a waiting phone prompt when the host cannot say what it is, and stops anything else as before", async () => {
			const { client, sid } = await terminalTurn({ FAKE_SURFACE: "none" });
			expect(await client.request("session.cancel", { sessionId: sid })).toEqual({ ok: true });
			await client.request("session.prompt", { sessionId: sid, prompt: [photo, { type: "text", text: "모르는 호스트" }] });
			await client.waitFor(e => e.ev === "session.status" && e.p.sessionId === sid && e.p.queued.length > 0, 3000);
			const refused = await client.request("session.cancel", { sessionId: sid }).catch((e: any) => e);
			expect(refused.code).toBe(-32004);
			expect((await client.request("sdk.query", { sessionId: sid, op: "queue.messages.list" })).items.map((m: any) => m.text)).toEqual(["모르는 호스트"]);
		});

		test("a released turn stays ended when loading the session again fails; the next open loads it", async () => {
			const { client, sid } = await stuckPhoneTurn();
			await client.request("sdk.control", { sessionId: sid, op: "turn.steer", input: { text: "fail next load" } });
			expect(await client.request("session.cancel", { sessionId: sid })).toEqual({ ok: true });
			const end = client.events.find(turnEnd(sid));
			expect(end?.p.update.stopReason).toBe("cancelled");
			const gone = await client.request("session.prompt", { sessionId: sid, prompt: [{ type: "text", text: "다시 됐나" }] }).catch((e: any) => e);
			expect(gone.code).toBe(-32002);
			expect((await client.request("session.open", { sessionId: sid, afterSeq: 0 })).running).toBe(false);
			await client.request("session.prompt", { sessionId: sid, prompt: [{ type: "text", text: "다시 됐나" }] });
			expect((await client.waitFor(e => turnEnd(sid)(e) && e !== end, 3000)).p.update.stopReason).toBe("end_turn");
		});

		test("does not release a turn by itself in a session gjc ACP hosts itself, where closing it would close the host", async () => {
			const { client, sid } = await stuckPhoneTurn({ GJCM_TEST_STUCK_TURN_MS: "200", FAKE_SURFACE: "sdk" });
			await Bun.sleep(3500);
			expect(client.events.some(turnEnd(sid))).toBe(false);
		});

		test("a chat opened while a turn is being released waits and shows it ended", async () => {
			const { client, sid } = await terminalTurn();
			await client.request("session.prompt", { sessionId: sid, prompt: [photo, { type: "text", text: "열면서 푸는 사진" }] });
			await client.request("sdk.control", { sessionId: sid, op: "turn.steer", input: { text: "terminal step" } });
			await client.request("sdk.control", { sessionId: sid, op: "turn.steer", input: { text: "terminal esc, orphaned" } });
			const stopped = client.request("session.cancel", { sessionId: sid });
			await Bun.sleep(300); // the release is waiting on gjc's answer (5s)
			const snap = await client.request("session.open", { sessionId: sid, afterSeq: 0 });
			expect(snap.running).toBe(false);
			expect(await stopped).toEqual({ ok: true });
		}, 15_000);

		test("does not release a turn by itself while its host still works or anything new arrives", async () => {
			const { client, sid } = await terminalTurn({ GJCM_TEST_STUCK_TURN_MS: "200" });
			await client.request("session.prompt", { sessionId: sid, prompt: [photo, { type: "text", text: "기다리는 사진" }] });
			await client.request("sdk.control", { sessionId: sid, op: "turn.steer", input: { text: "terminal step" } });
			await Bun.sleep(3000); // the TUI turn runs on: several checks, all working
			expect(client.events.some(turnEnd(sid))).toBe(false);
			await client.request("sdk.control", { sessionId: sid, op: "turn.steer", input: { text: "terminal esc" } });
			// Idle by the host's word, but updates keep coming (the session is not quiet): still not released.
			const until = Date.now() + 3000;
			while (Date.now() < until) {
				await client.request("sdk.control", { sessionId: sid, op: "turn.steer", input: { text: "terminal step" } });
				await Bun.sleep(100);
			}
			expect(client.events.some(turnEnd(sid))).toBe(false);
			expect(await stillStuck(client, sid)).toBe(true);
			await client.waitFor(turnEnd(sid), 6000);
		}, 20_000);
	});

	test("session.interrupt also refuses a text-only phone prompt queued behind a TUI turn instead of failing it", async () => {
		const bridge = await useBridge();
		const { client } = await bridge.pairedClient();
		const sid = (await client.request("session.new", {})).sessionId;
		await client.request("sdk.control", { sessionId: sid, op: "turn.steer", input: { text: "terminal turn" } });
		await client.waitFor(e => e.ev === "session.status" && e.p.sessionId === sid && e.p.running);
		await client.request("session.prompt", { sessionId: sid, prompt: [{ type: "text", text: "글만" }] });
		const queued = async () => (await client.request("sdk.query", { sessionId: sid, op: "queue.messages.list" })).items.length;
		while ((await queued()) === 0) await Bun.sleep(20);
		const refused = await client.request("session.interrupt", { sessionId: sid }).catch((e: any) => e);
		expect(refused.code).toBe(-32004);
		await client.request("sdk.control", { sessionId: sid, op: "turn.steer", input: { text: "terminal done" } });
		expect((await client.waitFor(turnEnd(sid))).p.update.stopReason).toBe("end_turn");
	});

	test("session.interrupt goes ahead on the bridge's own turn when a steer repeats the text of a text-only prompt", async () => {
		const bridge = await useBridge();
		const { client } = await bridge.pairedClient();
		const sid = (await client.request("session.new", {})).sessionId;
		await client.request("session.prompt", { sessionId: sid, prompt: [{ type: "text", text: "slow count" }] });
		await client.waitFor(e => e.ev === "session.update" && e.p.update.sessionUpdate === "agent_message_chunk");
		await client.request("sdk.control", { sessionId: sid, op: "turn.steer", input: { text: "slow count" } });
		const res = await client.request("session.interrupt", { sessionId: sid });
		expect(res.text).toBe("slow count");
	});

	test("session.interrupt refuses while the bridge's prompt with an attachment is still listed in gjc's queue", async () => {
		// Backstop for a prompt with an attachment when the bridge missed a TUI turn's running flag (e.g. right after a
		// reload): its text still listed in gjc's queue refuses 끼어들기. A bridge-owned turn whose steer repeats such a
		// prompt's text is refused as well (accepted cost: nothing is lost, the stop button still works).
		const bridge = await useBridge();
		const { client } = await bridge.pairedClient();
		const sid = (await client.request("session.new", {})).sessionId;
		const photo = { type: "image", mimeType: "image/png", data: "iVBORw0KGgo=" };
		await client.request("session.prompt", { sessionId: sid, prompt: [photo, { type: "text", text: "slow 사진" }] });
		await client.waitFor(e => e.ev === "session.update" && e.p.update.sessionUpdate === "agent_message_chunk");
		await client.request("sdk.control", { sessionId: sid, op: "turn.steer", input: { text: "slow 사진" } });
		const refused = await client.request("session.interrupt", { sessionId: sid }).catch((e: any) => e);
		expect(refused.code).toBe(-32004);
		await client.request("session.cancel", { sessionId: sid });
	});

	test("an ask waiting in a TUI turn reaches the phone from the transcript and settles with the terminal's answer", async () => {
		const bridge = await useBridge();
		const { client } = await bridge.pairedClient();
		const sid = (await client.request("session.new", {})).sessionId;
		// gjc sends a TUI turn's tool calls only to its own host; the transcript is where the ask shows up.
		const dir = path.join(bridge.home, "agent", "sessions", "v2-fake");
		fs.mkdirSync(dir, { recursive: true });
		const file = path.join(dir, `2026-10-26T00-00-00-000Z_${sid}.jsonl`);
		const record = (message: unknown) => `${JSON.stringify({ type: "message", message })}\n`;
		const ask = { questions: [{ id: "ab", question: "A와 B 중 무엇?", options: [{ label: "A" }, { label: "B" }] }] };
		const askId = "toolu_ask|fc_1";
		fs.writeFileSync(
			file,
			JSON.stringify({ type: "session", version: 5, id: sid, cwd: "/tmp" }) +
				"\n" +
				record({ role: "user", content: [{ type: "text", text: "A와 B 물어봐" }] }) +
				record({
					role: "assistant",
					stopReason: "toolUse",
					content: [
						{ type: "toolCall", id: "toolu_read|fc_0", name: "read", arguments: { path: "x" } },
						{ type: "toolCall", id: askId, name: "ask", arguments: ask },
					],
				}) +
				record({ role: "toolResult", toolCallId: "toolu_read|fc_0", toolName: "read", content: [{ type: "text", text: "x" }] }),
		);
		const askUpdate = (status: string) => (e: { ev: string; p: any }) =>
			e.ev === "session.update" && e.p.sessionId === sid && e.p.update.toolCallId === askId && e.p.update.status === status;
		await client.request("sdk.control", { sessionId: sid, op: "turn.steer", input: { text: "terminal turn" } });
		const shown = await client.waitFor(askUpdate("pending"), 3000);
		expect(shown.p.update).toMatchObject({ sessionUpdate: "tool_call", title: "ask: A와 B 중 무엇?", rawInput: ask });
		expect(shown.p.update.content[0].content.text).toContain("  • B");
		// Only the ask: tools that already have a result are not repeated.
		expect(client.events.filter(e => e.ev === "session.update" && e.p.update.toolCallId === "toolu_read|fc_0")).toEqual([]);

		fs.appendFileSync(
			file,
			record({ role: "toolResult", toolCallId: askId, toolName: "ask", content: [{ type: "text", text: "User selected: A" }] }),
		);
		const answered = await client.waitFor(askUpdate("completed"), 3000);
		expect(answered.p.update.content[0].content.text).toBe("User selected: A");
		await Bun.sleep(1200);
		expect(client.events.filter(e => e.ev === "session.update" && e.p.update.toolCallId === askId)).toHaveLength(2);
	});

	test("a TUI ask left unanswered when the terminal turn ends is shown as failed", async () => {
		const bridge = await useBridge();
		const { client } = await bridge.pairedClient();
		const sid = (await client.request("session.new", {})).sessionId;
		const dir = path.join(bridge.home, "agent", "sessions", "v2-fake");
		fs.mkdirSync(dir, { recursive: true });
		const ask = { type: "toolCall", id: "toolu_ask|fc_2", name: "ask", arguments: { questions: [{ id: "q", question: "계속?" }] } };
		fs.writeFileSync(
			path.join(dir, `2026-10-26T00-00-00-000Z_${sid}.jsonl`),
			`${JSON.stringify({ type: "session", version: 5, id: sid, cwd: "/tmp" })}\n${JSON.stringify({ type: "message", message: { role: "assistant", content: [ask] } })}\n`,
		);
		await client.request("sdk.control", { sessionId: sid, op: "turn.steer", input: { text: "terminal turn" } });
		await client.waitFor(e => e.ev === "session.update" && e.p.update.toolCallId === ask.id && e.p.update.status === "pending", 3000);
		await client.request("sdk.control", { sessionId: sid, op: "turn.steer", input: { text: "terminal done" } });
		const failed = await client.waitFor(e => e.ev === "session.update" && e.p.update.toolCallId === ask.id && e.p.update.status === "failed", 3000);
		expect(failed.p.update.content[0].content.text).toContain("턴이 끝났습니다");
	});

	describe("a TUI ask the session host lists (ask.requests.list, gajae-code#7611)", () => {
		/** A session whose transcript shows `ask` pending in a TUI turn, with the requests the host lists for it. */
		const hostAsk = async (env: Record<string, string>, requests: unknown[]) => {
			const bridge = await useBridge(env);
			const { client } = await bridge.pairedClient();
			const sid = (await client.request("session.new", {})).sessionId;
			const dir = path.join(bridge.home, "agent", "sessions", "v2-fake");
			fs.mkdirSync(dir, { recursive: true });
			const file = path.join(dir, `2026-10-26T00-00-00-000Z_${sid}.jsonl`);
			const askId = "toolu_ask|fc_9";
			const ask = { questions: [{ id: "ab", question: "A와 B 중 무엇?", options: [{ label: "A" }, { label: "B" }] }] };
			fs.writeFileSync(
				file,
				`${JSON.stringify({ type: "session", version: 5, id: sid, cwd: "/tmp" })}\n${JSON.stringify({ type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: askId, name: "ask", arguments: ask }] } })}\n`,
			);
			await client.request("sdk.control", { sessionId: sid, op: "turn.steer", input: { text: `host ask ${JSON.stringify(requests)}` } });
			await client.request("sdk.control", { sessionId: sid, op: "turn.steer", input: { text: "terminal turn" } });
			const askUpdate = (status: string) => (e: { ev: string; p: any }) =>
				e.ev === "session.update" && e.p.sessionId === sid && e.p.update.toolCallId === askId && e.p.update.status === status;
			return { bridge, client, sid, file, askId, askUpdate };
		};
		const selector = (id: string, extra: Record<string, unknown> = {}) => ({
			id,
			toolCallId: "toolu_ask|fc_9",
			questionId: "qid",
			sessionId: undefined as string | undefined,
			question: "A와 B 중 무엇?",
			options: ["A", "B", "Other (type your own)"],
			interaction: "selector",
			transitionCount: 1,
			controls: [],
			...extra,
		});

		test("becomes a permission card whose pick goes back as ask.answer and settles the ask row", async () => {
			const { client, sid, askId, askUpdate } = await hostAsk({ FAKE_ASK_LIST: "q34" }, [selector("req-1", { recommendedIndex: 1 })]);
			await client.waitFor(askUpdate("pending"), 3000);
			const card = (await client.waitFor(e => e.ev === "permission.request" && e.p.sessionId === sid, 3000)).p;
			// Like gjc's own ask-to-permission bridge: the free-text "Other" entry is left out, the recommended one marked.
			expect(card.options).toEqual([
				{ optionId: "option:0", name: "A", kind: "allow_once" },
				{ optionId: "option:1", name: "B (추천)", kind: "allow_once" },
			]);
			expect(card.toolCall).toMatchObject({ toolCallId: askId, toolName: "ask", title: "A와 B 중 무엇?" });
			expect((await client.request("permission.list", {})).requests.map((p: any) => p.requestId)).toEqual([card.requestId]);
			// An ask is not a guarded tool: switching to "allow" must not pick an answer for the user.
			await client.request("session.setPermissionMode", { sessionId: sid, mode: "allow" });
			await Bun.sleep(1500);
			expect(client.events.some(e => e.ev === "permission.resolved" && e.p.requestId === card.requestId)).toBe(false);

			await client.request("permission.respond", { requestId: card.requestId, optionId: "option:0" });
			await client.waitFor(e => e.ev === "permission.resolved" && e.p.requestId === card.requestId, 3000);
			const answered = await client.waitFor(askUpdate("completed"), 4000);
			expect(answered.p.update.content[0].content.text).toBe("User selected: A (1 answers)");
			await Bun.sleep(1500);
			expect(client.events.filter(e => e.ev === "permission.request")).toHaveLength(1);
		}, 20_000);

		test("a multi-select takes one toggle per card, then the enabled control", async () => {
			const done = { id: "navigation_forward", label: "완료", enabled: true };
			const second = selector("req-2", { multi: true, options: ["A", "B"], transitionCount: 0, selectedOptions: ["A"], controls: [done] });
			const first = selector("req-1", { multi: true, options: ["A", "B"], transitionCount: 0, selectedOptions: [], controls: [{ ...done, enabled: false }], next: second });
			const { client, sid, askUpdate } = await hostAsk({ FAKE_ASK_LIST: "q34" }, [first]);
			const card1 = (await client.waitFor(e => e.ev === "permission.request" && e.p.sessionId === sid, 3000)).p;
			expect(card1.options.map((o: any) => o.name)).toEqual(["[ ] A", "[ ] B"]);
			await client.request("permission.respond", { requestId: card1.requestId, optionId: "option:0" });
			const card2 = (await client.waitFor(e => e.ev === "permission.request" && e.p.requestId !== card1.requestId, 3000)).p;
			expect(card2.options).toEqual([
				{ optionId: "option:0", name: "[x] A", kind: "allow_once" },
				{ optionId: "option:1", name: "[ ] B", kind: "allow_once" },
				{ optionId: "control:navigation_forward", name: "완료", kind: "allow_once" },
			]);
			await client.request("permission.respond", { requestId: card2.requestId, optionId: "control:navigation_forward" });
			const answered = await client.waitFor(askUpdate("completed"), 4000);
			expect(answered.p.update.content[0].content.text).toBe("User selected: navigation_forward (2 answers)");
		}, 20_000);

		test("dismissing the card leaves the question to the terminal, and a terminal answer takes the card down", async () => {
			const { client, sid, file, askId, askUpdate } = await hostAsk({ FAKE_ASK_LIST: "q34" }, [selector("req-1")]);
			const card = (await client.waitFor(e => e.ev === "permission.request" && e.p.sessionId === sid, 3000)).p;
			await client.request("permission.respond", { requestId: card.requestId });
			await client.waitFor(e => e.ev === "permission.resolved" && e.p.requestId === card.requestId, 3000);
			// Still listed by the host, but never shown again.
			await Bun.sleep(2500);
			expect(client.events.filter(e => e.ev === "permission.request")).toHaveLength(1);

			// A terminal toggle gives the same question a new id: still left to the terminal.
			await client.request("sdk.control", { sessionId: sid, op: "turn.steer", input: { text: `host ask ${JSON.stringify([selector("req-1b")])}` } });
			await Bun.sleep(2500);
			expect(client.events.filter(e => e.ev === "permission.request")).toHaveLength(1);
			// The next question is shown; the terminal then answers the ask.
			await client.request("sdk.control", { sessionId: sid, op: "turn.steer", input: { text: `host ask ${JSON.stringify([selector("req-2", { questionId: "q2" })])}` } });
			const next = (await client.waitFor(e => e.ev === "permission.request" && e.p.requestId !== card.requestId, 3000)).p;
			fs.appendFileSync(file, `${JSON.stringify({ type: "message", message: { role: "toolResult", toolCallId: askId, toolName: "ask", content: [{ type: "text", text: "User selected: B" }] } })}\n`);
			await client.waitFor(askUpdate("completed"), 3000);
			await client.waitFor(e => e.ev === "permission.resolved" && e.p.requestId === next.requestId, 3000);
			expect(await client.request("permission.list", {})).toEqual({ requests: [] });
		}, 20_000);

		test("a host without it (gjc 0.19.3) keeps the read-only row and no card, asked once", async () => {
			const { bridge, client, askUpdate } = await hostAsk({}, [selector("req-1")]);
			await client.waitFor(askUpdate("pending"), 3000);
			await Bun.sleep(2500);
			expect(client.events.filter(e => e.ev === "permission.request")).toEqual([]);
			expect(fs.readFileSync(path.join(bridge.home, "agent", "ask-list-calls"), "utf8")).toBe("x");
		}, 20_000);

		test("an answer that fails short of the question shows the card again", async () => {
			const { client, sid, askUpdate } = await hostAsk({ FAKE_ASK_LIST: "q34" }, [selector("req-1", { failOnce: true })]);
			const card = (await client.waitFor(e => e.ev === "permission.request" && e.p.sessionId === sid, 3000)).p;
			await client.request("permission.respond", { requestId: card.requestId, optionId: "option:1" });
			const again = (await client.waitFor(e => e.ev === "permission.request" && e.p.requestId !== card.requestId, 3000)).p;
			await client.request("permission.respond", { requestId: again.requestId, optionId: "option:1" });
			const answered = await client.waitFor(askUpdate("completed"), 4000);
			expect(answered.p.update.content[0].content.text).toBe("User selected: B (1 answers)");
		}, 20_000);
	});

	test("session.status carries gjc's queue while the session works, whoever queued the message", async () => {
		const bridge = await useBridge();
		const { client } = await bridge.pairedClient();
		const sid = (await client.request("session.new", {})).sessionId;
		await client.request("session.prompt", { sessionId: sid, prompt: [{ type: "text", text: "slow count" }] });
		await client.waitFor(e => e.ev === "session.update" && e.p.update.sessionUpdate === "agent_message_chunk");
		// Another client stands for the TUI: this phone never sent the steer.
		const { client: other } = await bridge.pairedClient("tui");
		await other.request("session.open", { sessionId: sid });
		await other.request("sdk.control", { sessionId: sid, op: "turn.steer", input: { text: "TUI에서 넣음" } });
		const status = await client.waitFor(e => e.ev === "session.status" && e.p.sessionId === sid && e.p.queued?.length > 0, 3000);
		expect(status.p.queued).toEqual([{ id: expect.any(String), text: "TUI에서 넣음", mode: "steer" }]);
		expect(status.p.running).toBe(true);

		await client.request("session.cancel", { sessionId: sid });
		const idle = await client.waitFor(e => e.ev === "session.status" && e.p.sessionId === sid && !e.p.running, 3000);
		expect(idle.p.queued).toEqual([]);
		other.close();
	});

	test("SIGHUP after a gjc build switch restarts ACP only once the running turn is done", async () => {
		const bridge = await useBridge();
		const { client } = await bridge.pairedClient();
		const before = (await client.request("host.info", {})).agentInfo.version;
		const sid = (await client.request("session.new", {})).sessionId;
		await client.request("session.prompt", { sessionId: sid, prompt: [{ type: "text", text: "run a tool" }] });
		const perm = await client.waitFor(e => e.ev === "permission.request");
		bridge.hangup();
		await Bun.sleep(200);
		// Mid-turn with a permission prompt open: the old process must keep serving it.
		expect((await client.request("host.info", {})).agentInfo.version).toBe(before);
		await client.request("permission.respond", { requestId: perm.p.requestId, optionId: "allow_once" });
		expect((await client.waitFor(turnEnd(sid))).p.update.stopReason).toBe("end_turn");
		await Bun.sleep(200);
		const after = (await client.request("host.info", {})).agentInfo.version;
		expect(after).not.toBe(before);
		const reopened = await client.request("session.open", { sessionId: sid });
		expect(reopened.sessionId).toBe(sid);
		// Idle: a second switch takes effect immediately.
		bridge.hangup();
		await Bun.sleep(200);
		expect((await client.request("host.info", {})).agentInfo.version).not.toBe(after);
	});

	test("gjc replacing its own launcher (self-update, no SIGHUP) restarts ACP once the running turn is done (#132)", async () => {
		// The launcher stands in for the `gjc` binary; installing renames a new file over it as gjc's self-update does.
		const launcher = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "gjcm-launcher-")), "gjc");
		// Each build has its own length, so the change shows even if the file system reuses an inode within one mtime tick.
		const install = (build: number) => {
			fs.writeFileSync(`${launcher}.new`, `#!/bin/sh\n# build ${"x".repeat(build)}\nexec '${FAKE_AGENT[0]}' "$@"\n`, { mode: 0o755 });
			fs.renameSync(`${launcher}.new`, launcher);
		};
		const exited = async (pid: string) => {
			for (let i = 0; i < 100; i++) {
				try {
					process.kill(Number(pid), 0);
				} catch {
					return true;
				}
				await Bun.sleep(30);
			}
			return false;
		};
		install(1);
		const bridge = await startTestBridge([launcher, FAKE_AGENT[1]!]);
		running.push(bridge);
		const { client } = await bridge.pairedClient();
		const version = async () => (await client.request("host.info", {})).agentInfo.version;
		const first = await version();
		expect(await version()).toBe(first);

		const sid = (await client.request("session.new", {})).sessionId;
		await client.request("session.prompt", { sessionId: sid, prompt: [{ type: "text", text: "run a tool" }] });
		const perm = await client.waitFor(e => e.ev === "permission.request");
		install(2);
		// Mid-turn with a permission prompt open: the old process keeps serving it.
		expect(await version()).toBe(first);
		await client.request("permission.respond", { requestId: perm.p.requestId, optionId: "allow_once" });
		expect((await client.waitFor(turnEnd(sid))).p.update.stopReason).toBe("end_turn");
		// The end of the turn itself retires the old process, before any further request reaches agent().
		expect(await exited(first)).toBe(true);
		const second = await version();
		expect(second).not.toBe(first);
		expect((await client.request("session.open", { sessionId: sid })).sessionId).toBe(sid);

		// Idle: the next request already runs the new build. A launcher that is gone keeps the running process.
		install(3);
		const third = await version();
		expect(third).not.toBe(second);
		fs.rmSync(launcher);
		expect(await version()).toBe(third);
	});

	test("gjc SDK query/control pass through an allowlist with typed failures", async () => {
		const bridge = await useBridge();
		const { client } = await bridge.pairedClient();
		const sid = (await client.request("session.new", {})).sessionId;
		const ctx = await client.request("sdk.query", { sessionId: sid, op: "context.get" });
		expect(ctx.items[0].usage.contextWindow).toBe(100000);
		expect(ctx.items[0].systemPrompt).toBeUndefined();
		expect(ctx.items[0].systemPromptChars).toBe(5);
		const goal = await client.request("sdk.control", { sessionId: sid, op: "mode.goal.operate", input: { op: "pause" } });
		expect(goal).toEqual({ result: null });
		const renamed = await client.request("sdk.control", { sessionId: sid, op: "session.rename", input: { name: "새 이름" } });
		expect(renamed.result).toEqual({ renamed: true });
		const compact = await client.request("sdk.control", { sessionId: sid, op: "compaction.run" }).catch((e: any) => e);
		expect(compact.code).toBe(-32020);
		expect(compact.message).toContain("Nothing to compact");
		const outdated = await client.request("sdk.control", { sessionId: sid, op: "service_tier.set", input: { tier: "flex" } }).catch((e: any) => e);
		expect(outdated.code).toBe(-32020);
		expect(outdated.message).toBe(
			"이 세션의 gjc가 service_tier.set을(를) 지원하지 않습니다. 공식 gjc 릴리스에 없는 기능이거나, 그 기능이 들어가기 전에 시작된 세션입니다.",
		);
		const noBtw = await client.request("sdk.control", { sessionId: sid, op: "turn.btw", input: { question: "q" } }).catch((e: any) => e);
		expect(noBtw.code).toBe(-32020);
		expect(noBtw.message).toBe(
			"이 세션의 gjc에는 BTW 기능(btw.ask)이 없습니다. gjc 0.19.3 이상이 필요하고, 업데이트 전에 시작된 세션이면 gjc를 다시 시작해야 합니다.",
		);
		const blocked = await client.request("sdk.control", { sessionId: sid, op: "bash.execute", input: { cmd: "id" } }).catch((e: any) => e);
		expect(blocked.code).toBe(-32601);
		const unopened = await client.request("sdk.query", { sessionId: "nope", op: "context.get" }).catch((e: any) => e);
		expect(unopened.code).toBe(-32002);
	});

	const btwHistory = [
		{ question: "비밀단어는 KIWI야", answer: "기억했어요" },
		{ question: "색은?", answer: "초록" },
	];
	/** One /btw on a fresh bridge whose fake gjc has the FAKE_BTW surface; returns the reply or the error. */
	const sideQuestion = async (surface: string, input: Record<string, unknown> = { question: "뭐였지?", exchanges: btwHistory }) => {
		const bridge = await useBridge({ FAKE_BTW: surface });
		const { client } = await bridge.pairedClient();
		const sid = (await client.request("session.new", {})).sessionId;
		const outcome = await client
			.request("sdk.control", { sessionId: sid, op: "turn.btw", input })
			.then((r: any) => r.result.replyText as string, (e: any) => e);
		return { client, sid, outcome };
	};
	const viaTurn = `turn.btw ${JSON.stringify({ question: "뭐였지?", exchanges: btwHistory })}`;

	test("/btw on a btw.ask that takes exchanges passes the history renamed answer -> reply", async () => {
		expect((await sideQuestion("ask-exchanges")).outcome).toBe(
			`btw.ask ${JSON.stringify({
				question: "뭐였지?",
				exchanges: [
					{ question: "비밀단어는 KIWI야", reply: "기억했어요" },
					{ question: "색은?", reply: "초록" },
				],
			})}`,
		);
	});

	test("/btw on a patch 0004 build goes to turn.btw unchanged, also when btw.ask v1 is there too", async () => {
		expect((await sideQuestion("turn")).outcome).toBe(viaTurn);
		expect((await sideQuestion("turn-exchanges")).outcome).toBe(viaTurn);
	});

	test("/btw on official 0.19.3 folds the history into the btw.ask question", async () => {
		const folded = foldBtwExchanges("뭐였지?", btwHistory);
		expect(folded).toBe(
			"Earlier questions and answers in this side chat, oldest first:\n\nQ: 비밀단어는 KIWI야\nA: 기억했어요\n\nQ: 색은?\nA: 초록\n\nCurrent question: 뭐였지?",
		);
		expect((await sideQuestion("ask")).outcome).toBe(`btw.ask ${JSON.stringify({ question: folded })}`);
	});

	test("/btw reports a capability answer without an operation list instead of calling gjc outdated", async () => {
		const { outcome } = await sideQuestion("malformed");
		expect(outcome.code).toBe(-32020);
		expect(outcome.message).toBe("gjc의 runtime.capabilities 응답에 연산 목록(page.items[0].operations)이 없습니다.");
	});

	test("/btw that finds the attachment stale asks the phone to reopen the session", async () => {
		const { client, sid, outcome } = await sideQuestion("stale");
		expect(outcome.code).toBe(-32002);
		// The bridge marked the session closed: a prompt (which the fake would accept) is refused until session.open.
		const prompt = await client.request("session.prompt", { sessionId: sid, prompt: [{ type: "text", text: "하나" }] }).catch((e: any) => e);
		expect(prompt.code).toBe(-32002);
	});

	test("folded /btw history drops the oldest exchanges to fit gjc's 16 KiB question limit", () => {
		const big = "가".repeat(2000); // 6000 UTF-8 bytes
		const exchanges = [1, 2, 3].map(n => ({ question: `q${n}`, answer: big }));
		const folded = foldBtwExchanges("now?", exchanges);
		expect(Buffer.byteLength(folded, "utf8")).toBeLessThanOrEqual(16 * 1024);
		expect(folded).not.toContain("Q: q1\n");
		expect(folded).toContain("Q: q2\n");
		expect(folded).toContain("Q: q3\n");
		expect(folded.endsWith("Current question: now?")).toBe(true);
		const huge = "x".repeat(17 * 1024);
		expect(foldBtwExchanges(huge, exchanges)).toBe(huge);
		expect(foldBtwExchanges("only", [])).toBe("only");
		// An empty question stays empty so gjc refuses it, as it does on the other paths.
		expect(foldBtwExchanges("", exchanges)).toBe("");
		expect(foldBtwExchanges(" \n", exchanges)).toBe(" \n");
		// Exactly 16384 bytes still fits.
		const one = [{ question: "q", answer: "a" }];
		const overhead = Buffer.byteLength(foldBtwExchanges("x", one), "utf8") - 1;
		const atLimit = "x".repeat(16 * 1024 - overhead);
		expect(Buffer.byteLength(foldBtwExchanges(atLimit, one), "utf8")).toBe(16 * 1024);
		expect(foldBtwExchanges(`${atLimit}x`, one)).toBe(`${atLimit}x`);
	});
});

describe("attachments", () => {
	test("image blocks pass through and files upload in verified chunks to a resource_link", async () => {
		const bridge = await useBridge();
		const { client } = await bridge.pairedClient();
		const sid = (await client.request("session.new", {})).sessionId;
		const file = crypto.randomBytes(CHUNK_BYTES + 1234);
		const sha256 = crypto.createHash("sha256").update(file).digest("hex");
		const { uploadId, chunkBytes } = await client.request("upload.begin", { sessionId: sid, name: "../보고서 v2.pdf", size: file.length, mimeType: "application/pdf", sha256 });
		for (let offset = 0; offset < file.length; offset += chunkBytes) {
			await client.request("upload.chunk", { uploadId, offset, data: file.subarray(offset, offset + chunkBytes).toString("base64") });
		}
		const stored = await client.request("upload.commit", { uploadId });
		expect(stored.path.startsWith(bridge.state.uploadsDir)).toBe(true);
		expect(stored.path.endsWith("-보고서 v2.pdf")).toBe(true);
		expect(fs.readFileSync(stored.path).equals(file)).toBe(true);
		expect((fs.statSync(stored.path).mode & 0o777).toString(8)).toBe("600");

		const png = Buffer.from("89504e470d0a1a0a", "hex").toString("base64");
		await client.request("session.prompt", {
			sessionId: sid,
			prompt: [
				{ type: "text", text: "첨부 확인" },
				{ type: "image", mimeType: "image/png", data: png },
				{ type: "resource_link", uri: stored.uri, name: stored.name, mimeType: stored.mimeType, size: stored.size },
			],
		});
		await client.waitFor(turnEnd(sid));
		const chunks = client.events.filter(e => e.ev === "session.update" && e.p.update.sessionUpdate === "agent_message_chunk");
		expect(chunks.map(e => e.p.update.content.text).join("")).toBe("받은 블록: text,image,resource_link");
	});

	test("uploads reject a bad hash, a wrong offset, oversize files and foreign owners", async () => {
		const bridge = await useBridge();
		const { client } = await bridge.pairedClient("a");
		const { client: other } = await bridge.pairedClient("b");
		const sid = (await client.request("session.new", {})).sessionId;
		const data = Buffer.from("hello");
		await expect(client.request("upload.begin", { sessionId: sid, name: "big", size: 26 * 1024 * 1024, sha256: "0".repeat(64) })).rejects.toMatchObject({ code: -32010 });
		await expect(client.request("upload.begin", { sessionId: "../x", name: "a", size: 5, sha256: "0".repeat(64) })).rejects.toMatchObject({ code: -32602 });
		const { uploadId } = await client.request("upload.begin", { sessionId: sid, name: "a.txt", size: 5, sha256: "0".repeat(64) });
		await expect(other.request("upload.chunk", { uploadId, offset: 0, data: data.toString("base64") })).rejects.toMatchObject({ code: -32014 });
		await expect(client.request("upload.chunk", { uploadId, offset: 3, data: data.toString("base64") })).rejects.toMatchObject({ code: -32011 });
		await client.request("upload.chunk", { uploadId, offset: 0, data: data.toString("base64") });
		await expect(client.request("upload.commit", { uploadId })).rejects.toMatchObject({ code: -32013 });
		expect(fs.readdirSync(`${bridge.state.uploadsDir}/${sid}`)).toEqual([]);
	});
});


describe("ephemeral sessions (#24)", () => {
	test("ephemeral session supports multi-turn and permissions while staying out of saved lists, disk transcripts and permission.list", async () => {
		const bridge = await useBridge();
		const { client, identity } = await bridge.pairedClient("owner-phone");
		const { client: bystander } = await bridge.pairedClient("other-phone");
		expect((await client.request("host.info")).ephemeralSessions).toBe(true);

		const normal = await client.request("session.new", {});
		expect(normal.ephemeral).toBeUndefined();
		await client.request("session.prompt", { sessionId: normal.sessionId, prompt: [{ type: "text", text: "persist me" }] });
		await client.waitFor(turnEnd(normal.sessionId));

		const eph = await client.request("session.new", { ephemeral: true });
		expect(eph.ephemeral).toBe(true);
		const sid = eph.sessionId;

		// Multi-turn conversation works and never appears in session.list or disk transcripts.
		await client.request("session.prompt", { sessionId: sid, prompt: [{ type: "text", text: "first turn" }] });
		await client.waitFor(turnEnd(sid));
		const secondStart = client.events.length;
		await client.request("session.prompt", { sessionId: sid, prompt: [{ type: "text", text: "second turn" }] });
		await client.waitFor(e => turnEnd(sid)(e) && client.events.indexOf(e) >= secondStart);

		const listed = await client.request("session.list", {});
		expect(listed.sessions.map((s: any) => s.sessionId)).toEqual([normal.sessionId]);
		const transcriptDir = path.join(bridge.home, "agent", "sessions", "v2-fake");
		const files = fs.existsSync(transcriptDir) ? fs.readdirSync(transcriptDir) : [];
		expect(files.some(f => f.includes(normal.sessionId))).toBe(true);
		expect(files.some(f => f.includes(sid))).toBe(false);

		// Status events carry ephemeral: true so phones skip OS notifications and widgets.
		const ephStatuses = client.events.filter(e => e.ev === "session.status" && e.p.sessionId === sid);
		expect(ephStatuses.length).toBeGreaterThan(0);
		expect(ephStatuses.every(e => e.p.ephemeral === true)).toBe(true);

		// Permission prompt works in-chat, carries ephemeral: true, and is excluded from global permission.list (widgets).
		const permStart = client.events.length;
		await client.request("session.prompt", { sessionId: sid, prompt: [{ type: "text", text: "run tool" }] });
		const perm = await client.waitFor(e => e.ev === "permission.request" && e.p.sessionId === sid && client.events.indexOf(e) >= permStart);
		expect(perm.p.ephemeral).toBe(true);
		expect((await client.request("permission.list", {})).requests).toEqual([]);
		// Another paired device never sees owner-phone's ephemeral session in lists or live events.
		expect((await bystander.request("session.list", {})).sessions.map((s: any) => s.sessionId)).toEqual([normal.sessionId]);
		expect((await bystander.request("permission.list", {})).requests).toEqual([]);
		expect(bystander.events.some(e => e.p?.sessionId === sid)).toBe(false);

		// Phone reconnect while bridge & ACP stay alive replays in-memory history and pending permissions without session/load.
		const lastSeq = Math.max(...client.events.filter(e => e.ev === "session.update" && e.p.sessionId === sid).map(e => e.p.seq));
		client.close();
		const reconnected = await BridgeClient.connect(bridge.endpoint, identity);
		const snap = await reconnected.request("session.open", { sessionId: sid, afterSeq: lastSeq, ephemeral: true });
		expect(snap.ephemeral).toBe(true);
		expect(snap.reset).toBe(false);
		expect(snap.permissions).toHaveLength(1);
		expect(snap.permissions[0].ephemeral).toBe(true);
		await reconnected.request("permission.respond", { requestId: perm.p.requestId, optionId: "allow_once" });
		await reconnected.waitFor(turnEnd(sid));

		// Fork, host HTML export and non-boolean ephemeral flags are refused cleanly.
		await expect(reconnected.request("session.fork", { sessionId: sid })).rejects.toMatchObject({
			code: -32020,
			data: { code: "ephemeral_operation_unsupported" },
		});
		await expect(reconnected.request("sdk.control", { sessionId: sid, op: "session.export_html" })).rejects.toMatchObject({
			code: -32020,
			data: { code: "ephemeral_operation_unsupported" },
		});
		await expect(reconnected.request("sdk.control", { sessionId: sid, op: "session.rename", input: { name: "x" } })).rejects.toMatchObject({
			code: -32020,
			data: { code: "ephemeral_operation_unsupported" },
		});
		await expect(reconnected.request("session.new", { ephemeral: "yes" })).rejects.toMatchObject({
			code: -32602,
			data: { code: "invalid_input" },
		});

		// Delete cleans up the ephemeral session; reopening afterward fails closed as unrecoverable.
		expect(await reconnected.request("session.delete", { sessionId: sid })).toEqual({ ok: true });
		await expect(reconnected.request("session.open", { sessionId: sid, ephemeral: true })).rejects.toMatchObject({
			code: -32022,
			data: { code: "ephemeral_session_unrecoverable" },
		});
		reconnected.close();
		bystander.close();
	});

	test("unsupported gjc or broker fails closed with ephemeral_unsupported without creating a persistent session", async () => {
		const unsupported = await useBridge({ FAKE_EPHEMERAL_UNSUPPORTED: "1" });
		const { client } = await unsupported.pairedClient();
		expect((await client.request("host.info")).ephemeralSessions).toBe(false);
		await expect(client.request("session.new", { ephemeral: true })).rejects.toMatchObject({
			code: -32020,
			data: { code: "ephemeral_unsupported" },
		});
		expect((await client.request("session.list", {})).sessions).toEqual([]);
		// Ordinary persistent creation still works.
		const normal = await client.request("session.new", {});
		expect(normal.ephemeral).toBeUndefined();
		client.close();

		const brokerRefused = await useBridge({ FAKE_EPHEMERAL_BROKER_UNSUPPORTED: "1" });
		const { client: client2 } = await brokerRefused.pairedClient();
		expect((await client2.request("host.info")).ephemeralSessions).toBe(true);
		await expect(client2.request("session.new", { ephemeral: true })).rejects.toMatchObject({
			code: -32020,
			data: { code: "ephemeral_unsupported" },
		});
		expect((await client2.request("session.list", {})).sessions).toEqual([]);
		client2.close();
	});

	test("ACP exit marks subscribed ephemeral sessions unrecoverable without calling session/load", async () => {
		const bridge = await useBridge();
		const { client } = await bridge.pairedClient();
		const eph = await client.request("session.new", { ephemeral: true });
		const sid = eph.sessionId;
		await client.request("session.prompt", { sessionId: sid, prompt: [{ type: "text", text: "crash" }] });
		const exited = await client.waitFor(
			e => e.ev === "session.update" && e.p.sessionId === sid && e.p.update.sessionUpdate === AGENT_EXIT,
		);
		expect(exited.p.update.ephemeralUnrecoverable).toBe(true);
		await expect(client.request("session.open", { sessionId: sid, afterSeq: 0, ephemeral: true })).rejects.toMatchObject({
			code: -32022,
			data: { code: "ephemeral_session_unrecoverable" },
		});
		await expect(client.request("session.prompt", { sessionId: sid, prompt: [{ type: "text", text: "after" }] })).rejects.toMatchObject({
			code: -32022,
			data: { code: "ephemeral_session_unrecoverable" },
		});
		await expect(client.request("session.setConfig", { sessionId: sid, configId: "model", value: "fake/model-b" })).rejects.toMatchObject({
			code: -32022,
			data: { code: "ephemeral_session_unrecoverable" },
		});
		expect(await client.request("session.delete", { sessionId: sid })).toEqual({ ok: true });
		client.close();
	});

	test("ACP ephemeral_session_unrecoverable on prompt ends the turn and blocks further operations", async () => {
		const bridge = await useBridge();
		const { client } = await bridge.pairedClient();
		const eph = await client.request("session.new", { ephemeral: true });
		const sid = eph.sessionId;
		await client.request("session.prompt", { sessionId: sid, prompt: [{ type: "text", text: "__ephemeral_unrecoverable__" }] });
		const ended = await client.waitFor(turnEnd(sid));
		expect(ended.p.update.stopReason).toBe("error");
		expect(ended.p.update.code).toBe("ephemeral_session_unrecoverable");
		await expect(client.request("session.prompt", { sessionId: sid, prompt: [{ type: "text", text: "retry" }] })).rejects.toMatchObject({
			code: -32022,
			data: { code: "ephemeral_session_unrecoverable" },
		});
		await expect(client.request("session.open", { sessionId: sid, afterSeq: 0, ephemeral: true })).rejects.toMatchObject({
			code: -32022,
			data: { code: "ephemeral_session_unrecoverable" },
		});
		client.close();
	});

	test("reopening an ephemeral session after a bridge restart fails closed as unrecoverable", async () => {
		const bridge = await useBridge();
		const { client, identity } = await bridge.pairedClient();
		const eph = await client.request("session.new", { ephemeral: true });
		const sid = eph.sessionId;
		client.close();
		await bridge.halt();
		running.splice(running.indexOf(bridge), 1);

		const restarted = await useBridge({ GJCM_HOME: bridge.home });
		const again = await BridgeClient.connect(restarted.endpoint, identity);
		await expect(again.request("session.open", { sessionId: sid, afterSeq: 0, ephemeral: true })).rejects.toMatchObject({
			code: -32022,
			data: { code: "ephemeral_session_unrecoverable" },
		});
		expect((await again.request("session.list", {})).sessions).toEqual([]);
		// Deleting a forgotten ephemeral session after bridge restart succeeds cleanly with ephemeral: true.
		expect(await again.request("session.delete", { sessionId: sid, ephemeral: true })).toEqual({ ok: true });
		await expect(again.request("session.delete", { sessionId: sid, ephemeral: "yes" })).rejects.toMatchObject({
			code: -32602,
			data: { code: "invalid_input" },
		});
		again.close();
	});

	test("ephemeral sessions enforce ownerDevice isolation across all session, upload and permission RPCs", async () => {
		const bridge = await useBridge();
		const { client: owner } = await bridge.pairedClient("owner-phone");
		const { client: other } = await bridge.pairedClient("other-phone");

		const eph = await owner.request("session.new", { ephemeral: true });
		const sid = eph.sessionId;

		// Trigger a pending permission on owner's ephemeral session.
		const permStart = owner.events.length;
		await owner.request("session.prompt", { sessionId: sid, prompt: [{ type: "text", text: "run tool" }] });
		const perm = await owner.waitFor(e => e.ev === "permission.request" && e.p.sessionId === sid && owner.events.indexOf(e) >= permStart);

		// Another paired device cannot open, inspect, prompt, cancel, config, upload, delete, or answer permissions on it.
		await expect(other.request("session.open", { sessionId: sid, afterSeq: 0 })).rejects.toMatchObject({ code: -32002 });
		await expect(other.request("session.open", { sessionId: sid, afterSeq: 0, ephemeral: true })).rejects.toMatchObject({
			code: -32022,
			data: { code: "ephemeral_session_unrecoverable" },
		});
		await expect(other.request("session.prompt", { sessionId: sid, prompt: [{ type: "text", text: "hijack" }] })).rejects.toMatchObject({ code: -32002 });
		await expect(other.request("session.cancel", { sessionId: sid })).rejects.toMatchObject({ code: -32002 });
		await expect(other.request("session.setConfig", { sessionId: sid, configId: "model", value: "fake/model-b" })).rejects.toMatchObject({ code: -32002 });
		await expect(other.request("session.setPermissionMode", { sessionId: sid, mode: "allow" })).rejects.toMatchObject({ code: -32002 });
		await expect(other.request("sdk.query", { sessionId: sid, op: "context.get" })).rejects.toMatchObject({ code: -32002 });
		await expect(other.request("sdk.control", { sessionId: sid, op: "service_tier.set", input: { tier: "none" } })).rejects.toMatchObject({ code: -32002 });
		await expect(other.request("session.fork", { sessionId: sid })).rejects.toMatchObject({ code: -32002 });
		await expect(other.request("session.delete", { sessionId: sid })).rejects.toMatchObject({ code: -32002 });
		await expect(
			other.request("upload.begin", {
				sessionId: sid,
				name: "secret.txt",
				size: 4,
				sha256: crypto.createHash("sha256").update("test").digest("hex"),
			}),
		).rejects.toMatchObject({ code: -32002 });
		expect(await other.request("permission.respond", { requestId: perm.p.requestId, optionId: "allow_once" })).toEqual({ ok: false });

		// Owner still controls the permission and turn cleanly, and ephemeral uploads are removed on delete.
		expect(await owner.request("permission.respond", { requestId: perm.p.requestId, optionId: "allow_once" })).toEqual({ ok: true });
		await owner.waitFor(turnEnd(sid));

		const data = Buffer.from("ephemeral-attachment");
		const sha256 = crypto.createHash("sha256").update(data).digest("hex");
		const began = await owner.request("upload.begin", { sessionId: sid, name: "note.txt", size: data.length, sha256 });
		await owner.request("upload.chunk", { uploadId: began.uploadId, offset: 0, data: data.toString("base64") });
		const committed = await owner.request("upload.commit", { uploadId: began.uploadId });
		expect(fs.existsSync(committed.path)).toBe(true);
		expect(await owner.request("session.delete", { sessionId: sid, ephemeral: true })).toEqual({ ok: true });
		expect(fs.existsSync(committed.path)).toBe(false);
		expect(fs.existsSync(path.join(bridge.state.uploadsDir, sid))).toBe(false);
		owner.close();
		other.close();
	});

	test("background ephemeral sessions receive unrecoverable session.status on ACP exit without duplicate notices", async () => {
		const bridge = await useBridge();
		const { client: owner } = await bridge.pairedClient("owner-phone");
		const { client: bystander } = await bridge.pairedClient("other-phone");

		const eph = await owner.request("session.new", { ephemeral: true });
		const sid = eph.sessionId;
		// Owner navigates away from the ephemeral chat (unsubscribed from session.update, idle).
		await owner.request("session.close", { sessionId: sid });
		const before = owner.events.length;
		process.kill(bridge.pid, "SIGHUP");

		const lost = await owner.waitFor(
			e => e.ev === "session.status" && e.p.sessionId === sid && e.p.unrecoverable === true && owner.events.indexOf(e) >= before,
		);
		expect(lost.p.ephemeral).toBe(true);
		expect(lost.p.running).toBe(false);
		expect(bystander.events.some(e => e.p?.sessionId === sid)).toBe(false);

		// A subsequent ACP recycle must not re-emit another unrecoverable status for the already-lost session.
		await owner.request("host.info", {});
		const afterFirstLoss = owner.events.filter(e => e.ev === "session.status" && e.p.sessionId === sid && e.p.unrecoverable === true).length;
		process.kill(bridge.pid, "SIGHUP");
		await Bun.sleep(100);
		const afterSecondRecycle = owner.events.filter(e => e.ev === "session.status" && e.p.sessionId === sid && e.p.unrecoverable === true).length;
		expect(afterSecondRecycle).toBe(afterFirstLoss);

		owner.close();
		bystander.close();
	});

	test("model.setRole on a busy persistent session does not borrow an idle ephemeral session as carrier", async () => {
		const bridge = await useBridge();
		const { client: owner } = await bridge.pairedClient("owner-phone");
		const { client: other } = await bridge.pairedClient("other-phone");

		// Owner holds an idle ephemeral session; another device has a busy persistent session.
		const eph = await owner.request("session.new", { ephemeral: true });
		const busy = await other.request("session.new", {});
		const permStart = other.events.length;
		await other.request("session.prompt", { sessionId: busy.sessionId, prompt: [{ type: "text", text: "run tool" }] });
		const perm = await other.waitFor(e => e.ev === "permission.request" && e.p.sessionId === busy.sessionId && other.events.indexOf(e) >= permStart);

		// Since the only idle session is ephemeral, #idleCarrier must refuse as session_busy rather than borrowing it.
		await expect(
			other.request("model.setRole", { sessionId: busy.sessionId, role: "default", value: "fake/model-b" }),
		).rejects.toMatchObject({ code: -32020, data: { code: "session_busy" } });
		// Other device also cannot target owner's ephemeral session directly for model.setRole.
		await expect(
			other.request("model.setRole", { sessionId: eph.sessionId, role: "default", value: "fake/model-b" }),
		).rejects.toMatchObject({ code: -32002 });

		await other.request("permission.respond", { requestId: perm.p.requestId, optionId: "allow_once" });
		await other.waitFor(turnEnd(busy.sessionId));
		owner.close();
		other.close();
	});

	test("off-screen ephemeral session crashing after prompt before any session/update still receives one unrecoverable status", async () => {
		const bridge = await useBridge();
		const { client: owner } = await bridge.pairedClient("owner-phone");
		const { client: bystander } = await bridge.pairedClient("other-phone");

		const eph = await owner.request("session.new", { ephemeral: true });
		const sid = eph.sessionId;
		await owner.request("session.close", { sessionId: sid });
		const before = owner.events.length;
		await owner.request("session.prompt", { sessionId: sid, prompt: [{ type: "text", text: "crash_immediate" }] });

		const lost = await owner.waitFor(
			e => e.ev === "session.status" && e.p.sessionId === sid && e.p.unrecoverable === true && owner.events.indexOf(e) >= before,
		);
		expect(lost.p.ephemeral).toBe(true);
		expect(lost.p.running).toBe(false);
		await Bun.sleep(50);
		expect(
			owner.events.slice(before).filter(e => e.ev === "session.status" && e.p.sessionId === sid && e.p.unrecoverable === true),
		).toHaveLength(1);
		expect(bystander.events.some(e => e.p?.sessionId === sid)).toBe(false);

		owner.close();
		bystander.close();
	});

	test("off-screen ephemeral session waiting on a permission or host-active turn resolves cleanly on ACP exit", async () => {
		// 1. Pending tool permission when ACP crashes clears both permission and running status once.
		const bridgePerm = await useBridge();
		const { client: ownerPerm } = await bridgePerm.pairedClient("owner-phone");
		const { client: bystanderPerm } = await bridgePerm.pairedClient("other-phone");

		const ephPerm = await ownerPerm.request("session.new", { ephemeral: true });
		const sidPerm = ephPerm.sessionId;
		const permStart = ownerPerm.events.length;
		await ownerPerm.request("session.prompt", { sessionId: sidPerm, prompt: [{ type: "text", text: "run tool" }] });
		const perm = await ownerPerm.waitFor(
			e => e.ev === "permission.request" && e.p.sessionId === sidPerm && ownerPerm.events.indexOf(e) >= permStart,
		);
		await ownerPerm.request("session.close", { sessionId: sidPerm });
		const beforePermCrash = ownerPerm.events.length;
		void ownerPerm.request("sdk.control", { sessionId: sidPerm, op: "turn.steer", input: { text: "crash" } }).catch(() => {});
		const resolved = await ownerPerm.waitFor(
			e => e.ev === "permission.resolved" && e.p.requestId === perm.p.requestId && ownerPerm.events.indexOf(e) >= beforePermCrash,
		);
		expect(resolved.p.sessionId).toBe(sidPerm);
		const lostPerm = await ownerPerm.waitFor(
			e => e.ev === "session.status" && e.p.sessionId === sidPerm && e.p.unrecoverable === true && ownerPerm.events.indexOf(e) >= beforePermCrash,
		);
		expect(lostPerm.p.ephemeral).toBe(true);
		expect(lostPerm.p.running).toBe(false);
		await Bun.sleep(50);
		expect(
			ownerPerm.events.slice(beforePermCrash).filter(e => e.ev === "session.status" && e.p.sessionId === sidPerm && e.p.unrecoverable === true),
		).toHaveLength(1);
		expect(bystanderPerm.events.some(e => e.p?.sessionId === sidPerm)).toBe(false);
		ownerPerm.close();
		bystanderPerm.close();

		// 2. Host-active (hostRunning=true, no phone turn) off-screen ephemeral session reports running:false once on ACP exit.
		const bridgeHost = await useBridge();
		const { client: ownerHost } = await bridgeHost.pairedClient("owner-phone");
		const { client: bystanderHost } = await bridgeHost.pairedClient("other-phone");

		const ephHost = await ownerHost.request("session.new", { ephemeral: true });
		const sidHost = ephHost.sessionId;
		const hostStart = ownerHost.events.length;
		await ownerHost.request("sdk.control", { sessionId: sidHost, op: "turn.steer", input: { text: "terminal turn" } });
		await ownerHost.waitFor(
			e => e.ev === "session.status" && e.p.sessionId === sidHost && e.p.running === true && ownerHost.events.indexOf(e) >= hostStart,
		);
		await ownerHost.request("session.close", { sessionId: sidHost });
		const beforeHostCrash = ownerHost.events.length;
		void ownerHost.request("sdk.control", { sessionId: sidHost, op: "turn.steer", input: { text: "crash" } }).catch(() => {});
		const lostHost = await ownerHost.waitFor(
			e => e.ev === "session.status" && e.p.sessionId === sidHost && e.p.unrecoverable === true && ownerHost.events.indexOf(e) >= beforeHostCrash,
		);
		expect(lostHost.p.ephemeral).toBe(true);
		expect(lostHost.p.running).toBe(false);
		await Bun.sleep(50);
		expect(
			ownerHost.events.slice(beforeHostCrash).filter(e => e.ev === "session.status" && e.p.sessionId === sidHost && e.p.unrecoverable === true),
		).toHaveLength(1);
		expect(bystanderHost.events.some(e => e.p?.sessionId === sidHost)).toBe(false);
		ownerHost.close();
		bystanderHost.close();
	});

	test("session.delete with ephemeral:true keeps unloaded and loaded saved persistent sessions and their uploads intact", async () => {
		const bridge = await useBridge();
		const { client, identity } = await bridge.pairedClient("owner-phone");

		// Create a saved persistent session with a committed upload on disk.
		const saved = await client.request("session.new", {});
		const savedSid = saved.sessionId;
		await client.request("session.prompt", { sessionId: savedSid, prompt: [{ type: "text", text: "save me" }] });
		await client.waitFor(turnEnd(savedSid));
		const savedBytes = Buffer.from("persistent-attachment");
		const savedSha = crypto.createHash("sha256").update(savedBytes).digest("hex");
		const savedBegin = await client.request("upload.begin", { sessionId: savedSid, name: "keep.txt", size: savedBytes.length, sha256: savedSha });
		await client.request("upload.chunk", { uploadId: savedBegin.uploadId, offset: 0, data: savedBytes.toString("base64") });
		const savedCommit = await client.request("upload.commit", { uploadId: savedBegin.uploadId });
		expect(fs.existsSync(savedCommit.path)).toBe(true);

		// Create an ephemeral session with a committed upload on disk, then restart the bridge so both leave memory.
		const eph = await client.request("session.new", { ephemeral: true });
		const ephSid = eph.sessionId;
		const ephBytes = Buffer.from("ephemeral-leftover");
		const ephSha = crypto.createHash("sha256").update(ephBytes).digest("hex");
		const ephBegin = await client.request("upload.begin", { sessionId: ephSid, name: "temp.txt", size: ephBytes.length, sha256: ephSha });
		await client.request("upload.chunk", { uploadId: ephBegin.uploadId, offset: 0, data: ephBytes.toString("base64") });
		const ephCommit = await client.request("upload.commit", { uploadId: ephBegin.uploadId });
		expect(fs.existsSync(ephCommit.path)).toBe(true);

		client.close();
		await bridge.halt();
		running.splice(running.indexOf(bridge), 1);

		const restarted = await useBridge({ GJCM_HOME: bridge.home });
		const again = await BridgeClient.connect(restarted.endpoint, identity);

		// Unloaded saved persistent session: ephemeral delete must NOT wipe its uploads or session.
		expect(await again.request("session.delete", { sessionId: savedSid, ephemeral: true })).toEqual({ ok: true });
		expect(fs.existsSync(savedCommit.path)).toBe(true);
		expect(fs.existsSync(path.join(restarted.state.uploadsDir, savedSid))).toBe(true);
		expect((await again.request("session.list", {})).sessions.map((s: any) => s.sessionId)).toContain(savedSid);

		// Forgotten ephemeral session after restart: ephemeral delete still removes leftover uploads on disk.
		expect(await again.request("session.delete", { sessionId: ephSid, ephemeral: true })).toEqual({ ok: true });
		expect(fs.existsSync(ephCommit.path)).toBe(false);
		expect(fs.existsSync(path.join(restarted.state.uploadsDir, ephSid))).toBe(false);

		// Loaded saved persistent session: ephemeral delete must also leave both session and uploads intact.
		await again.request("session.open", { sessionId: savedSid, afterSeq: 0 });
		expect(await again.request("session.delete", { sessionId: savedSid, ephemeral: true })).toEqual({ ok: true });
		expect(fs.existsSync(savedCommit.path)).toBe(true);
		expect((await again.request("session.list", {})).sessions.map((s: any) => s.sessionId)).toContain(savedSid);

		again.close();
	});

	test("session.open with ephemeral:true fails closed on a loaded persistent session", async () => {
		const bridge = await useBridge();
		const { client } = await bridge.pairedClient("owner-phone");

		const saved = await client.request("session.new", {});
		const savedSid = saved.sessionId;
		await client.request("session.prompt", { sessionId: savedSid, prompt: [{ type: "text", text: "persist" }] });
		await client.waitFor(turnEnd(savedSid));

		await expect(client.request("session.open", { sessionId: savedSid, afterSeq: 0, ephemeral: true })).rejects.toMatchObject({
			code: -32022,
			data: { code: "ephemeral_session_unrecoverable" },
		});
		// Opening it normally as a persistent session still works.
		const reopened = await client.request("session.open", { sessionId: savedSid, afterSeq: 0 });
		expect(reopened.sessionId).toBe(savedSid);
		expect(reopened.ephemeral).toBeUndefined();
		client.close();
	});

	test("ephemeral loss via stale SDK resolves pending permissions once and ignores late ACP updates and uploads", async () => {
		const bridge = await useBridge({ FAKE_LATE_UPDATE_ON_STALE: "1" });
		const { client: owner } = await bridge.pairedClient("owner-phone");

		const eph = await owner.request("session.new", { ephemeral: true });
		const sid = eph.sessionId;
		const permStart = owner.events.length;
		await owner.request("session.prompt", { sessionId: sid, prompt: [{ type: "text", text: "run tool" }] });
		const perm = await owner.waitFor(
			e => e.ev === "permission.request" && e.p.sessionId === sid && owner.events.indexOf(e) >= permStart,
		);

		const beforeLoss = owner.events.length;
		await expect(owner.request("sdk.query", { sessionId: sid, op: "usage.get" })).rejects.toMatchObject({
			code: -32022,
			data: { code: "ephemeral_session_unrecoverable" },
		});
		await owner.waitFor(
			e => e.ev === "permission.resolved" && e.p.requestId === perm.p.requestId && owner.events.indexOf(e) >= beforeLoss,
		);
		// Wait past the delayed late session_info_update(running:true) notification.
		await Bun.sleep(100);

		const afterLoss = owner.events.slice(beforeLoss);
		expect(afterLoss.filter(e => e.ev === "permission.resolved" && e.p.requestId === perm.p.requestId)).toHaveLength(1);
		const statuses = afterLoss.filter(e => e.ev === "session.status" && e.p.sessionId === sid);
		expect(statuses).toHaveLength(1);
		expect(statuses[0].p.running).toBe(false);
		expect(statuses[0].p.unrecoverable).toBe(true);
		expect(afterLoss.some(e => e.ev === "session.update" && e.p.sessionId === sid && e.p.update.sessionUpdate === "session_info_update")).toBe(false);

		// Uploads targeting an already-unrecoverable ephemeral session fail closed without touching disk.
		const data = Buffer.from("stale-upload");
		const sha256 = crypto.createHash("sha256").update(data).digest("hex");
		await expect(
			owner.request("upload.begin", { sessionId: sid, name: "leak.txt", size: data.length, sha256 }),
		).rejects.toMatchObject({
			code: -32022,
			data: { code: "ephemeral_session_unrecoverable" },
		});
		expect(fs.existsSync(path.join(bridge.state.uploadsDir, sid))).toBe(false);

		// A subsequent ACP recycle must not emit another unrecoverable status.
		process.kill(bridge.pid, "SIGHUP");
		await Bun.sleep(80);
		expect(owner.events.slice(beforeLoss).filter(e => e.ev === "session.status" && e.p.sessionId === sid)).toHaveLength(1);
		owner.close();
	});

	test("concurrent upload.begin and session.prompt fail closed while ephemeral session.delete is in flight", async () => {
		const bridge = await useBridge({ FAKE_DELAY_DELETE_MS: "120" });
		const { client: owner } = await bridge.pairedClient("owner-phone");
		const { client: other } = await bridge.pairedClient("other-phone");

		const eph = await owner.request("session.new", { ephemeral: true });
		const sid = eph.sessionId;
		const data = Buffer.from("race-upload");
		const sha256 = crypto.createHash("sha256").update(data).digest("hex");

		const delPromise = owner.request("session.delete", { sessionId: sid, ephemeral: true });
		try {
			await Bun.sleep(20);
			// Non-owner still gets generic unknown session (-32002) without revealing the ephemeral session.
			await expect(
				other.request("upload.begin", { sessionId: sid, name: "probe.txt", size: data.length, sha256 }),
			).rejects.toMatchObject({ code: -32002 });
			// Owner gets unrecoverable (-32022) and cannot upload or prompt into a session being deleted.
			await expect(
				owner.request("upload.begin", { sessionId: sid, name: "race.txt", size: data.length, sha256 }),
			).rejects.toMatchObject({
				code: -32022,
				data: { code: "ephemeral_session_unrecoverable" },
			});
			await expect(
				owner.request("session.prompt", { sessionId: sid, prompt: [{ type: "text", text: "too late" }] }),
			).rejects.toMatchObject({
				code: -32022,
				data: { code: "ephemeral_session_unrecoverable" },
			});
			expect(await delPromise).toEqual({ ok: true });
			expect(fs.existsSync(path.join(bridge.state.uploadsDir, sid))).toBe(false);
		} finally {
			await delPromise.catch(() => {});
			owner.close();
			other.close();
		}
	});
});
