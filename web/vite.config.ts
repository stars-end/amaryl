import { defineConfig, type Plugin } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'

const outDir = path.resolve(__dirname, '../amaryl/web_dist')

// Stamp sw.js with a hash of the built bundle so every deploy gets a fresh cache.
function swVersion(): Plugin {
  let names: string[] = []
  return {
    name: 'amaryl-sw-version',
    apply: 'build',
    generateBundle(_, bundle) {
      names = Object.keys(bundle).sort()
    },
    writeBundle() {
      const hash = createHash('sha256').update(names.join('\n')).digest('hex').slice(0, 10)
      for (const rel of ['sw.js', 'index.html']) {
        const file = path.join(outDir, rel)
        writeFileSync(file, readFileSync(file, 'utf8').replaceAll('__AMARYL_BUILD__', hash))
      }
    },
  }
}

export default defineConfig({
  plugins: [react(), tailwindcss(), swVersion()],
  esbuild: {
    legalComments: 'none',
  },
  resolve: {
    alias: {
      '@': path.resolve(__dirname, './src'),
    },
  },
  build: {
    outDir,
    emptyOutDir: true,
    target: 'es2022',
  },
  server: {
    proxy: {
      '/api': 'http://127.0.0.1:8787',
    },
  },
})
