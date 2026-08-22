/**
 * system.ts — the real, Node-backed implementations of the injected seams.
 *
 * Everything platform-specific lives here so discovery.ts, mcp-client.ts, and
 * bridge.ts stay pure and testable. The `ws` package is used for the socket
 * because the handshake needs a custom Authorization header, which the WHATWG
 * WebSocket constructor cannot set.
 */

import { readdir, readFile, stat } from "node:fs/promises";
import { createConnection } from "node:net";
import { homedir } from "node:os";
import WebSocket from "ws";
import type { DiscoveryDeps, RpcSocket, SocketFactory } from "./types.js";

function probeTcp(host: string, port: number, timeoutMs = 500): Promise<boolean> {
	return new Promise((resolve) => {
		const socket = createConnection({ host, port, timeout: timeoutMs });
		socket.on("connect", () => {
			socket.destroy();
			resolve(true);
		});
		socket.on("error", () => resolve(false));
		socket.on("timeout", () => {
			socket.destroy();
			resolve(false);
		});
	});
}

export const systemDiscoveryDeps: DiscoveryDeps = {
	readdir: (dir) => readdir(dir),
	readFile: (path) => readFile(path, "utf-8"),
	stat: async (path) => ({ mtimeMs: (await stat(path)).mtimeMs }),
	isPidAlive: (pid) => {
		try {
			process.kill(pid, 0);
			return true;
		} catch {
			return false;
		}
	},
	probeTcp,
	homedir,
	env: (name) => process.env[name],
	cwd: () => process.cwd(),
};

/** A SocketFactory backed by the `ws` package (needed for the auth header). */
export const wsSocketFactory: SocketFactory = (url, opts): RpcSocket => {
	const socket = new WebSocket(url, opts.protocols, { headers: opts.headers });
	return {
		send: (data) => socket.send(data),
		close: () => socket.close(),
		onOpen: (cb) => socket.on("open", cb),
		onMessage: (cb) => socket.on("message", (data: unknown) => cb(String(data))),
		onClose: (cb) => socket.on("close", cb),
		onError: (cb) => socket.on("error", cb),
	};
};
