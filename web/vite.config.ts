import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  base: './',
  server: {
    // Keep the browser's loopback Host/Origin pair for POST and WebSocket checks.
    proxy: { '/api': { target: 'http://127.0.0.1:8080', changeOrigin: false, ws: true } }
  },
  build: { rollupOptions: { output: { manualChunks: { topology: ['cytoscape'] } } } }
});
