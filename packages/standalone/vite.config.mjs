import path from 'node:path'
import { fileURLToPath } from 'node:url'
import tailwind from '@tailwindcss/vite'
import { standaloneSharedUi } from '../../scripts/lib/standalone-shared-ui.mjs'

const root = fileURLToPath(new URL('./frontend', import.meta.url))
export default {
  root, base: './',
  plugins: [tailwind(), standaloneSharedUi()],
  build: {
    outDir: fileURLToPath(new URL('./web', import.meta.url)),
    emptyOutDir: false, write: false, assetsDir: '', target: 'es2022',
    cssCodeSplit: false,
    rollupOptions: {
      input: {
        index: fileURLToPath(new URL('./frontend/index.html', import.meta.url)),
        studio: fileURLToPath(new URL('./frontend/studio.html', import.meta.url)),
      },
      output: {
        entryFileNames: entry => entry.name === 'studio' ? 'studio-app.js' : 'app.js',
        chunkFileNames: '[name]-[hash].js',
        assetFileNames: asset => asset.names?.some(name => path.extname(name) === '.css') ? 'app.css' : '[name]-[hash][extname]',
      },
    },
  },
}
