import { resolve } from 'node:path';
import { defineConfig } from 'vite';

export default defineConfig({
	base: './',
	build: {
		outDir: 'dist', // deploy target is set in the "deploy" script
		rollupOptions: {
			input: {
				main: resolve(import.meta.dirname, 'index.html'),
				docu: resolve(import.meta.dirname, 'docu/index.html'),
			},
		},
	},
});
