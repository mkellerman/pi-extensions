import { describe, expect, it } from "vitest";
import { nodeCommandRunner, OwnedProcessManager } from "../src/host.ts";

describe("nodeCommandRunner", () => {
	it("executes an argv array without a shell and captures output", async () => {
		const result = await nodeCommandRunner.run(process.execPath, ["-e", "console.log(process.argv[1])", "hello;echo-not-a-shell"], {
			cwd: process.cwd(),
			timeoutMs: 5_000,
		});
		expect(result.exitCode).toBe(0);
		expect(result.stdout.trim()).toBe("hello;echo-not-a-shell");
		expect(result.argv).toEqual([process.execPath, "-e", "console.log(process.argv[1])", "hello;echo-not-a-shell"]);
	});

	it("caps combined subprocess output", async () => {
		const result = await nodeCommandRunner.run(process.execPath, ["-e", "process.stdout.write('x'.repeat(5000))"], {
			cwd: process.cwd(),
			maxOutputBytes: 1_024,
		});
		expect(result.stdout).toHaveLength(1_024);
		expect(result.truncated).toBe(true);
	});
});

describe("OwnedProcessManager", () => {
	it("tracks extension-owned output and detected lifecycle", async () => {
		const manager = new OwnedProcessManager();
		const started = manager.start(process.execPath, ["-e", "console.log('listening on http://localhost:4312')"], process.cwd());
		expect(started.id).toBe("dev-1");
		await expect.poll(() => manager.list()[0]?.stdout).toContain("4312");
		await expect.poll(() => manager.list()[0]?.exitCode).toBe(0);
	});

	it("stops only processes owned by the manager", async () => {
		const manager = new OwnedProcessManager();
		const started = manager.start(process.execPath, ["-e", "setInterval(() => {}, 1000)"], process.cwd());
		expect(manager.stop("missing")).toBe(false);
		expect(manager.stop(started.id)).toBe(true);
		await expect.poll(() => manager.list()[0]?.signal).toBe("SIGTERM");
	});
});
