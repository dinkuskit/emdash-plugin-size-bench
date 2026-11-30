import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

export async function resolve(specifier, context, nextResolve) {
	if (specifier === "cloudflare:workers") {
		return { url: new URL("./cf-workers-mock.mjs", import.meta.url).href, shortCircuit: true };
	}
	return nextResolve(specifier, context);
}

export async function load(url, context, nextLoad) {
	if (url.endsWith(".txt")) {
		const source = `export default ${JSON.stringify(readFileSync(fileURLToPath(url), "utf8"))};\n`;
		return { format: "module", source, shortCircuit: true };
	}
	return nextLoad(url, context);
}
