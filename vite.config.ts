import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// Tauri drives this dev server; the port is fixed so the Rust side can point at it.
export default defineConfig({
  plugins: [react()],
  clearScreen: false,
  server: {
    port: 1420,
    strictPort: true,
    watch: { ignored: ['**/src-tauri/**', '**/sidecar/**'] },
  },
  envPrefix: ['VITE_', 'TAURI_'],
  build: {
    target: 'es2022',
    chunkSizeWarningLimit: 3000,
  },
});
