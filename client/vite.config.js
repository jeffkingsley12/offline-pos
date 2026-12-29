import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { resolve } from 'path';

export default defineConfig({
  plugins: [react()],
  server: {
    port: 3000,
    host: true,
    strictPort: true,
    hmr: {
      clientPort: 3000,
      protocol: 'ws',
      host: 'localhost',
      overlay: false, // Disable HMR error overlay to prevent full-screen errors during offline testing
    },
    proxy: {
      '/api': {
        target: 'http://localhost:3001',
        changeOrigin: true,
      },
      '/socket.io': {
        target: 'http://localhost:3001',
        changeOrigin: true,
        ws: true, // WebSocket support for Socket.io
      },
    },
  },
  build: {
    outDir: 'build',
    sourcemap: false,
  },
  resolve: {
    alias: {
      '@': resolve(__dirname, 'src'),
    },
  },
  // Support .js, .jsx, .mjs, .ts, .tsx
  // Vite handles these by default with @vitejs/plugin-react
});
