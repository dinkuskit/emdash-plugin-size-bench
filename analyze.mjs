// Summarises $RESULTS_DIR/raw.jsonl (+ node-host.jsonl, edge.jsonl when
// present) into summary.json and summary.md in the same folder (default
// results/).
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const dir = process.env.RESULTS_DIR ?? "results";

// A killed writer can leave a partial last line with no trailing newline.
// Drop only that incomplete line; a finished bad line still throws.
function rows(f) {
	if (!existsSync(f)) return [];
	const text = readFileSync(f, "utf8");
	const lines = text.split("\n").filter((l) => l !== "");
	const out = [];
	for (let i = 0; i < lines.length; i++) {
		try {
			out.push(JSON.parse(lines[i]));
		} catch (e) {
			if (i === lines.length - 1 && !text.endsWith("\n")) break;
			throw e;
		}
	}
	return out;
}
const raw = rows(join(dir, "raw.jsonl"));
const nodeHost = rows(join(dir, "node-host.jsonl"));
const edgeAll = rows(join(dir, "edge.jsonl"));
const edge = edgeAll.filter((r) => r.suite === "edge");
const edgeBisect = edgeAll.filter((r) => r.suite === "edge-bisect");
const edgeControl = edgeAll.filter((r) => r.suite === "edge-control");
const edgeControlBisect = edgeAll.filter((r) => r.suite === "edge-control-bisect");
const machine = existsSync(join(dir, "machine.json")) ? JSON.parse(readFileSync(join(dir, "machine.json"), "utf8")) : null;

const q = (xs, p) => {
	const s = xs.filter((x) => Number.isFinite(x)).sort((a, b) => a - b);
	if (!s.length) return null;
	return s[Math.min(s.length - 1, Math.floor(p * (s.length - 1) + 0.5))];
};
// 95% bootstrap range of the median (seeded, so reruns print the same range).
function medianRange(xs) {
	if (xs.length < 5) return null;
	let seed = 7;
	const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
	const meds = [];
	for (let b = 0; b < 2000; b++) {
		const sample = Array.from({ length: xs.length }, () => xs[Math.floor(rnd() * xs.length)]);
		meds.push(q(sample, 0.5));
	}
	return [r1(q(meds, 0.025)), r1(q(meds, 0.975))];
}
const r1 = (x) => (x == null ? null : Math.round(x * 10) / 10);
const kb = (b) => (b >= 1024 * 1024 ? `${(b / 1024 / 1024).toFixed(b % (1024 * 1024) ? 1 : 0)} MB` : `${Math.round(b / 1024)} KB`);

// ---- matrix: pool samples across passes
const matrix = raw.filter((r) => r.suite === "matrix" && String(r.runId).startsWith("matrix-pass-"));
const byPayload = new Map();
for (const r of matrix) {
	const e = byPayload.get(r.payload) ?? { payload: r.payload, shape: r.shape, bytes: r.bytes, cold: [], warm: [], same: [], errors: [], passes: 0, outer: [], extra: [] };
	e.cold.push(...(r.coldMs ?? []).filter((x) => Number.isFinite(x)));
	e.warm.push(...(r.warmMs ?? []).filter((x) => Number.isFinite(x)));
	e.same.push(...(r.sameSourceColdMs ?? []).filter((x) => Number.isFinite(x)));
	e.errors.push(...(r.coldErrors ?? []), ...(r.sameSourceErrors ?? []));
	if (Array.isArray(r.coldOuterMs)) e.outer.push(...r.coldOuterMs.filter((x) => Number.isFinite(x)));
	if (Array.isArray(r.coldOuterMs) && Array.isArray(r.tinyColdOuterMs)) {
		const n = Math.min(r.coldOuterMs.length, r.tinyColdOuterMs.length);
		for (let i = 0; i < n; i++) {
			const d = r.coldOuterMs[i] - r.tinyColdOuterMs[i];
			if (Number.isFinite(d)) e.extra.push(d);
		}
	}
	e.passes++;
	byPayload.set(r.payload, e);
}
const table = [...byPayload.values()]
	.map((e) => ({
		payload: e.payload,
		shape: e.shape,
		bytes: e.bytes,
		samples: e.cold.length,
		coldP50: q(e.cold, 0.5),
		coldP90: q(e.cold, 0.9),
		coldMin: q(e.cold, 0),
		outerP50: r1(q(e.outer, 0.5)),
		outerP90: r1(q(e.outer, 0.9)),
		outerMin: r1(q(e.outer, 0)),
		outerRange: medianRange(e.outer),
		extraP50: r1(q(e.extra, 0.5)),
		extraRange: medianRange(e.extra),
		warmP50: q(e.warm, 0.5),
		sameSourceP50: q(e.same, 0.5),
		errors: e.errors.length,
		passes: e.passes,
	}))
	.sort((a, b) => a.shape.localeCompare(b.shape) || a.bytes - b.bytes);

// Baseline: the smallest real plugin's cold time is the fixed cost of an isolate.
const baseline = table.find((t) => t.payload === "real-audit-log")?.coldP50 ?? 0;

// Least-squares slope (ms per MB) per shape.
function fit(shape) {
	// Paired "extra over the tiny plugin" when the run has it, else plain cold.
	const pts = table
		.filter((t) => t.shape === shape)
		.map((t) => [t.bytes / 1048576, t.extraP50 ?? t.coldP50])
		.filter((p) => Number.isFinite(p[0]) && Number.isFinite(p[1]));
	const n = pts.length;
	if (n < 2) return null;
	const mx = pts.reduce((s, p) => s + p[0], 0) / n;
	const my = pts.reduce((s, p) => s + p[1], 0) / n;
	const sxy = pts.reduce((s, p) => s + (p[0] - mx) * (p[1] - my), 0);
	const sxx = pts.reduce((s, p) => s + (p[0] - mx) ** 2, 0);
	// Identical sizes make sxx 0, and 0/0 is NaN. There is no ms-per-MB slope then.
	if (!(sxx > 0)) return null;
	const slope = sxy / sxx;
	const intercept = my - slope * mx;
	if (!Number.isFinite(slope) || !Number.isFinite(intercept)) return null;
	return { shape, msPerMB: Math.round(slope * 10) / 10, interceptMs: Math.round(intercept * 10) / 10 };
}
const fits = ["real", "eager", "lazy", "data"].map(fit).filter(Boolean);

// ---- other suites (latest run of each)
const latest = (suite) => {
	const rs = raw.filter((r) => r.suite === suite && r.runId === suite);
	return rs;
};
const memory = latest("memory").map((r) => ({ payload: r.payload, bytes: r.bytes, perIsolateKb: r.perIsolateKb, isolates: r.isolates, errors: r.errors }));
const multi = latest("multi").map((r) => ({ payload: r.payload, bytes: r.bytes, n: r.n, sequentialMs: r.sequentialMs, parallelMs: r.parallelMs, errors: r.seqErrors + r.parErrors }));
const limits = latest("limits").map((r) => ({ payload: r.payload, limits: r.limits, coldMs: r.coldMs, coldError: r.coldError, warmMs: r.warmMs, warmError: r.warmError }));

// ---- edge (if run)
const edgeBy = new Map();
for (const r of edge) {
	if (!r.cold) continue;
	const k = `${r.payload}|${r.cpuMs}`;
	const e = edgeBy.get(k) ?? { payload: r.payload, shape: r.shape, bytes: r.bytes, cpuMs: r.cpuMs, cold: [], warm: [], errors: [], colos: new Set() };
	for (const c of r.cold) (c.error ? e.errors.push(c.error) : e.cold.push(c.ms));
	for (const w of r.warm ?? []) (w.error ? e.errors.push(w.error) : e.warm.push(w.ms));
	if (r.colo) e.colos.add(r.colo);
	edgeBy.set(k, e);
}
const edgeTable = [...edgeBy.values()].map((e) => ({ payload: e.payload, shape: e.shape, bytes: e.bytes, cpuMs: e.cpuMs, coldP50: q(e.cold, 0.5), coldP90: q(e.cold, 0.9), warmP50: q(e.warm, 0.5), failed: e.errors.length, total: e.errors.length + e.cold.length, firstError: e.errors[0] ?? null, colos: [...e.colos] })).sort((a, b) => a.shape.localeCompare(b.shape) || a.bytes - b.bytes || a.cpuMs - b.cpuMs);

// Cloudflare CPU-limit search: the smallest cpuMs each payload still loads under.
const bisectRows = (rs) => rs.map((r) => ({ payload: r.payload, shape: r.shape, bytes: r.bytes, minCpuMs: r.minCpuMs, colo: r.colo ?? null, note: r.note ?? null })).sort((a, b) => a.shape.localeCompare(b.shape) || a.bytes - b.bytes);
const bisectTable = bisectRows(edgeBisect);

// Busy-loop checks of the limit itself: n million loop steps in the route or at import.
const controlBy = new Map();
for (const r of edgeControl) {
	const k = `${r.payload}|${r.cpuMs}`;
	const c = controlBy.get(k) ?? { payload: r.payload, shape: r.shape, steps: r.steps, cpuMs: r.cpuMs, cold: [], coldErrors: [], warm: [], warmErrors: [] };
	for (const x of r.cold ?? []) (x.error ? c.coldErrors.push(x.error) : c.cold.push(x.ms));
	for (const x of r.warm ?? []) (x.error ? c.warmErrors.push(x.error) : c.warm.push(x.ms));
	controlBy.set(k, c);
}
const controlTable = [...controlBy.values()].map((c) => ({ payload: c.payload, shape: c.shape, steps: c.steps, cpuMs: c.cpuMs, coldP50: q(c.cold, 0.5), coldFailed: c.coldErrors.length, coldTotal: c.cold.length + c.coldErrors.length, warmP50: q(c.warm, 0.5), warmFailed: c.warmErrors.length, warmTotal: c.warm.length + c.warmErrors.length, firstError: c.coldErrors[0] ?? c.warmErrors[0] ?? null })).sort((a, b) => a.shape.localeCompare(b.shape) || a.steps - b.steps || a.cpuMs - b.cpuMs);
const controlBisectTable = bisectRows(edgeControlBisect).map((r) => ({ ...r, steps: edgeControlBisect.find((x) => x.payload === r.payload)?.steps ?? null }));

const summary = { generatedAt: new Date().toISOString(), machine, baselineColdMs: baseline, fits, table, memory, multi, limits, nodeHost, edge: edgeTable, edgeBisect: bisectTable, edgeControl: controlTable, edgeControlBisect: controlBisectTable };
writeFileSync(join(dir, "summary.json"), JSON.stringify(summary, null, 2));

// ---- markdown
const md = [];
md.push(`# Results summary\n`);
md.push(`Cold = first call into a never-seen plugin in a new isolate (load + parse + run module top level + tiny route). Warm = later calls into the same isolate. Times in ms, medians over all passes.\n`);
if (machine) md.push(`Machine: ${machine.hostLabel ?? ""} ${machine.cpuModel}, ${machine.cpus} CPUs, ${machine.memGb} GB, ${machine.platform}, Node ${machine.node}, governor ${machine.governor ?? "n/a"}${machine.pinnedCpus ? `, pinned to CPUs ${machine.pinnedCpus}` : ""}.\n`);
md.push(`Fixed cost of an isolate (smallest real plugin, cold): ${baseline} ms.\n`);
md.push(`"Extra" is each cold load minus a cold load of a tiny plugin taken right next to it, timed from outside the sandbox with a high-resolution clock; [a–b] is the 95% range of the median.\n`);
md.push(`| Shape | Cost per MB (ms) | Intercept (ms) |\n|---|---:|---:|`);
for (const f of fits) md.push(`| ${f.shape} | ${f.msPerMB} | ${f.interceptMs} |`);
md.push(``);
for (const shape of ["real", "eager", "lazy", "data"]) {
	md.push(`\n## ${shape}\n`);
	md.push(`| Payload | Size | Extra p50 [95%] | Outer cold p50 [95%] | Cold p50 | Cold p90 | Warm p50 | Same-source cold p50 | Samples | Errors |\n|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|`);
	const rng = (v, r) => (v == null ? "" : `${v}${r ? ` [${r[0]}–${r[1]}]` : ""}`);
	for (const t of table.filter((t) => t.shape === shape)) md.push(`| ${t.payload} | ${kb(t.bytes)} | ${rng(t.extraP50, t.extraRange)} | ${rng(t.outerP50, t.outerRange)} | ${t.coldP50} | ${t.coldP90} | ${t.warmP50} | ${t.sameSourceP50} | ${t.samples} | ${t.errors} |`);
}
if (memory.length) {
	md.push(`\n## Memory (workerd resident memory added per loaded isolate)\n\n| Payload | Size | Per isolate |\n|---|---:|---:|`);
	for (const m of memory) md.push(`| ${m.payload} | ${kb(m.bytes)} | ${(m.perIsolateKb / 1024).toFixed(1)} MB |`);
}
if (multi.length) {
	md.push(`\n## Ten plugins on a cold site\n\n| Payload | Size each | 10 in a row | 10 at once |\n|---|---:|---:|---:|`);
	for (const m of multi) md.push(`| ${m.payload} | ${kb(m.bytes)} | ${m.sequentialMs} ms | ${m.parallelMs} ms |`);
}
if (limits.length) {
	md.push(`\n## CPU limit check (local workerd)\n\n| Plugin | Limits | Cold | Error | Second call | Error |\n|---|---|---:|---|---:|---|`);
	for (const l of limits) md.push(`| ${l.payload} | ${l.limits} | ${l.coldMs} | ${l.coldError ?? ""} | ${l.warmMs} | ${l.warmError ?? ""} |`);
}
if (nodeHost.length) {
	md.push(`\n## Node hosting (standalone workerd, restart with all plugins)\n\n| Payload | Size each | Plugins | Ready p50 | Memory |\n|---|---:|---:|---:|---:|`);
	for (const n of nodeHost) md.push(`| ${n.payload} | ${kb(n.bytes)} | ${n.plugins} | ${n.readyMedianMs} ms | ${Math.round(Math.max(...n.rssKb) / 1024)} MB |`);
}
if (edgeTable.length) {
	md.push(`\n## Real Cloudflare\n\n| Payload | Size | CPU limit | Cold p50 | Cold p90 | Warm p50 | Failed |\n|---|---:|---:|---:|---:|---:|---:|`);
	for (const e of edgeTable) md.push(`| ${e.payload} | ${kb(e.bytes)} | ${e.cpuMs} | ${e.coldP50} | ${e.coldP90} | ${e.warmP50} | ${e.failed}/${e.total} |`);
}
if (bisectTable.length) {
	md.push(`\n## Real Cloudflare: smallest CPU limit that still loads\n\nEmDash's default is 50 ms. Each step is three fresh loads; a limit counts as enough when two of three succeed.\n\n| Payload | Size | Smallest cpuMs | Note |\n|---|---:|---:|---|`);
	for (const b of bisectTable) md.push(`| ${b.payload} | ${kb(b.bytes)} | ${b.minCpuMs ?? "n/a"} | ${b.note ?? ""} |`);
}
if (controlTable.length) {
	md.push(`\n## Real Cloudflare: is the limit enforced?\n\nBusy-loop plugins: n million steps of the local limits suite's loop, in the route or at import.\n\n| Payload | Where | Steps (M) | CPU limit | Cold p50 | Cold failed | Warm p50 | Warm failed | First error |\n|---|---|---:|---:|---:|---:|---:|---:|---|`);
	for (const c of controlTable) md.push(`| ${c.payload} | ${c.shape.replace("spin-", "")} | ${c.steps / 1e6} | ${c.cpuMs} | ${c.coldP50 ?? "n/a"} | ${c.coldFailed}/${c.coldTotal} | ${c.warmP50 ?? "n/a"} | ${c.warmFailed}/${c.warmTotal} | ${c.firstError ?? ""} |`);
}
if (controlBisectTable.length) {
	md.push(`\n## Real Cloudflare: smallest CPU limit for the busy loops\n\n| Payload | Smallest cpuMs | Note |\n|---|---:|---|`);
	for (const b of controlBisectTable) md.push(`| ${b.payload} | ${b.minCpuMs ?? "n/a"} | ${b.note ?? ""} |`);
}
writeFileSync(join(dir, "summary.md"), md.join("\n") + "\n");
console.log(md.join("\n"));
