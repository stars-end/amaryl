// Test helper: compile a .tsx component with esbuild into a temp ESM module so a
// node:test can render it to static markup. Node's type stripping cannot load
// JSX, so the repo's other tests only read TSX as text; this renders for real.
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

export async function loadTsx(relPathFromWeb: string): Promise<Record<string, unknown>> {
  const esbuild = await import('esbuild')
  const web = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', '..')
  // Inside the web tree (gitignored .vite/) so bare imports resolve to web/node_modules.
  const scratch = path.join(web, '.vite')
  mkdirSync(scratch, { recursive: true })
  const dir = mkdtempSync(path.join(scratch, 'tsx-'))
  const out = path.join(dir, 'mod.mjs')
  try {
    await esbuild.build({
      entryPoints: [path.join(web, relPathFromWeb)],
      bundle: true,
      format: 'esm',
      platform: 'node',
      jsx: 'automatic',
      outfile: out,
      logLevel: 'silent',
      alias: { '@': path.join(web, 'src') },
      external: ['react', 'react-dom', 'react/jsx-runtime', 'lucide-react', '@radix-ui/*', 'mermaid', 'recharts'],
      tsconfigRaw: '{}',
    })
    return (await import(pathToFileURL(out).href)) as Record<string, unknown>
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}
