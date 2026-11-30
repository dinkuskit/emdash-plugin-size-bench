import { register } from "node:module";

register(new URL("./module-hooks.mjs", import.meta.url).href, {
	parentURL: import.meta.url,
});
