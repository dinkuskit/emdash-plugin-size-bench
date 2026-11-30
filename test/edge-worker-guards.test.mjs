import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const register = fileURLToPath(new URL("./register-hooks.mjs", import.meta.url));
const drive = fileURLToPath(new URL("./drive-edge-worker.mjs", import.meta.url));

function driveWorker(requestUrl, timeoutMs = 2000) {
	return new Promise((resolve) => {
		const child = spawn(process.execPath, ["--import", register, drive, requestUrl], { cwd: root });
		let stdout = "";
		let stderr = "";
		child.stdout.on("data", (d) => {
			stdout += d;
		});
		child.stderr.on("data", (d) => {
			stderr += d;
		});
		const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
		child.on("close", (code, signal) => {
			clearTimeout(timer);
			resolve({ code, signal, stdout, stderr });
		});
	});
}

test("edge worker rejects a path-like payload before touching assets", async () => {
	const r = await driveWorker("https://bench.test/run?payload=../secret&cold=1&warm=0&cpuMs=50");
	assert.equal(r.code, 0, r.stderr);
	const body = JSON.parse(r.stdout);
	assert.equal(body.status, 400);
	assert.equal(body.assets, 0);
	assert.equal(body.gets, 0);
});

test("edge worker rejects a non-finite cold count before loading an isolate", async () => {
	const r = await driveWorker("https://bench.test/run?payload=tiny&cold=Infinity&warm=0&cpuMs=50");
	assert.equal(r.code, 0, r.stderr);
	const body = JSON.parse(r.stdout);
	assert.equal(body.status, 400);
	assert.equal(body.gets, 0);
});

test("edge worker rejects a non-finite cpuMs instead of loading with it", async () => {
	const r = await driveWorker("https://bench.test/run?payload=tiny&cold=1&warm=0&cpuMs=NaN");
	assert.equal(r.code, 0, r.stderr);
	const body = JSON.parse(r.stdout);
	assert.equal(body.status, 400);
	assert.equal(body.gets, 0);
});

test("edge worker still runs a normal tiny load", async () => {
	const r = await driveWorker("https://bench.test/run?payload=tiny&cold=1&warm=0&cpuMs=50");
	assert.equal(r.code, 0, r.stderr);
	const body = JSON.parse(r.stdout);
	assert.equal(body.status, 200);
	assert.equal(body.gets, 1);
	const parsed = JSON.parse(body.body);
	assert.equal(parsed.cold.length, 1);
	assert.equal(parsed.cold[0].error, null);
});
