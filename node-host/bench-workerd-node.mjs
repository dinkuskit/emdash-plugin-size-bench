// Node-hosted EmDash sites run sandboxed plugins in a standalone workerd
// process (@emdash-cms/sandbox-workerd). Adding, removing or updating a plugin
// regenerates the capnp config and restarts workerd with ALL plugins.
//
// This mirrors packages/workerd/src/sandbox/capnp.ts: one worker per plugin,
// modules embedded from files, a socket per plugin. It measures the time from
// spawning workerd until every plugin answers its first request, for N plugins
// of a given payload, plus resident memory once all are loaded.
//
// Usage: node node-host/bench-workerd-node.mjs [results.jsonl]
import { spawn } from "node:child_process";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const out = resolve(process.argv[2] ?? join(root, process.env.RESULTS_DIR ?? "results", "node-host.jsonl"));
const workerdBin = process.env.WORKERD_BIN;
if (!workerdBin) throw new Error("Set WORKERD_BIN to the workerd binary");

function intEnv(name, fallback, min, max) {
	const raw = process.env[name];
	if (raw == null || raw === "") return fallback;
	if (!/^\d+$/.test(raw)) throw new Error(`invalid ${name}`);
	const n = Number(raw);
	if (!Number.isSafeInteger(n) || n < min || n > max) throw new Error(`${name} must be from ${min} to ${max}`);
	return n;
}

// Ports come from 20000-32000, below the ephemeral ranges Linux (32768+) and
// macOS (49152+) hand to outgoing connections, and every block is checked
// free before workerd binds it, so a stray socket cannot make a run fail.
const PORT_MIN = 20000;
const PORT_MAX = 32000;
const MAX_PLUGINS = PORT_MAX - PORT_MIN;
const REPS = intEnv("NODE_REPS", 3, 1, 20);
const READY_MS = intEnv("NODE_READY_MS", 120_000, 1, 3_600_000);

const index = JSON.parse(readFileSync(join(root, "payloads/index.json"), "utf8"));
const PAYLOADS = (process.env.NODE_PAYLOADS ?? "real-audit-log,real-dinkus-commerce,real-combo-commerce-inventory,real-combo-x2,eager-128k,eager-256k,eager-512k,eager-1024k,eager-2048k,eager-4096k,lazy-1024k,data-1024k").split(",").filter(Boolean);
const COUNTS = (process.env.NODE_COUNTS ?? "1,5,10,20").split(",").filter(Boolean).map(Number);
for (const n of COUNTS) {
	if (!Number.isSafeInteger(n) || n < 1 || n > MAX_PLUGINS) throw new Error(`NODE_COUNTS entry ${n} must be an integer from 1 to ${MAX_PLUGINS}`);
}
const PAYLOAD_NAME = /^[A-Za-z0-9._-]+$/;

// Stand-in for EmDash's wrapper: imports the plugin module (which runs its
// top level) and answers HTTP so we can see it is ready. The token is how the
// probe tells this process from anything else that accepts on the port.
function wrapperSource(token) {
	const prefix = JSON.stringify(`${token}:`);
	return `import plugin from "sandbox-plugin.js";
export default { async fetch() { return new Response(${prefix} + String(Object.keys(plugin.routes ?? {}).length)); } };
`;
}
// Stand-in for the "emdash" shim module the real config embeds.
const SHIM = `export const definePlugin = (x) => x; export default {};`;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function rssKb(pid) {
	try {
		const status = readFileSync(`/proc/${pid}/status`, "utf8");
		return Number(/VmRSS:\s+(\d+)/.exec(status)?.[1] ?? 0);
	} catch {
		return 0;
	}
}

function payloadPath(name) {
	if (!PAYLOAD_NAME.test(name)) throw new Error(`bad payload name: ${name}`);
	const dir = join(root, "payloads");
	const path = join(dir, `${name}.js`);
	const rel = relative(dir, path);
	if (rel.startsWith("..") || isAbsolute(rel)) throw new Error(`bad payload name: ${name}`);
	return path;
}

async function stopChild(child, exited) {
	if (!child) return;
	// A failed spawn sets exitCode without an "exit" event, so waiting on
	// that event would sit out the whole kill timeout. Clear the timer when
	// the child does exit, or the leftover timeout keeps the process alive.
	if (child.exitCode === null && child.signalCode === null) {
		try {
			child.kill("SIGKILL");
		} catch {}
		await new Promise((resolve) => {
			const timer = setTimeout(resolve, 5000);
			exited.then(() => {
				clearTimeout(timer);
				resolve();
			});
		});
	}
	// Drop the stderr pipe. A dead child can otherwise leave the parent running.
	child.stderr?.destroy();
	child.stdout?.destroy();
	child.stdin?.destroy();
	child.unref();
}

async function runOnce(payload, n, basePort) {
	const codeFile = payloadPath(payload);
	const dir = mkdtempSync(join(tmpdir(), "emdash-node-bench-"));
	let child;
	let exited = Promise.resolve();
	try {
		const code = readFileSync(codeFile, "utf8");
		const token = crypto.randomUUID();
		writeFileSync(join(dir, "shim.js"), SHIM);
		const services = [];
		const sockets = [];
		const workers = [];
		for (let i = 0; i < n; i++) {
			writeFileSync(join(dir, `p${i}-wrapper.js`), wrapperSource(token));
			// Unique comment so no two plugins share source text.
			writeFileSync(join(dir, `p${i}-plugin.js`), `/* ${i} ${Math.random()} */\n${code}`);
			services.push(`    (name = "plugin-p${i}", worker = .pluginP${i}),`);
			sockets.push(`    (name = "socket-p${i}", address = "127.0.0.1:${basePort + i}", service = "plugin-p${i}"),`);
			workers.push(`const pluginP${i} :Workerd.Worker = (
  modules = [
    (name = "worker.js", esModule = embed "p${i}-wrapper.js"),
    (name = "sandbox-plugin.js", esModule = embed "p${i}-plugin.js"),
    (name = "emdash", esModule = embed "shim.js"),
  ],
  compatibilityDate = "2025-01-01",
  compatibilityFlags = ["nodejs_compat"],
);
`);
		}
		const config = `using Workerd = import "/workerd/workerd.capnp";
const config :Workerd.Config = (
  services = [
${services.join("\n")}
  ],
  sockets = [
${sockets.join("\n")}
  ],
);
${workers.join("\n")}`;
		writeFileSync(join(dir, "config.capnp"), config);

		const t0 = performance.now();
		child = spawn(workerdBin, ["serve", join(dir, "config.capnp"), "--experimental"], { stdio: ["ignore", "ignore", "pipe"] });
		// Register before the first await. A missing binary emits "error" on
		// the next turn and, with no listener, takes down the whole run.
		exited = new Promise((resolveExit) => child.once("exit", resolveExit));
		let spawnError = null;
		child.on("error", (err) => {
			spawnError = err;
		});
		let stderr = "";
		child.stderr?.on("data", (d) => {
			stderr += d;
			if (stderr.length > 16_000) stderr = stderr.slice(-8_000);
		});
		const ready = new Array(n).fill(false);
		let firstAllMs = null;
		const deadline = t0 + READY_MS;
		while (performance.now() < deadline) {
			if (spawnError || child.exitCode !== null) break;
			const remain = Math.ceil(deadline - performance.now());
			if (remain < 1) break;
			await Promise.all(
				ready.map(async (ok, i) => {
					if (ok) return;
					try {
						// AbortSignal.timeout rejects a fractional delay, which
						// would fail every probe before the request was sent.
						const r = await fetch(`http://127.0.0.1:${basePort + i}/`, { signal: AbortSignal.timeout(remain) });
						const body = await r.text();
						if (r.ok && body.startsWith(`${token}:`)) ready[i] = true;
					} catch {}
				}),
			);
			if (ready.every(Boolean)) {
				firstAllMs = performance.now() - t0;
				break;
			}
			if (spawnError || child.exitCode !== null) break;
			await sleep(Math.min(5, Math.max(0, Math.floor(deadline - performance.now()))));
		}
		await sleep(200);
		const rss = child.pid ? rssKb(child.pid) : 0;
		const detail = [spawnError?.message, stderr.trim()].filter(Boolean).join(": ").slice(0, 300);
		return { readyMs: firstAllMs, rssKb: rss, error: firstAllMs === null ? detail || "not ready before deadline" : null };
	} finally {
		await stopChild(child, exited);
		rmSync(dir, { recursive: true, force: true });
	}
}

function isFree(p) {
	return new Promise((ok) => {
		const srv = createServer();
		let settled = false;
		const finish = (free) => {
			if (settled) return;
			settled = true;
			srv.close(() => ok(free));
		};
		srv.on("error", () => finish(false));
		srv.listen(p, "127.0.0.1", () => finish(true));
	});
}
async function freeBlock(start, count) {
	if (!Number.isSafeInteger(count) || count < 1 || count > MAX_PLUGINS) throw new Error(`port block count ${count} does not fit in ${PORT_MIN}-${PORT_MAX}`);
	let base = Math.max(PORT_MIN, start);
	const maxTries = MAX_PLUGINS;
	for (let tries = 0; tries < maxTries; tries++) {
		if (base + count > PORT_MAX) base = PORT_MIN;
		let clash = -1;
		for (let i = 0; i < count; i++) {
			if (!(await isFree(base + i))) {
				clash = i;
				break;
			}
		}
		if (clash < 0) return base;
		base += clash + 1;
	}
	throw new Error(`no free port block of ${count} in ${PORT_MIN}-${PORT_MAX}`);
}
mkdirSync(dirname(out), { recursive: true });
let port = PORT_MIN;
for (const payload of PAYLOADS) {
	const meta = index.find((p) => p.name === payload);
	if (!meta) continue;
	for (const n of COUNTS) {
		const runs = [];
		for (let r = 0; r < REPS; r++) {
			port = await freeBlock(port, n);
			runs.push(await runOnce(payload, n, port));
			port += n + 1;
		}
		const ms = runs.map((x) => x.readyMs).filter((x) => x !== null).sort((a, b) => a - b);
		const row = {
			suite: "node-host",
			payload,
			shape: meta.shape,
			bytes: meta.bytes,
			plugins: n,
			totalBytes: meta.bytes * n,
			readyMs: runs.map((x) => (x.readyMs === null ? null : Math.round(x.readyMs))),
			readyMedianMs: ms.length ? Math.round(ms[Math.floor((ms.length - 1) / 2)]) : null,
			rssKb: runs.map((x) => x.rssKb),
			errors: runs.map((x) => x.error).filter(Boolean),
		};
		appendFileSync(out, JSON.stringify(row) + "\n");
		console.log(`${payload.padEnd(24)} x${String(n).padStart(2)}  ready ${String(row.readyMedianMs).padStart(6)} ms  rss ${Math.round(row.rssKb[0] / 1024)} MB${row.errors.length ? "  ERR " + row.errors[0] : ""}`);
	}
}
