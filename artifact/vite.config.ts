import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// Builds the Claude Artifact version: one module script (app.js) + the pdf.js worker, all relative.
export default defineConfig({
  root: __dirname,
  base: './',
  plugins: [react()],
  build: {
    outDir: '../dist-artifact', emptyOutDir: true, target: 'es2022', chunkSizeWarningLimit: 4000, cssCodeSplit: false,
    rollupOptions: { output: { entryFileNames: 'app.js', assetFileNames: '[name][extname]', inlineDynamicImports: true } },
  },
});
