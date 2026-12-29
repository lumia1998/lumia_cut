import { defineConfig } from 'electron-vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import { resolve } from 'node:path'

export default defineConfig({
  main: {
    build: {
      minify: 'esbuild',
      externalizeDeps: false,
      rollupOptions: { input: resolve('electron/main/index.ts') },
    },
  },
  preload: {
    build: {
      minify: 'esbuild',
      externalizeDeps: false,
      rollupOptions: { input: resolve('electron/preload/index.ts') },
    },
  },
  renderer: {
    root: 'src',
    server: { host: '127.0.0.1' },
    build: {
      minify: 'esbuild',
      rollupOptions: {
        input: resolve('src/index.html'),
        output: {
          manualChunks(id) {
            if (id.includes('node_modules/react') || id.includes('node_modules/react-dom') || id.includes('node_modules/zustand')) {
              return 'react-vendor'
            }
            if (id.includes('node_modules/zod')) return 'zod-vendor'
            return undefined
          },
        },
      },
    },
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
