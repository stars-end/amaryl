/**
 * Colour lint: a literal colour may only appear in the scheme files under src/schemes/.
 *
 * Everything else (components, shell CSS, styles) must use the semantic tokens
 * (--s*, --t*, --line*, --accent, --pane-*, --repo-*, --color-*, shadcn vars), so a scheme
 * switch recolours the whole UI and no surface can drift off-scheme.
 *
 *   node scripts/check-colors.mjs      (exit 1 on the first offence)
 */
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

const SRC = fileURLToPath(new URL('../src', import.meta.url))
const ALLOWED = /^schemes\//
const SCAN = /\.(css|tsx?|mjs)$/
const LITERAL = [
  /#[0-9a-fA-F]{3,8}\b/,
  /\brgba?\(/,
  /\boklch\(/,
  /\boklab\(/,
  /\bhsla?\(/,
  /\bcolor\(srgb/,
]

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name)
    if (statSync(full).isDirectory()) walk(full, out)
    else if (SCAN.test(name)) out.push(full)
  }
  return out
}

const offences = []
for (const file of walk(SRC)) {
  const rel = relative(SRC, file)
  if (ALLOWED.test(rel)) continue
  const lines = readFileSync(file, 'utf8').split('\n')
  lines.forEach((text, i) => {
    // Prose may cite a colour (comments, doc blocks); code may not.
    const code = text.replace(/\/\*.*?\*\//g, '').replace(/^\s*(\/\/|\*|\/\*)/, '')
    if (/^\s*(\/\/|\*|\/\*)/.test(text)) return
    if (LITERAL.some((re) => re.test(code))) offences.push(`${rel}:${i + 1}: ${text.trim().slice(0, 120)}`)
  })
}

if (offences.length) {
  console.error(`check-colors: ${offences.length} literal colour(s) outside src/schemes/:\n  ${offences.join('\n  ')}`)
  process.exit(1)
}
console.log('check-colors: every colour comes from a scheme token')
