/**
 * Synthetic session-widget payloads for the widgets e2e. Every string is
 * made up (fixture repos, no host, no path, no session), matching the shape
 * the server attaches to an assistant message: `{ index, widget }` entries of
 * the widget protocol v1.
 *
 * Shared by widgets.e2e.mjs (which substitutes them for the fixture server's
 * lead tail through a route) so the spec, the hostile variants and the review
 * PNGs all render the same payloads.
 */

const SESSION = 'ses_lumen_park'

/** The tail of the lumen-park lead with every widget kind on its last assistant message. */
export const ALL_KINDS_TAIL = {
  session_id: SESSION,
  server: 'local',
  title: `${SESSION} lead`,
  cwd: '/fixtures',
  state: 'idle',
  updated_at: '2026-12-20T09:00:00.000Z',
  permissions: [],
  has_more: false,
  cursor: null,
  messages: [
    { id: `${SESSION}-m0`, role: 'user', text: 'Plan the replica cut-over and show me the options.', created_at: '2026-12-20T08:00:00.000Z' },
    {
      id: `${SESSION}-m1`,
      role: 'assistant',
      text: 'Here is everything you asked for, in order.',
      created_at: '2026-12-20T09:00:00.000Z',
      widgets: [
        {
          index: 0,
          widget: {
            kind: 'choices',
            title: 'Cut over the read replica?',
            prompt: 'Pick one; your reply goes to the session as a normal message.',
            options: [
              { label: 'Cut over to the replica', detail: 'Unblocks both fixture workers' },
              { label: 'Wait for primary', detail: 'Zero risk, fixture lag stays' },
            ],
          },
        },
        {
          index: 1,
          widget: {
            kind: 'compare',
            title: 'Before and after the index',
            columns: [{ label: 'Before' }, { label: 'After' }],
            rows: [
              { label: 'p95 query', left: '1.2s', right: '0.4s' },
              { label: 'Rows scanned', left: 410000, right: 1200 },
              { label: 'Cost', left: null, right: 'unchanged' },
            ],
          },
        },
        {
          index: 2,
          widget: {
            kind: 'table',
            title: 'Fixture runs',
            columns: [{ label: 'Run' }, { label: 'Duration' }, { label: 'Status', align: 'right' }],
            rows: Array.from({ length: 24 }, (_, i) => [`run-${String(i + 1).padStart(2, '0')}`, (i % 5) * 7 + 3, i % 3 === 0 ? 'passed' : 'flaky']),
          },
        },
        {
          index: 3,
          widget: {
            kind: 'diagram',
            title: 'Cut-over sequence',
            source: 'sequenceDiagram\n  participant App\n  participant Primary\n  participant Replica\n  App->>Primary: write\n  Primary-->>Replica: replicate\n  App->>Replica: read',
          },
        },
        {
          index: 4,
          widget: {
            kind: 'gallery',
            title: 'Before and after the dashboard',
            items: [
              { src: 'https://example.com/fixture/dashboard-before.png', caption: 'Before: single panel' },
              { src: 'https://example.com/fixture/dashboard-after.png', caption: 'After: split panels' },
            ],
          },
        },
        {
          index: 5,
          widget: {
            kind: 'kpi_strip',
            title: 'Cut-over pulse',
            items: [
              { label: 'Deploy cost', value: 1234.5, unit: 'usd', delta: '-8.1% vs last', tone: 'live' },
              { label: 'Error rate', value: 0.7, unit: 'percent', delta: '+0.2 pt', tone: 'attn' },
              { label: 'Smoke runs', value: 128, unit: 'count', delta: 'steady', tone: 'neutral', detail: 'last 24h' },
              { label: 'p95 latency', value: 1500, unit: 'duration_ms', delta: '+300 ms', tone: 'risk' },
              { label: 'Status', value: 'green', delta: 'all clear' },
              { label: 'Coverage', value: 87.4, unit: 'percent', delta: '+1.2 pt', tone: 'live', detail: 'unit + e2e' },
            ],
          },
        },
        {
          index: 6,
          widget: {
            kind: 'chart',
            title: 'Weekly deploy cost',
            chart_type: 'bar',
            unit: 'usd',
            labels: ['Week 1', 'Week 2', 'Week 3', 'Week 4'],
            series: [
              { name: 'Plan', values: [420, 380, 410, 390], tone: 'muted' },
              { name: 'Actual', values: [450, 365, null, 470], tone: 'live' },
            ],
            reference_line: { value: 400, label: 'Budget' },
          },
        },
        {
          index: 7,
          widget: {
            kind: 'chart',
            title: 'Queue depth during cut-over',
            chart_type: 'line',
            unit: 'count',
            labels: ['Monday morning', 'Tuesday morning', 'Wednesday morning', 'Thursday morning', 'Friday morning'],
            series: [{ name: 'Queue depth', values: [12, 18, null, 9, 14], tone: 'risk' }],
            reference_line: { value: 10, label: 'Alert threshold' },
          },
        },
        {
          index: 8,
          widget: {
            kind: 'diff',
            title: 'Retry policy',
            path: 'src/retry.py',
            language: 'python',
            mode: 'unified',
            hunks: [
              {
                header: '@@ -1,4 +1,5 @@',
                lines: [
                  { op: 'ctx', text: 'def retry(attempt):' },
                  { op: 'del', text: '    return attempt' },
                  { op: 'add', text: '    payload = "<script>alert(1)</script>"' },
                  { op: 'add', text: '    return min(attempt, 3)' },
                ],
              },
            ],
          },
        },
        {
          index: 9,
          widget: {
            kind: 'diff',
            title: 'Retry config',
            path: 'config/retry.json',
            language: 'json',
            mode: 'before_after',
            before: '{\n  "attempts": 1,\n  "backoff": "none"\n}',
            after: '{\n  "attempts": 3,\n  "backoff": "exponential"\n}',
          },
        },
        {
          index: 10,
          widget: {
            kind: 'diff',
            title: 'Long lines',
            path: 'src/long-lines.ts',
            language: 'js',
            mode: 'unified',
            hunks: [
              {
                header: '@@ -10,3 +10,3 @@',
                lines: [
                  { op: 'ctx', text: `const fixture = "${'lorem-ipsum-dolor-sit-amet-'.repeat(12)}end"` },
                  { op: 'del', text: `const legacy = "${'a'.repeat(160)}"` },
                  { op: 'add', text: `const next = "${'b'.repeat(220)}"` },
                ],
              },
            ],
          },
        },
        {
          index: 11,
          widget: {
            kind: 'diff',
            title: 'Collapsed diff',
            path: 'src/rows.ts',
            language: 'plain',
            mode: 'unified',
            hunks: [
              {
                header: '@@ -1,30 +1,30 @@',
                lines: Array.from({ length: 30 }, (_, i) => ({
                  op: i === 10 ? 'del' : i === 11 ? 'add' : 'ctx',
                  text: `line ${String(i + 1).padStart(2, '0')}: fixture context`,
                })),
              },
            ],
          },
        },
        {
          index: 12,
          widget: {
            kind: 'checklist',
            title: 'Release checks',
            items: [
              { label: 'Unit tests pass', status: 'done', note: '412 passed in 3.1s' },
              { label: 'Integration suite queued', status: 'pending' },
              { label: 'Waiting on security sign-off', status: 'blocked', note: 'Owner review pending' },
              { label: 'Canary rollout', status: 'failed', note: 'Replica lag peaked at 4.2s' },
              { label: 'Docs refresh', status: 'skipped' },
            ],
          },
        },
        {
          index: 13,
          widget: {
            kind: 'checklist',
            title: 'Long item text',
            items: [
              {
                label:
                  'Verify the fixture replica cut-over drains every queued write before the primary takes traffic again and confirm the dashboard stays readable',
                status: 'done',
                note:
                  'Note text that also runs long enough to wrap cleanly across several lines inside the checklist card without spilling past the border or widening the reading pane in any viewport.',
              },
              {
                label: `Confirm long-token-${'x'.repeat(100)} wraps`,
                status: 'pending',
              },
            ],
          },
        },
        {
          index: 14,
          widget: {
            kind: 'checklist',
            title: 'Thirty checks',
            items: Array.from({ length: 30 }, (_, i) => ({
              label: `Pre-flight check ${String(i + 1).padStart(2, '0')}: confirm fixture service ${i + 1}`,
              status: ['done', 'pending', 'blocked', 'failed', 'skipped'][i % 5],
              ...(i % 5 === 3 ? { note: `Blocked fixture detail ${i + 1}` } : {}),
            })),
          },
        },
      ],
    },
  ],
}

/**
 * A tail whose widgets carry hostile or oversized payloads. The client repeats
 * the server's checks, so each one must fall back to inert content: escaped
 * text, a safe notice, or the raw diagram source, never markup.
 */
export const HOSTILE_TAIL = {
  ...ALL_KINDS_TAIL,
  messages: [
    ...ALL_KINDS_TAIL.messages.slice(0, 1),
    {
      id: `${SESSION}-m1-hostile`,
      role: 'assistant',
      text: 'A hostile payload should never reach the page as markup.',
      created_at: '2026-12-20T09:00:00.000Z',
      widgets: [
        {
          index: 0,
          widget: {
            kind: 'table',
            title: '<img src=x onerror=alert(1)>',
            columns: [{ label: '<script>alert(1)</script>' }, { label: 'Value' }],
            rows: [
              ['<img src=x onerror=alert(1)>', '<a href="javascript:alert(1)">click</a>'],
              ['<b>bold</b>', true],
            ],
          },
        },
        { index: 1, widget: { kind: 'table', title: 'Oversized', columns: [{ label: 'A' }], rows: Array.from({ length: 60 }, () => ['x']) } },
        { index: 2, widget: { kind: 'diagram', title: 'Scripted', source: 'graph TD\n  A[Start] --> B[End]\n  click A "javascript:alert(1)"' } },
        {
          index: 3,
          widget: {
            kind: 'gallery',
            title: 'Unsafe sources',
            items: [
              { src: 'javascript:alert(1)', caption: 'dropped' },
              { src: 'https://example.com/fixture/ok.png', caption: 'kept' },
            ],
          },
        },
        { index: 4, widget: { kind: 'compare', title: 'Too wide', columns: Array.from({ length: 9 }, (_, i) => ({ label: `C${i}` })), rows: [[1]] } },
        {
          index: 5,
          widget: {
            kind: 'kpi_strip',
            title: 'Oversized KPI strip',
            items: Array.from({ length: 7 }, (_, i) => ({ label: `Metric ${i + 1}`, value: i + 1 })),
          },
        },
        {
          index: 6,
          widget: {
            kind: 'chart',
            title: 'Malformed chart',
            chart_type: 'bar',
            labels: ['A', 'B', 'C'],
            series: [{ name: 'Short series', values: [1, 2] }],
          },
        },
        {
          index: 7,
          widget: {
            kind: 'diff',
            title: '<script>alert(1)</script>',
            mode: 'unified',
            hunks: [{ lines: [{ op: 'ctx', text: 'safe' }] }],
          },
        },
        {
          index: 8,
          widget: {
            kind: 'checklist',
            title: '<script>alert(1)</script>',
            items: Array.from({ length: 31 }, (_, i) => ({ label: `Hostile ${i + 1}`, status: 'done' })),
          },
        },
      ],
    },
  ],
}


/**
 * The raw-fence transcript fixture for the chat panes and the side pane's
 * auto-follow: what a real server hands back when an agent writes widget
 * blocks into its reply. The `text` keeps the raw fences (the server never
 * rewrites a message); it attaches `widgets[]` for exactly the fences that
 * validated and `widget_rejections[]` for the ones that did not.
 *
 * Fence 0 (choices) and fence 1 (kpi_strip) validate; fence 2 is rejected by
 * the server (`extra_field`) and so is absent from `widgets[]`.
 */
export const RAW_FENCE_SESSION = 'ses_lumen_park'
export const RAW_FENCE_TARGET_AGY = 'lumen-park:agy'

export const RAW_FENCE_CHOICES = {
  kind: 'choices',
  title: 'Cut over the read replica?',
  prompt: 'Pick one; your reply goes to the session as a normal message.',
  options: [
    { label: 'Cut over to the replica', detail: 'Unblocks both fixture workers' },
    { label: 'Wait for primary', detail: 'Zero risk, fixture lag stays' },
  ],
}
export const RAW_FENCE_KPI = {
  kind: 'kpi_strip',
  title: 'Cut-over pulse',
  items: [
    { label: 'Deploy cost', value: 1234.5, unit: 'usd', delta: '-8.1% vs last', tone: 'live' },
    { label: 'Error rate', value: 0.7, unit: 'percent', delta: '+0.2 pt', tone: 'attn' },
    { label: 'Smoke runs', value: 128, unit: 'count', delta: 'steady', tone: 'neutral' },
  ],
}
/** A block the server rejects: `extra` is not a field of any kind. */
const RAW_FENCE_REJECTED = { kind: 'choices', prompt: 'This one has a field no kind declares', options: [{ label: 'Nope' }], extra: true }

const fence = (obj) => '```amaryl-widget\n' + JSON.stringify(obj) + '\n```'

/** The assistant message as the server returns it: raw fences in `text`, survivors in `widgets[]`. */
export const RAW_FENCE_MESSAGE = {
  id: 'raw-fence-m1',
  role: 'assistant',
  text: [
    'Here is the cut-over decision and its pulse. The third block below was rejected by the server and stays as written.',
    '',
    fence(RAW_FENCE_CHOICES),
    '',
    fence(RAW_FENCE_KPI),
    '',
    fence(RAW_FENCE_REJECTED),
    '',
    'Tell me if you want a different cut-over date.',
  ].join('\n'),
  widgets: [
    { index: 0, widget: RAW_FENCE_CHOICES },
    { index: 1, widget: RAW_FENCE_KPI },
  ],
  widget_rejections: [{ index: 2, reason: 'extra_field' }],
}

/** The user turn before it, so the reply has something to answer. */
export const RAW_FENCE_USER = {
  id: 'raw-fence-m0',
  role: 'user',
  text: 'Compare the read paths before the cutover and show me the options.',
}