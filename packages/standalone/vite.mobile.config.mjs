import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('./frontend', import.meta.url))
export default {
  root,
  base: '/assets/',
  publicDir: false,
  build: {
    outDir: fileURLToPath(new URL('./web', import.meta.url)),
    emptyOutDir: false,
    write: false,
    assetsDir: '',
    target: 'es2022',
    cssCodeSplit: true,
    // Mobile is a self-contained bundle: inline font/data assets so the
    // standalone server can keep its strict JS/CSS-only asset manifest.
    assetsInlineLimit: 16 * 1024 * 1024,
    rollupOptions: {
      input: fileURLToPath(new URL('./frontend/mobile.html', import.meta.url)),
      output: {
        entryFileNames: 'mobile.js',
        chunkFileNames: 'mobile-[name]-[hash].js',
        assetFileNames: asset => asset.names?.some(name => path.extname(name) === '.css')
          ? 'mobile.css'
          : 'mobile-[name]-[hash][extname]',
      },
    },
  },
}
