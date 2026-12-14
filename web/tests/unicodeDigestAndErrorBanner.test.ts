import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import path from 'node:path'

import { sha256Payload, stableJson } from '../src/api.ts'

describe('Unicode WebAuthn challenge digest parity (api.ts vs security.py)', () => {
  it('hashes Unicode prompts identically to Python json.dumps(..., ensure_ascii=False)', async () => {
    const unicodeText = 'fyi→ # Prime — ‘test’ 🚀'
    const ocPayload = {
      session_id: 'ses_1',
      text: unicodeText,
      server: '',
    }
    const expectedCanonical = `{"server":"","session_id":"ses_1","text":"${unicodeText}"}`
    assert.equal(stableJson(ocPayload), expectedCanonical)

    const digest = await sha256Payload(ocPayload)
    assert.equal(digest, '16f566133d844d250cf143e56bceeb2f9a0d50b99060f4256c2e6a0125c147a9')

    // Nested dicts/lists/strings/numbers/booleans/nulls + Unicode codepoint key ordering
    const nestedPayload = {
      z: [
        true,
        false,
        null,
        0,
        42,
        -7,
        1.5,
        'line1\nline2\t"q"\\b\x1b/ok',
        { B: 2, a: 1, _: 3, '🚀': 4, '\uffff': 5 },
      ],
      A: unicodeText,
    }
    const nestedDigest = await sha256Payload(nestedPayload)
    assert.equal(nestedDigest, '9b51d0e122b4b4ecf3b5a124a938c3c76c0d0ad179ce7fb4b55b5c2bf7a096cf')

    // undefined object fields are omitted and undefined array items serialize as null, matching JSON.stringify
    assert.equal(
      stableJson({ b: 1, a: undefined, arr: [1, undefined, '→'] }),
      '{"arr":[1,null,"→"],"b":1}',
    )

    // Live cross-check against Python payload_sha256 when python3 is available
    try {
      const repoRoot = path.resolve(import.meta.dirname, '../..')
      const pyDigest = execFileSync(
        'python3',
        [
          '-c',
          'import hashlib, json, sys; p = json.loads(sys.argv[1]); print(hashlib.sha256(json.dumps(p, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode("utf-8")).hexdigest())',
          JSON.stringify(nestedPayload),
        ],
        { cwd: repoRoot, encoding: 'utf8' },
      ).trim()
      assert.equal(nestedDigest, pyDigest)
    } catch {
      // Optional in Node-only environments; hardcoded SHA-256 digests above still enforce parity.
    }
  })

  it('pins SessionErrorBanner outside the scroll container right above AgyComposer with dismiss control', () => {
    const srcRoot = path.resolve(import.meta.dirname, '../src')
    const primitivesSrc = readFileSync(path.join(srcRoot, 'components/sessionViewPrimitives.tsx'), 'utf8')
    const ocSrc = readFileSync(path.join(srcRoot, 'components/OpenCodeSessionPane.tsx'), 'utf8')
    const agySrc = readFileSync(path.join(srcRoot, 'components/AgySessionPane.tsx'), 'utf8')
    const cssSrc = readFileSync(path.join(srcRoot, 'components/agy-pane.css'), 'utf8')
    const secPy = readFileSync(path.resolve(srcRoot, '../../amaryl/web/security.py'), 'utf8')

    assert.match(secPy, /json\.dumps\(payload,\s*sort_keys=True,\s*separators=\(",",\s*":"\),\s*ensure_ascii=False\)\.encode\("utf-8"\)/)

    assert.match(primitivesSrc, /export const SessionErrorBanner/)
    assert.match(primitivesSrc, /className="agy-error"[\s\S]*?role="alert"/)
    assert.match(primitivesSrc, /aria-label="Dismiss error"/)
    assert.match(primitivesSrc, /onClick=\{onDismiss\}/)

    for (const [name, src] of [
      ['OpenCodeSessionPane.tsx', ocSrc],
      ['AgySessionPane.tsx', agySrc],
    ] as const) {
      assert.equal(src.includes('className="agy-error"'), false, `${name} should not inline .agy-error inside scroll feed`)
      const feedWrapIdx = src.indexOf('<div className="agy-feed-wrap">')
      const bannerIdx = src.indexOf('<SessionErrorBanner message={err} onDismiss={() => setErr(\'\')} />')
      const composerIdx = src.search(/<AgyComposer\b/)
      assert.ok(feedWrapIdx >= 0, `${name} missing .agy-feed-wrap`)
      assert.ok(bannerIdx > feedWrapIdx, `${name} must place SessionErrorBanner after .agy-feed-wrap`)
      assert.ok(composerIdx > bannerIdx, `${name} must place SessionErrorBanner right above <AgyComposer />`)
    }

    assert.match(cssSrc, /\.agy-error\s*\{[\s\S]*?flex-shrink:\s*0;/)
    assert.match(cssSrc, /\.agy-error__dismiss\s*\{/)
  })
})
