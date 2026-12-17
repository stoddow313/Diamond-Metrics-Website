import process from 'node:process'
import { resolve } from 'node:path'
import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import { vercelRewrites } from './scripts/devRewrites.js'

// https://vite.dev/config/
export default defineConfig({
  // vercelRewrites: local pages follow vercel.json (marketing pages vs app.html), as in production.
  plugins: [react(), tailwindcss(), vercelRewrites()],
  build: {
    rollupOptions: {
      input: {
        marketing: resolve(process.cwd(), 'index.html'),
        app: resolve(process.cwd(), 'app.html'),
      },
    },
  },
  server: {
    // Honor an assigned port (preview harness / busy-port fallback); 5173 default.
    port: Number(process.env.PORT) || 5173,
    // HOST=0.0.0.0 answers on every interface (the studio's http://<mac>.local link); unset keeps Vite's default.
    host: process.env.HOST || undefined,
    // Vite refuses unknown Host headers; let LAN mDNS names (Wess-Mac-Studio.local) through. IPs and localhost always pass.
    allowedHosts: ['.local'],
    proxy: {
      // DM_API_PROXY points the dev site at an API on another port (when 3001 is taken).
      '/api': process.env.DM_API_PROXY || 'http://localhost:3001',
    },
  },
})
