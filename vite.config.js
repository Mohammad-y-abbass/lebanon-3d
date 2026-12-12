import { defineConfig } from 'vite';

// BASE_PATH lets the site live under a sub-path, e.g. BASE_PATH=/lebanon-3d/ pnpm build for GitHub Pages.
export default defineConfig({
  base: process.env.BASE_PATH || '/',
  build: { chunkSizeWarningLimit: 1500 },
});
