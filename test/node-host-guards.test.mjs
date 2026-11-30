import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const script = fileURLToPath(new URL("../node-host/bench-workerd-node.mjs", import.meta.url));
const payloads = join(root, "payloads");
const indexPath = join(payloads, "index.json");
const tinyPath = join(payloads, "tiny.js");
const tinyIndex = JSON.stringify([{ name: "tiny", shape: "tiny", bytes: 40 }]);

const fakePath = join(tmpdir(), `bench-fake-workerd-${process.pid}.mjs`);
writeFileSync(fakePath, `#!/usr/bin/env node
import { createServer } from "node:http";
import { readFileSync, writeFileSync } from "node:fs";
if (process.env.FAKE_WORKERD_PIDFILE) writeFileSync(process.env.FAKE_WORKERD_PIDFILE, String(process.pid));
const cfgPath = process.argv.find((arg) => arg.endsWith("config.capnp"));
const cfg = readFileSync(cfgPath, "utf8");
const dir = cfgPath.slice(0, -"/config.capnp".length);
let token = "";
try {
	token = /Response\\("([^"]*)"/.exec(readFileSync(dir + "/p0-wrapper.js", "utf8"))?.[1] ?? "";
} catch {}
const ports = [...cfg.matchAll(/127\\.0\\.0\\.1:(\\d+)/g)].map((m) => Number(m[1]));
const mode = process.env.FAKE_WORKERD_MODE ?? "hang";
function listen(port) {
	const srv = createServer((req, res) => {
		if (mode === "hang") return;
		const payload = mode === "token" ? token + "0" : "ok";
		setTimeout(() => {
			res.writeHead(200, { "content-type": "text/plain" });
			res.end(payload);
		}, mode === "token" ? 250 : 20);
	});
	srv.on("error", (err) => {
		if (err.code === "EADDRINUSE") setTimeout(() => srv.listen(port, "127.0.0.1"), 20);
	});
	srv.listen(port, "127.0.0.1");
}
for (const port of ports) listen(port);
setInterval(() => {}, 1000);
`);
chmodSync(fakePath, 0o755);

function benchTemps() {
	return readdirSync(tmpdir()).filter((name) => name.startsWith("emdash-node-bench-"));
}

function killPid(pidFile) {
	if (!existsSync(pidFile)) return;
	const pid = Number(readFileSync(pidFile, "utf8").trim());
	if (!pid) return;
	try {
		process.kill(pid, "SIGKILL");
	} catch {}
}

function runBench(env, timeoutMs = 8000) {
	const dir = mkdtempSync(join(tmpdir(), "node-host-out-"));
	const out = join(dir, "node-host.jsonl");
	const pidFile = join(dir, "fake.pid");
	const t0 = Date.now();
	return new Promise((resolve) => {
		const child = spawn(process.execPath, [script, out], {
			cwd: root,
			env: { ...process.env, FAKE_WORKERD_PIDFILE: pidFile, WORKERD_BIN: fakePath, ...env },
		});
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
			killPid(pidFile);
			let rows = [];
			if (existsSync(out)) rows = readFileSync(out, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
			resolve({ code, signal, stdout, stderr, ms: Date.now() - t0, rows, out });
		});
	});
}

describe("node-host guards", { concurrency: false }, () => {
	before(() => {
		mkdirSync(payloads, { recursive: true });
		writeFileSync(tinyPath, "export default { routes: { ping: {} } };\n");
		writeFileSync(indexPath, tinyIndex);
	});
	after(() => {
		rmSync(tinyPath, { force: true });
		rmSync(indexPath, { force: true });
		rmSync(fakePath, { force: true });
		try {
			rmSync(payloads, { recursive: false });
		} catch {}
	});

	test("a hung accept cannot outlive the ready deadline or leave a temp dir", async () => {
		const beforeTemps = benchTemps();
		const r = await runBench({
			NODE_PAYLOADS: "tiny",
			NODE_COUNTS: "1",
			NODE_REPS: "1",
			NODE_READY_MS: "800",
			FAKE_WORKERD_MODE: "hang",
		}, 5000);
		assert.equal(r.signal, null, r.stderr);
		assert.equal(r.code, 0, r.stderr);
		assert.ok(r.ms < 4000, `took ${r.ms}ms`);
		assert.equal(r.rows.length, 1);
		assert.equal(r.rows[0].readyMedianMs, null);
		assert.ok(r.rows[0].errors.length > 0);
		assert.deepEqual(benchTemps(), beforeTemps);
	});

	test("HTTP 200 from something else is not a ready plugin", async () => {
		const r = await runBench({
			NODE_PAYLOADS: "tiny",
			NODE_COUNTS: "1",
			NODE_REPS: "1",
			NODE_READY_MS: "800",
			FAKE_WORKERD_MODE: "ok",
		}, 12000);
		assert.equal(r.code, 0, r.stderr);
		assert.equal(r.rows[0].readyMedianMs, null);
		assert.ok(r.rows[0].errors.length > 0);
	});

	test("a slow response that carries the ready token still counts", async () => {
		const r = await runBench({
			NODE_PAYLOADS: "tiny",
			NODE_COUNTS: "1",
			NODE_REPS: "1",
			NODE_READY_MS: "4000",
			FAKE_WORKERD_MODE: "token",
		}, 8000);
		assert.equal(r.code, 0, r.stderr);
		assert.equal(r.rows[0].errors.length, 0, JSON.stringify(r.rows[0]?.errors));
		assert.equal(typeof r.rows[0].readyMedianMs, "number");
		assert.ok(r.rows[0].readyMedianMs >= 200, String(r.rows[0].readyMedianMs));
	});

	test("a missing workerd binary is recorded and does not leak a temp dir", async () => {
		const beforeTemps = benchTemps();
		const r = await runBench({
			NODE_PAYLOADS: "tiny",
			NODE_COUNTS: "1",
			NODE_REPS: "1",
			NODE_READY_MS: "2000",
			WORKERD_BIN: "/no/such/workerd-bench-bin",
			FAKE_WORKERD_MODE: "hang",
		}, 5000);
		assert.equal(r.code, 0, r.stderr);
		assert.equal(r.signal, null);
		assert.match(r.rows[0].errors[0], /ENOENT|no such/i);
		assert.equal(r.stderr.includes("Unhandled"), false);
		assert.deepEqual(benchTemps(), beforeTemps);
	});

	test("a plugin count bigger than the port window fails instead of looping", async () => {
		const r = await runBench({
			NODE_PAYLOADS: "tiny",
			NODE_COUNTS: "20000",
			NODE_REPS: "1",
			WORKERD_BIN: "/no/such/workerd-bench-bin",
		}, 3000);
		assert.equal(r.code, 1, r.stderr);
		assert.equal(r.signal, null);
		assert.match(r.stderr, /NODE_COUNTS/);
		assert.ok(r.ms < 2500, `took ${r.ms}ms`);
	});

	test("a payload name cannot read outside payloads/", async () => {
		const canary = join(tmpdir(), `bench-canary-${process.pid}.js`);
		const marker = join(tmpdir(), `bench-marker-${process.pid}`);
		writeFileSync(canary, "CANARY_SECRET_BENCH\n");
		const rel = relative(payloads, canary);
		assert.equal(join(payloads, rel), canary);
		const name = rel.slice(0, -".js".length);
		assert.match(name, /\.\./);
		writeFileSync(indexPath, JSON.stringify([{ name, shape: "real", bytes: 1 }]));
		const markerBin = join(tmpdir(), `bench-marker-bin-${process.pid}.mjs`);
		writeFileSync(markerBin, `#!/usr/bin/env node\nimport { writeFileSync } from "node:fs";\nwriteFileSync(process.env.MARKER, "started");\n`);
		chmodSync(markerBin, 0o755);
		try {
			const r = await runBench({
				NODE_PAYLOADS: name,
				NODE_COUNTS: "1",
				NODE_REPS: "1",
				WORKERD_BIN: markerBin,
				MARKER: marker,
			}, 4000);
			assert.equal(r.code, 1, `marker=${existsSync(marker)} signal=${r.signal} ${r.stderr}`);
			assert.match(r.stderr, /bad payload name/);
			assert.equal(r.stdout.includes("CANARY_SECRET_BENCH"), false);
			assert.equal(r.stderr.includes("CANARY_SECRET_BENCH"), false);
			assert.equal(existsSync(marker), false);
		} finally {
			writeFileSync(indexPath, tinyIndex);
			rmSync(canary, { force: true });
			rmSync(marker, { force: true });
			rmSync(markerBin, { force: true });
		}
	});
});
