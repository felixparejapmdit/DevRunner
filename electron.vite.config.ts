import { defineConfig } from 'electron-vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'

export default defineConfig({
  main: {
    // static-server.js runs as its own process (built-in static file server for Play)
    build: { rollupOptions: { input: { index: 'src/main/index.ts', 'static-server': 'src/main/static-server.ts' } } }
  },
  preload: {},
  renderer: { plugins: [react(), tailwindcss()] }
})
