/**
 * Test clients connect with the `ws` package, not Bun's built-in WebSocket client (#161). On instabox runners
 * (Bun 1.4.4) and GitHub Actions (Bun 1.4.5) the built-in client handed `message` events to JavaScript out of the
 * order their frames arrived in, in about 1 of 5 `bun test test/bridge.test.ts` runs: a loopback capture of a
 * failing run showed every frame counter in order on the wire, while `BridgeClient` saw counter 8 after 9 and failed
 * with "replayed or reordered frame" or a dropped connection. With `ws` the same runners passed 36 of 36.
 *
 * It is imported by path: Bun resolves the bare `ws` specifier to its own built-in replacement. Only this test
 * process is affected; the bridges the tests start run in child processes and serve with `Bun.serve` as in production.
 */
// @ts-expect-error The ws package ships no types, and the tests use it only through the WHATWG WebSocket surface.
import NodeWebSocket from "../node_modules/ws/index.js";

globalThis.WebSocket = NodeWebSocket as unknown as typeof WebSocket;
