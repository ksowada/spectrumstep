import { resolve } from 'node:path';
import { defineConfig } from 'vite';

export default defineConfig({
	base: './',
	build: {
		outDir: '/home/karl/Desktop/website/ardoid.eu/content/spectrumstep',
		emptyOutDir: true,
		rollupOptions: {
			input: {
				main: resolve(import.meta.dirname, 'index.html'),
				docu: resolve(import.meta.dirname, 'docu/index.html'),
			},
		},
	},
});
