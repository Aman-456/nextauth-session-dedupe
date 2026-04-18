import { defineConfig } from "tsup";

export default defineConfig({
	entry: {
		index: "src/index.ts",
		auto: "src/auto.ts",
	},
	format: ["esm", "cjs"],
	dts: true,
	sourcemap: false,
	clean: true,
	target: "es2020",
	splitting: false,
	treeshake: true,
	minify: false,
});
