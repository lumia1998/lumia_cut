import { defineConfig } from 'electron-vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import { resolve } from 'node:path'

export default defineConfig({
  main: {
    build: {
      externalizeDeps: false,
      rollupOptions: { input: resolve('electron/main/index.ts') },
    },
  },
  preload: {
    build: {
      externalizeDeps: false,
      rollupOptions: { input: resolve('electron/preload/index.ts') },
    },
  },
  renderer: {
    root: 'src',
    server: { host: '127.0.0.1' },
    build: { rollupOptions: { input: resolve('src/index.html') } },
    plugins: [
      react(),
      tailwindcss(),
      {
        name: 'local-hot-reload',
        apply: 'serve',
        transformIndexHtml(html) {
          return html.replace("connect-src 'none'", "connect-src 'self' ws://127.0.0.1:*")
        },
      },
    ],
  },
})
