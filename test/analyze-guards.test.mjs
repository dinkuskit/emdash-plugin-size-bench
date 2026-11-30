import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const script = fileURLToPath(new URL("../analyze.mjs", import.meta.url));

function runAnalyze(dir) {
	return new Promise((resolve) => {
		const child = spawn(process.execPath, [script], { cwd: root, env: { ...process.env, RESULTS_DIR: dir } });
		let stderr = "";
		child.stderr.on("data", (d) => {
			stderr += d;
		});
		child.on("close", (code) => resolve({ code, stderr }));
	});
}

function matrix(payload, bytes, cold) {
	return {
		suite: "matrix",
		runId: "matrix-pass-1",
		payload,
		shape: "eager",
		bytes,
		coldMs: [cold],
		warmMs: [1],
		sameSourceColdMs: [1],
		coldErrors: [],
		sameSourceErrors: [],
		coldOuterMs: [cold],
		tinyColdOuterMs: [0],
	};
}

test("identical sizes do not publish a NaN slope", async () => {
	const dir = mkdtempSync(join(tmpdir(), "analyze-slope-"));
	writeFileSync(join(dir, "raw.jsonl"), [matrix("a", 1000, 10), matrix("b", 1000, 30)].map((r) => JSON.stringify(r)).join("\n") + "\n");
	const r = await runAnalyze(dir);
	assert.equal(r.code, 0, r.stderr);
	const summary = JSON.parse(readFileSync(join(dir, "summary.json"), "utf8"));
	const md = readFileSync(join(dir, "summary.md"), "utf8");
	assert.deepEqual(summary.fits, []);
	assert.equal(md.includes("NaN"), false);
});

test("different sizes still get a finite slope", async () => {
	const dir = mkdtempSync(join(tmpdir(), "analyze-slope-ok-"));
	const mb = 1048576;
	writeFileSync(join(dir, "raw.jsonl"), [matrix("a", mb, 10), matrix("b", mb * 2, 20)].map((r) => JSON.stringify(r)).join("\n") + "\n");
	const r = await runAnalyze(dir);
	assert.equal(r.code, 0, r.stderr);
	const summary = JSON.parse(readFileSync(join(dir, "summary.json"), "utf8"));
	assert.deepEqual(summary.fits, [{ shape: "eager", msPerMB: 10, interceptMs: 0 }]);
});

test("a torn trailing jsonl line is skipped and a finished bad line is not", async () => {
	const good = JSON.stringify(matrix("a", 2048, 4));
	const tornDir = mkdtempSync(join(tmpdir(), "analyze-torn-"));
	writeFileSync(join(tornDir, "raw.jsonl"), `${good}\n{"suite":"matrix","payload":"torn"`);
	const torn = await runAnalyze(tornDir);
	assert.equal(torn.code, 0, torn.stderr);
	const summary = JSON.parse(readFileSync(join(tornDir, "summary.json"), "utf8"));
	assert.deepEqual(summary.table.map((t) => t.payload), ["a"]);

	const badDir = mkdtempSync(join(tmpdir(), "analyze-bad-"));
	writeFileSync(join(badDir, "raw.jsonl"), `${good}\n{"no":\n${good}\n`);
	const bad = await runAnalyze(badDir);
	assert.notEqual(bad.code, 0);
});

test("edge warm failures stay in the failed count", async () => {
	const dir = mkdtempSync(join(tmpdir(), "analyze-warm-"));
	const row = {
		suite: "edge",
		payload: "tiny",
		shape: "tiny",
		bytes: 71,
		cpuMs: 50,
		cold: [{ ms: 5 }, { ms: 6 }],
		warm: [{ ms: 4 }, { ms: 9, error: "Worker exceeded CPU time limit." }],
	};
	writeFileSync(join(dir, "edge.jsonl"), JSON.stringify(row) + "\n");
	const r = await runAnalyze(dir);
	assert.equal(r.code, 0, r.stderr);
	const summary = JSON.parse(readFileSync(join(dir, "summary.json"), "utf8"));
	assert.equal(summary.edge.length, 1);
	assert.equal(summary.edge[0].failed, 1);
	assert.equal(summary.edge[0].total, 3);
	assert.match(summary.edge[0].firstError, /CPU time limit/);
	assert.equal(summary.edge[0].warmP50, 4);
});

test("mismatched outer samples do not become a NaN extra", async () => {
	const dir = mkdtempSync(join(tmpdir(), "analyze-extra-"));
	const row = matrix("a", 4096, 10);
	row.coldOuterMs = [10, 12];
	row.tinyColdOuterMs = [1];
	writeFileSync(join(dir, "raw.jsonl"), JSON.stringify(row) + "\n");
	const r = await runAnalyze(dir);
	assert.equal(r.code, 0, r.stderr);
	const summary = JSON.parse(readFileSync(join(dir, "summary.json"), "utf8"));
	assert.equal(summary.table[0].extraP50, 9);
	assert.equal(readFileSync(join(dir, "summary.md"), "utf8").includes("NaN"), false);
});

function project(summary) {
	const pick = (row, keys) => Object.fromEntries(keys.map((k) => [k, row[k]]));
	const list = (rows, keys) => (rows ?? []).map((row) => pick(row, keys));
	return {
		baselineColdMs: summary.baselineColdMs,
		fits: summary.fits,
		table: list(summary.table, ["payload", "coldP50", "warmP50", "extraP50", "errors", "samples"]),
		edge: list(summary.edge, ["payload", "cpuMs", "failed", "total", "coldP50", "warmP50"]),
		edgeBisect: list(summary.edgeBisect, ["payload", "minCpuMs", "note"]),
		edgeControl: list(summary.edgeControl, ["payload", "cpuMs", "coldFailed", "coldTotal", "warmFailed", "warmTotal"]),
	};
}

test("published local and edge summaries keep the same finite numbers", async () => {
	const local = mkdtempSync(join(tmpdir(), "analyze-local-"));
	const localSrc = join(root, "results/hetzner-ccx33-ash");
	for (const name of ["raw.jsonl", "node-host.jsonl", "machine.json"]) cpSync(join(localSrc, name), join(local, name));
	const localRun = await runAnalyze(local);
	assert.equal(localRun.code, 0, localRun.stderr);
	const localSummary = JSON.parse(readFileSync(join(local, "summary.json"), "utf8"));
	const localPublished = JSON.parse(readFileSync(join(localSrc, "summary.json"), "utf8"));
	const localGot = project(localSummary);
	const localWant = project(localPublished);
	assert.deepEqual(localGot.fits, localWant.fits);
	assert.deepEqual(localGot.table, localWant.table);
	assert.equal(localSummary.baselineColdMs, localPublished.baselineColdMs);
	assert.deepEqual(localGot.edge, localWant.edge);
	assert.deepEqual(localGot.edgeBisect, localWant.edgeBisect);

	const edge = mkdtempSync(join(tmpdir(), "analyze-edge-"));
	const edgeSrc = join(root, "results/cloudflare-edge");
	cpSync(join(edgeSrc, "edge.jsonl"), join(edge, "edge.jsonl"));
	const edgeRun = await runAnalyze(edge);
	assert.equal(edgeRun.code, 0, edgeRun.stderr);
	const edgeSummary = JSON.parse(readFileSync(join(edge, "summary.json"), "utf8"));
	const edgePublished = JSON.parse(readFileSync(join(edgeSrc, "summary.json"), "utf8"));
	const got = project(edgeSummary);
	const want = project(edgePublished);
	assert.deepEqual(got.edge, want.edge);
	assert.deepEqual(got.edgeBisect, want.edgeBisect);
	assert.deepEqual(got.edgeControl, want.edgeControl);
});
