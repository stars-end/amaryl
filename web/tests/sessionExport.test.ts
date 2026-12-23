/**
 * Session export (Markdown / JSON serializers): the output is a pure function of
 * the snapshot the pane already holds, carries only allow-listed fields, and never
 * a credential. Secrets are synthetic (made-up shapes, none of them real).
 */
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'

import {
  exportFileName,
  exportSession,
  oneLine,
  scrubSecrets,
  toExportRecord,
  toJSON,
  toMarkdown,
  type ExportableSession,
} from '../src/lib/sessionExport.ts'

const NOW = Date.parse('2026-12-23T10:00:00.000Z')
/** A Markdown code fence (three backticks), kept out of template literals and strings. */
const Q = String.fromCharCode(96)
const FENCE = Q.repeat(3)

const session = (over: Partial<ExportableSession> = {}): ExportableSession => ({
  session_id: 'ses_fixture',
  title: 'Fixture read-path cutover',
  cwd: '/fixtures/lumen-park',
  state: 'idle',
  model: 'fixture-model',
  updated_at: '2026-12-22T18:40:00.000Z',
  messages: [
    { id: 'm0', role: 'user', text: 'Compare the read paths before the cutover.', at: '2026-12-22T18:00:00.000Z' },
    {
      id: 'm1',
      role: 'assistant',
      text: ['Here is the side-by-side.', '', FENCE + 'ts', 'const answer = 42', FENCE].join('\n'),
      thoughts: 'The user wants a comparison first.',
      tools: [{ id: 't1', title: 'Read replica config', kind: 'read', status: 'done', input: 'secret-stays-out', summary: 'primary + replica' }],
      at: '2026-12-22T18:01:00.000Z',
    },
  ],
  ...over,
})

describe('scrubSecrets: synthetic credentials never survive an export', () => {
  const cases: Array<[string, string]> = [
    ['provider key', 'use sk-' + 'a'.repeat(24) + ' for the fixture'],
    ['github token', 'token: ghp_' + 'x'.repeat(24)],
    ['aws key id', 'AKIA' + 'A1B2C3D4E5F6G7H8'],
    ['slack token', 'xoxb-' + '1234567890-abc'],
    ['google key', 'AIza' + 'A'.repeat(35)],
    ['assigned api key', 'api_key = "fixture-value-123456"'],
    ['assigned secret, single quotes', "client_secret: 'fixture-value-123456'"],
    ['bearer header', 'Authorization: Bearer ' + 'q'.repeat(20)],
    // Built in two parts: written whole, `user@host` reads as an email address to the public-tree audit.
    ['url credentials', 'postgres://fixtureuser:fixturepass' + '@db.invalid:5432/app'],
    ['query secret', 'https://example.invalid/callback?token=fixture-token-value&x=1'],
    ['jwt', 'eyJ' + 'a'.repeat(12) + '.' + 'b'.repeat(12) + '.' + 'c'.repeat(12)],
    ['private key', '-----BEGIN ' + 'PRIVATE KEY-----\nMIIabc\n-----END ' + 'PRIVATE KEY-----'],
  ]
  for (const [name, text] of cases) {
    it(`redacts a ${name}`, () => {
      const { text: out, report } = scrubSecrets(text)
      assert.ok(out.includes('[redacted]'), `${name}: nothing was redacted (${out})`)
      assert.ok(report.redactions >= 1, `${name}: the rule did not report itself`)
      // The secret itself is gone, not merely wrapped.
      for (const piece of ['aaaa', 'xxxx', 'A1B2C3D4E5F6G7H8', '1234567890-abc', 'fixture-value-123456', 'qqqq', 'fixturepass', 'fixture-token-value', 'bbbb', 'MIIabc']) {
        assert.ok(!out.includes(piece), `${name}: a fragment of the secret survived (${piece} in ${out})`)
      }
    })
  }

  it('leaves ordinary prose and short, non-secret assignments alone', () => {
    const text = 'Set retries = 3 and the bearer of bad news. See https://example.invalid/docs?section=auth.'
    const { text: out, report } = scrubSecrets(text)
    assert.equal(out, text)
    assert.equal(report.redactions, 0)
    assert.deepEqual(report.rules, [])
  })

  it('redacts the same secret more than once and lists each rule once', () => {
    const key = 'sk-' + 'z'.repeat(24)
    const { text, report } = scrubSecrets(`${key} and again ${key}, token=abcd1234efgh`)
    assert.equal(text, '[redacted] and again [redacted], token=[redacted]')
    assert.equal(report.redactions, 3)
    assert.deepEqual(report.rules, ['provider-key', 'assigned-secret'])
  })
})

describe('toExportRecord: allow-listed fields only', () => {
  it('keeps role, text, thinking, tool labels and times; drops transport and internal fields', () => {
    const { record, report } = toExportRecord(
      session({
        // Unknown / internal fields a real payload may carry: none may reach the export.
        ...({ cwd: '/fixtures/lumen-park', server: 'pool-host-3', tokens: { used: 1 }, permissions: [{ id: 'p' }] } as unknown as Partial<ExportableSession>),
        messages: [
          {
            ...session().messages[1],
            ...({ tool_calls: [{ id: 'x' }], widgets: [{ index: 0 }], widget_rejections: [], source: 'web', optimistic: true, cost: 0.2, tokens: { used: 9 } } as unknown as Record<string, unknown>),
          },
        ],
      }),
      'lumen-park:agy',
      new Date(NOW),
    )
    assert.equal(report.redactions, 0, 'a clean fixture reports no redaction')
    assert.deepEqual(Object.keys(record.session).sort(), ['exportedAt', 'id', 'model', 'title', 'updated_at'])
    assert.equal(record.session.id, 'ses_fixture')
    assert.equal(record.session.exportedAt, '2026-12-23T10:00:00.000Z')
    const turn = record.turns[0]
    assert.deepEqual(Object.keys(turn).sort(), ['created_at', 'id', 'role', 'text', 'thoughts', 'tools'])
    assert.equal(turn.created_at, '2026-12-22T18:01:00.000Z', 'both time spellings normalize to one field')
    assert.equal(turn.thoughts, 'The user wants a comparison first.')
    // A tool contributes its label, kind, status and summary; never its input (where a command's secrets live).
    assert.deepEqual(turn.tools, [{ title: 'Read replica config', kind: 'read', status: 'done', summary: 'primary + replica' }])
    const json = JSON.stringify(record)
    for (const leaked of ['secret-stays-out', 'pool-host-3', 'server', 'permissions', 'widgets', 'tokens', 'cost', 'optimistic', '/fixtures/lumen-park']) {
      assert.ok(!json.includes(`\"${leaked}\"`) && !json.includes(leaked), `internal field ${leaked} reached the export`)
    }
  })

  it('scrubs a secret wherever it appears: title, text, thinking and a tool summary', () => {
    const key = 'sk-' + 'k'.repeat(24)
    const { record, report } = toExportRecord(
      session({
        title: `Cutover ${key}`,
        messages: [
          { id: 'a', role: 'user', text: `use ${key}` },
          { id: 'b', role: 'assistant', text: 'ok', thoughts: `password=hunter2222`, tools: [{ title: 'Curl', summary: `Bearer ${'w'.repeat(20)}` }] },
        ],
      }),
      'lead',
      new Date(NOW),
    )
    const json = JSON.stringify(record)
    assert.ok(!json.includes('kkkk'), 'title/text secret survived')
    assert.ok(!json.includes('hunter2222'), 'thinking secret survived')
    assert.ok(!json.includes('wwww'), 'tool summary secret survived')
    assert.ok(report.redactions >= 4)
    assert.deepEqual(report.rules.sort(), ['assigned-secret', 'bearer-header', 'provider-key'])
  })

  it('drops empty messages and never throws on a malformed snapshot', () => {
    const { record } = toExportRecord(
      {
        session_id: 's',
        messages: [
          null,
          'not-a-message',
          { id: 'e', role: 'assistant', text: '', thoughts: '  ' },
          { id: 'ok', role: 'user', text: 'hello' },
          ...([] as unknown as ExportableSession['messages']),
        ],
      } as unknown as ExportableSession,
      '',
      new Date(NOW),
    )
    assert.deepEqual(record.turns.map((t) => t.id), ['ok'])
    assert.equal(record.session.title, '', 'an empty title falls back to the label')
  })

  it('a message with no role is exported as an assistant turn; every id is bounded', () => {
    const { record } = toExportRecord(
      session({ messages: [{ id: 'x'.repeat(500), role: '', text: 'hi' }] }),
      'lead',
      new Date(NOW),
    )
    assert.equal(record.turns[0].role, 'assistant')
    assert.equal(record.turns[0].id.length, 120)
  })
})

describe('toMarkdown / toJSON', () => {
  const { record } = toExportRecord(session(), 'lumen-park:agy', new Date(NOW))

  it('Markdown: one heading per turn, original markdown kept, thinking folded, tools listed', () => {
    const md = toMarkdown(record)
    assert.ok(md.startsWith('# Fixture read-path cutover\n'), md.slice(0, 80))
    assert.match(md, /^- Last updated: 2026-12-22T18:40:00\.000Z$/m)
    assert.match(md, /^- Model: fixture-model$/m)
    assert.match(md, /^- Exported: 2026-12-23T10:00:00\.000Z$/m)
    assert.match(md, /^## You\n_2026-12-22T18:00:00\.000Z_\n\nCompare the read paths before the cutover\.$/m)
    assert.match(md, /^## Assistant/m)
    assert.ok(md.includes(FENCE + 'ts\nconst answer = 42\n' + FENCE), 'the message code fence is preserved')
    assert.ok(md.includes('<details>\n<summary>Thinking</summary>\n\nThe user wants a comparison first.\n\n</details>'))
    assert.match(md, /^- Tool: Read replica config \(read\) \[done\]$/m)
    assert.ok(md.includes('  ' + FENCE + '\n  primary + replica\n  ' + FENCE), 'the tool summary fence is indented on every line, so it stays in the list item')
    assert.ok(md.endsWith('\n'), 'the file ends with a newline')
    assert.ok(!md.includes('\n\n\n'), 'no runs of blank lines')
  })

  it('Markdown: a heading or an unclosed fence inside a message cannot swallow the next turn', () => {
    const { record: r } = toExportRecord(
      session({
        messages: [
          { id: 'u', role: 'user', text: '## Fake heading\n\n' + FENCE + '\nunclosed' },
          { id: 'a', role: 'assistant', text: 'real reply' },
        ],
      }),
      'lead',
      new Date(NOW),
    )
    const md = toMarkdown(r)
    // The user's own "## Fake heading" is indented under its turn, so the next real turn heading is still found.
    const idx = md.indexOf('## Assistant')
    assert.ok(idx > 0 && md.includes('real reply'))
    assert.equal(md.split('\n## ').filter((s) => s.startsWith('Assistant')).length, 1)
  })

  it('Markdown: a tool summary containing backticks is fenced with a longer fence', () => {
    const { record: r } = toExportRecord(
      session({ messages: [{ id: 'a', role: 'assistant', text: 'x', tools: [{ title: 'T', summary: 'a\n' + FENCE + '\nb' }] }] }),
      'lead',
      new Date(NOW),
    )
    // Every line keeps the two-space list indent, including the fence lines.
    assert.ok(toMarkdown(r).includes('  ' + FENCE + Q + '\n  a\n  ' + FENCE + '\n  b\n  ' + FENCE + Q), 'a summary containing a fence is wrapped in a longer fence')
  })

  it('JSON: versioned envelope, pretty-printed, trailing newline, and nothing but the record', () => {
    const text = toJSON(record)
    const parsed = JSON.parse(text)
    assert.equal(parsed.format, 'amaryl-session-export')
    assert.equal(parsed.version, 1)
    assert.deepEqual(Object.keys(parsed).sort(), ['format', 'session', 'turns', 'version'])
    assert.deepEqual(parsed.session, record.session)
    assert.deepEqual(parsed.turns, record.turns)
    assert.ok(text.endsWith('\n'))
    assert.ok(text.includes('\n  "session": {'), 'pretty-printed with two spaces')
  })

  it('an empty session still produces a valid, parseable document in both formats', () => {
    const { record: empty } = toExportRecord({ session_id: 's', messages: [] }, 'Empty', new Date(NOW))
    assert.equal(toMarkdown(empty), '# Empty\n\n- Exported: 2026-12-23T10:00:00.000Z\n')
    assert.deepEqual(JSON.parse(toJSON(empty)).turns, [])
  })
})

describe('exportSession and exportFileName', () => {
  it('routes to the right serializer and returns the scrub report', () => {
    const key = 'sk-' + 'm'.repeat(24)
    const md = exportSession(session({ title: key }), 'markdown', 'lead', NOW)
    assert.ok(md.text.startsWith('# [redacted]\n'))
    assert.ok(md.text.includes('[redacted]') && !md.text.includes('mmmm'))
    assert.deepEqual(md.report.rules, ['provider-key'])
    const json = exportSession(session(), 'json', 'lead', NOW)
    assert.equal(JSON.parse(json.text).session.title, 'Fixture read-path cutover')
  })

  it('defaults to a single line and a bounded length for labels', () => {
    assert.equal(oneLine('  a\n b\t c  '), 'a b c')
    assert.equal(oneLine('x'.repeat(1000)).length, 140)
    assert.equal(oneLine(42 as unknown), '')
  })

  it('builds a filesystem-friendly name from the title and the format', () => {
    assert.equal(exportFileName('Fixture read-path cutover', 'markdown'), 'Fixture-read-path-cutover.md')
    assert.equal(exportFileName('Fixture read-path cutover', 'json'), 'Fixture-read-path-cutover.json')
    assert.equal(exportFileName('///', 'json'), 'session.json')
    assert.equal(exportFileName('a'.repeat(200), 'markdown').length, 60 + 3)
    assert.equal(exportFileName('Café ü review', 'markdown'), 'Cafe-u-review.md', 'accented letters fold to ASCII')
    // Path separators fold to dashes and the leading run is stripped: the name is a bare file
    // name, never a path and never one that starts with a dash (which a shell would read as a flag).
    const traversal = exportFileName('../../etc/passwd', 'json')
    assert.equal(traversal, 'etc-passwd.json')
    assert.ok(!traversal.includes('/'), 'no path separator in a file name')
    assert.ok(!traversal.startsWith('-') && !traversal.startsWith('.'), 'the name is neither a flag nor hidden')
  })
})
