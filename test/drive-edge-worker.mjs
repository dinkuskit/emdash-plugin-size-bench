import worker from "../edge/src/index.js";

const url = process.argv[2];
let assets = 0;
let gets = 0;
const env = {
	ASSETS: {
		async fetch(assetUrl) {
			assets++;
			return new Response(String(assetUrl), { status: 404 });
		},
	},
	LOADER: {
		get() {
			gets++;
			return { getEntrypoint: () => ({ invokeRoute: async () => ({ ok: true }) }) };
		},
	},
};
const res = await worker.fetch(new Request(url), env, {});
console.log(JSON.stringify({ status: res.status, assets, gets, body: await res.text() }));
