import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdtempSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const script = fileURLToPath(new URL("../edge/run-edge.mjs", import.meta.url));

function listen(handler) {
	const server = createServer(handler);
	server.requestTimeout = 0;
	return new Promise((resolve) => {
		server.listen(0, "127.0.0.1", () => resolve(server));
	});
}

function runEdge(url, env, timeoutMs = 15000) {
	return new Promise((resolve) => {
		const t0 = Date.now();
		const child = spawn(process.execPath, [script, url], { cwd: root, env: { ...process.env, ...env } });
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
			resolve({ code, signal, stdout, stderr, ms: Date.now() - t0 });
		});
	});
}

function rows(dir) {
	const file = join(dir, "edge.jsonl");
	if (!existsSync(file)) return [];
	return readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
}

test("bisect probes the 30s ceiling and keeps it when that is the first success", async () => {
	const seen = [];
	const server = await listen((req, res) => {
		const url = new URL(req.url, "http://127.0.0.1");
		if (url.pathname === "/index.json") {
			res.end("[]");
			return;
		}
		const cpuMs = Number(url.searchParams.get("cpuMs"));
		seen.push(cpuMs);
		const ok = cpuMs >= 30000;
		const sample = ok ? { ms: 5 } : { ms: 5, error: "Worker exceeded CPU time limit." };
		const cold = Number(url.searchParams.get("cold") ?? 3);
		res.setHeader("content-type", "application/json");
		res.end(JSON.stringify({ cold: Array.from({ length: cold }, () => ({ ...sample })), warm: [], colo: "TST" }));
	});
	const dir = mkdtempSync(join(tmpdir(), "edge-bisect-"));
	try {
		const r = await runEdge(`http://127.0.0.1:${server.address().port}`, { MODE: "bisect", ONLY: "tiny", RESULTS_DIR: dir });
		assert.equal(r.code, 0, r.stderr);
		assert.ok(seen.includes(30000));
		const row = rows(dir).find((x) => x.suite === "edge-bisect");
		assert.equal(row.minCpuMs, 30000);
		assert.equal(row.note, null);
	} finally {
		server.close();
	}
});

test("bisect records a real 30s failure instead of stopping at 25.6s", async () => {
	const seen = [];
	const server = await listen((req, res) => {
		const url = new URL(req.url, "http://127.0.0.1");
		if (url.pathname === "/index.json") {
			res.end("[]");
			return;
		}
		const cpuMs = Number(url.searchParams.get("cpuMs"));
		seen.push(cpuMs);
		const cold = Number(url.searchParams.get("cold") ?? 3);
		res.setHeader("content-type", "application/json");
		res.end(JSON.stringify({
			cold: Array.from({ length: cold }, () => ({ ms: 5, error: "Worker exceeded CPU time limit." })),
			warm: [],
			colo: "TST",
		}));
	});
	const dir = mkdtempSync(join(tmpdir(), "edge-bisect-fail-"));
	try {
		const r = await runEdge(`http://127.0.0.1:${server.address().port}`, { MODE: "bisect", ONLY: "tiny", RESULTS_DIR: dir });
		assert.equal(r.code, 0, r.stderr);
		assert.ok(seen.includes(30000), `probed ${seen.join(",")}`);
		const row = rows(dir).find((x) => x.suite === "edge-bisect");
		assert.equal(row.minCpuMs, null);
		assert.match(row.note, /30 s/);
	} finally {
		server.close();
	}
});

test("a hung /run fails the process instead of waiting forever", async () => {
	const server = await listen((req, res) => {
		const url = new URL(req.url, "http://127.0.0.1");
		if (url.pathname === "/index.json") {
			res.end("[]");
			return;
		}
		req.on("error", () => {});
	});
	const dir = mkdtempSync(join(tmpdir(), "edge-hang-"));
	try {
		const t0 = Date.now();
		const r = await runEdge(`http://127.0.0.1:${server.address().port}`, {
			MODE: "timing",
			ONLY: "tiny",
			PASSES: "1",
			EDGE_FETCH_MS: "400",
			RESULTS_DIR: dir,
		}, 5000);
		assert.equal(r.code, 1, r.stderr);
		assert.equal(r.signal, null);
		assert.ok(Date.now() - t0 < 4000, `hung for ${Date.now() - t0}ms`);
	} finally {
		server.close();
	}
});

test("unknown MODE and a non-numeric PASSES fail closed", async () => {
	const server = await listen((req, res) => {
		res.end("[]");
	});
	const dir = mkdtempSync(join(tmpdir(), "edge-mode-"));
	try {
		const mode = await runEdge(`http://127.0.0.1:${server.address().port}`, { MODE: "nope", RESULTS_DIR: dir });
		assert.equal(mode.code, 1, mode.stderr);
		assert.match(mode.stderr, /unknown MODE/);
		const passes = await runEdge(`http://127.0.0.1:${server.address().port}`, { MODE: "timing", PASSES: "abc", RESULTS_DIR: dir });
		assert.equal(passes.code, 1, passes.stderr);
		assert.match(passes.stderr, /invalid PASSES/);
	} finally {
		server.close();
	}
});
