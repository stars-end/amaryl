// Needs Decision v1.1: the web consumes the server's flat
// (effective_priority, repo_rank, created_at) order, risk is only a badge,
// provenance strips say "per <owner> · <age>", withdrawn asks collapse into one
// strip, and "Need more information" is a non-consuming reply that never
// touches /api/answer.
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import {
  inboxBucketOf,
  inboxRiskOf,
  inboxTagOf,
  partitionInbox,
  sortInboxFlat,
  splitWithdrawn,
} from '../src/lib/inboxModel.ts'
import { cardRevision, ownerThread, revisionAfterOwnWrite, staleBaselineForOwnWrite, stripProvenance } from '../src/lib/decisionCardModel.ts'
import { detectStaleRevision } from '../src/hooks/staleRevisionGuard.ts'
import { QUESTION_PREFIX, askQuestion, composeQuestion } from '../src/api.ts'
import type { QueueItem } from '../src/types.ts'
import fc from 'fast-check'

const gate = (over: Partial<QueueItem> & { id: string }): QueueItem => ({
  title: over.id,
  subtitle: '',
  detail: '',
  section: 'NEEDS YOU',
  needs_you: true,
  ask: over.id,
  ask_headline: over.id,
  updated_at: '2026-01-10T00:00:00Z',
  ...over,
})

describe('Needs Decision flat order comes from the backend', () => {
  it('keeps the server order and never regroups by risk or bucket', () => {
    // The server order: P0 regular ask above a P2 Red Zone ask.
    const server = [
      gate({ id: 'p0', effective_priority: 0, repo_rank: 0, wait_since: '2026-01-05T00:00:00Z', tag: '' }),
      gate({ id: 'p1', effective_priority: 1, repo_rank: 2, wait_since: '2026-01-02T00:00:00Z', tag: 'blocks 1' }),
      gate({ id: 'rz', effective_priority: 2, repo_rank: 1, wait_since: '2026-01-01T00:00:00Z', tag: 'Red Zone', red_zone: 'spend cap', risk: 'red_zone' }),
    ]
    const { priority, other } = partitionInbox(server, [])
    assert.deepEqual(priority.map((i) => i.id), ['p0', 'p1', 'rz'])
    assert.deepEqual(other, [], 'there is one list, not two buckets')
  })

  it('applies (effective_priority, repo_rank, created_at) only as a client safety net', () => {
    const shuffled = [
      gate({ id: 'p2-old', effective_priority: 2, repo_rank: 1, wait_since: '2026-01-01T00:00:00Z' }),
      gate({ id: 'p1', effective_priority: 1, repo_rank: 5, wait_since: '2026-01-09T00:00:00Z' }),
      gate({ id: 'p2-ranked', effective_priority: 2, repo_rank: 0, wait_since: '2026-01-08T00:00:00Z' }),
      gate({ id: 'p0', effective_priority: 0, repo_rank: 3, wait_since: '2026-01-07T00:00:00Z' }),
    ]
    assert.deepEqual(
      sortInboxFlat(shuffled).map((i) => i.id),
      ['p0', 'p1', 'p2-ranked', 'p2-old'],
      'priority, then repo rank, then oldest wait',
    )
    // A gate with no repo sorts after every listed repo; ties keep server order.
    const unranked = [
      gate({ id: 'listed', effective_priority: 1, repo_rank: 0, wait_since: '2026-01-02T00:00:00Z' }),
      gate({ id: 'unlisted', effective_priority: 1, repo_rank: 99, wait_since: '2026-01-01T00:00:00Z' }),
    ]
    assert.deepEqual(sortInboxFlat(unranked).map((i) => i.id), ['listed', 'unlisted'])
  })

  it('reports one caution badge from risk and never uses it to sort', () => {
    assert.equal(inboxRiskOf(gate({ id: 'a', risk: 'irreversible' })), 'irreversible')
    assert.equal(inboxRiskOf(gate({ id: 'b', red_zone: 'prod' })), 'red_zone')
    assert.equal(inboxRiskOf(gate({ id: 'c' })), '')
    assert.equal(inboxBucketOf(gate({ id: 'd', red_zone: 'x' })), 'priority', 'legacy field: every open ask is in the one list')
    assert.equal(inboxTagOf(gate({ id: 'e', risk: 'irreversible' })), 'Irreversible')
    assert.equal(inboxTagOf(gate({ id: 'f', tag: 'Red Zone' })), 'Red Zone')
  })
})

describe('Withdrawn by owner strip', () => {
  it('collapses withdrawn asks into one strip and leaves the live list in order', () => {
    const needs = [
      gate({ id: 'live-1', effective_priority: 0 }),
      gate({ id: 'wd-1', effective_priority: 1, withdraw_requested: true }),
      gate({ id: 'live-2', effective_priority: 2 }),
      gate({ id: 'wd-2', effective_priority: 3, withdraw_requested: true }),
    ]
    const { live, withdrawn } = splitWithdrawn(needs)
    assert.deepEqual(live.map((i) => i.id), ['live-1', 'live-2'])
    assert.deepEqual(withdrawn.map((i) => i.id), ['wd-1', 'wd-2'])
    // No withdrawn rows: the strip has nothing to show.
    const clean = splitWithdrawn([gate({ id: 'live-1' })])
    assert.deepEqual(clean.withdrawn, [])
  })

  it('feeds the list one live list plus a withdrawn strip, and never selects a withdrawn gate by default', async () => {
    const needs = [
      gate({ id: 'live-1', effective_priority: 0, wait_since: '2026-01-02T00:00:00Z' }),
      gate({ id: 'wd-1', effective_priority: 0, withdraw_requested: true, wait_since: '2026-01-01T00:00:00Z' }),
      gate({ id: 'wd-2', effective_priority: 1, withdraw_requested: true, wait_since: '2026-01-03T00:00:00Z' }),
    ]
    const groups = partitionInbox(needs, [])
    assert.deepEqual(groups.priority.map((i) => i.id), ['live-1'])
    assert.deepEqual(groups.withdrawn.map((i) => i.id), ['wd-1', 'wd-2'], 'withdrawn rows keep the flat order inside the strip')
    const { buildHomeInboxData, buildInboxData, defaultHomeInboxSelection } = await import('../src/inbox/inboxUnifiedModel.ts')
    const data = buildHomeInboxData({ needs })
    assert.deepEqual(data.withdrawn.map((i) => i.id), ['wd-1', 'wd-2'])
    assert.deepEqual(data.gates.map((i) => i.id), ['live-1'], 'withdrawn gates are not live gates')
    assert.equal(data.gateCount, 1)
    assert.equal(defaultHomeInboxSelection(data), 'ask:live-1')
    // A deep link still opens the withdrawn gate: a lead cannot close it, only the owner resolves it.
    assert.equal(defaultHomeInboxSelection(data, { routeAskId: 'wd-2' }), 'ask:wd-2')

    // ...and the key it produces has to resolve to that gate. The strip's row and a deep link both
    // select `ask:<withdrawn id>`; an unresolvable key would open nothing.
    const { findHomeInboxSelection, findInboxSelection } = await import('../src/inbox/inboxUnifiedModel.ts')
    const withdrawn = findHomeInboxSelection(data, 'ask:wd-2')
    assert.equal(withdrawn.kind, 'gate', 'a withdrawn gate key resolves to a gate, not to nothing')
    if (withdrawn.kind !== 'gate') return
    assert.equal(withdrawn.item.id, 'wd-2')
    assert.equal(withdrawn.bucket, 'withdrawn')
    // The live gate still resolves to its own row, and the first withdrawn one too.
    const live = findHomeInboxSelection(data, 'ask:live-1')
    assert.equal(live.kind === 'gate' && live.item.id, 'live-1')
    assert.equal(live.kind === 'gate' && live.bucket, 'priority')
    assert.equal(findHomeInboxSelection(data, 'ask:wd-1').kind, 'gate')
    // An unknown id is still nothing: resolving withdrawn must not turn every key into a gate.
    assert.deepEqual(findHomeInboxSelection(data, 'ask:nope'), { kind: 'none', key: null, item: null })
    // The plain inbox resolver resolves withdrawn gates the same way.
    const inbox = buildInboxData({ needs })
    const row = findInboxSelection(inbox, 'ask:wd-2')
    assert.ok(row && row.kind === 'ask', 'findInboxSelection resolves a withdrawn gate')
    if (row && row.kind === 'ask') {
      assert.equal(row.item.id, 'wd-2')
      assert.equal(row.bucket, 'withdrawn')
    }
    assert.equal(findInboxSelection(inbox, 'ask:nope'), null)
  })
})

describe('card revision (bd comments add does not bump updated_at)', () => {
  it('takes the queue row as the only source, so captured and live always share one shape', () => {
    // A server row with a revision: `<updated_at>#<comment_count>`, the comment count is the second half.
    assert.equal(cardRevision({ updated_at: '2026-01-10T00:00:00Z', revision: '2026-01-10T00:00:00Z#3' }), '2026-01-10T00:00:00Z#3')
    // A row without one (older server, synthetic fixture): the bare stamp, never a client-built `#count`.
    assert.equal(cardRevision({ updated_at: '2026-01-10T00:00:00Z' }), '2026-01-10T00:00:00Z')
    assert.equal(cardRevision({ revision: '  ' , updated_at: '2026-01-10T00:00:00Z' }), '2026-01-10T00:00:00Z')
    assert.equal(cardRevision({}), '')
    assert.equal(cardRevision(null), '')
  })

  it('flags a new comment as a change: the revision moves with the comment count', () => {
    const opened = cardRevision({ updated_at: 'T', revision: 'T#0' })
    const commented = cardRevision({ updated_at: 'T', revision: 'T#1' })
    assert.notEqual(opened, commented, 'a comment posted since the card opened changes the revision')
    assert.equal(cardRevision({ updated_at: 'T', revision: 'T#0' }), opened, 'the same count is the same revision')
  })

  it("advances the card's own baseline after its own question, so it is not stale against itself", () => {
    // The founder posts a question: the row's revision moves T#0 -> T#1 because of THAT write.
    // The card must adopt T#1 as the revision it is working from, or every submit after it is
    // blocked as "updated in the background" and a second banner says "changed since last view".
    const opened = 'T#0'
    const afterOwnQuestion = 'T#1'
    // The queue push for our write has landed: the live revision is the new baseline.
    assert.equal(revisionAfterOwnWrite(opened, afterOwnQuestion), afterOwnQuestion)
    // An already-current baseline is a no-op.
    assert.equal(revisionAfterOwnWrite(afterOwnQuestion, afterOwnQuestion), '')
    // Before the push lands the live revision still equals the opened one: keep waiting, and
    // never invent a revision (adopting T#0 now would flag our own T#1 as stale a moment later).
    assert.equal(revisionAfterOwnWrite(opened, opened), '', 'the write has not shown up yet: nothing to adopt')
    assert.equal(revisionAfterOwnWrite(opened, ''), '', 'no live revision: nothing to adopt')
  })

  it('keeps the render-time stale check clean in the frame its own write lands in', () => {
    // `isStale` is computed DURING the render in which the push for our own question arrives, one
    // commit before the effect can adopt the new revision. The baseline for that frame is the
    // revision the effect is about to adopt, so "Updated in the background" is never painted
    // about the card's own write. (Property: over arbitrary revision strings, an armed frame is
    // never stale on the revision alone, and an unarmed one is the plain captured revision.)
    const opened = 'T#0'
    const afterOwn = 'T#1'
    // Unarmed: exactly the captured revision, whatever the live one is.
    assert.equal(staleBaselineForOwnWrite(opened, null, afterOwn), opened)
    assert.equal(staleBaselineForOwnWrite(opened, undefined, afterOwn), opened)
    // Armed, push not landed yet (live still equals what the write was composed against): captured.
    assert.equal(staleBaselineForOwnWrite(opened, { from: opened }, opened), opened)
    assert.equal(staleBaselineForOwnWrite(opened, { from: opened }, ''), opened)
    // Armed, push landed: the frame compares against the new revision, so it reads as current.
    assert.equal(staleBaselineForOwnWrite(opened, { from: opened }, afterOwn), afterOwn)
    // Through the real stale check: the armed frame is NOT stale on the revision...
    assert.equal(
      detectStaleRevision({ capturedUpdatedAt: staleBaselineForOwnWrite(opened, { from: opened }, afterOwn), liveUpdatedAt: afterOwn, capturedNeedsYou: true, liveNeedsYou: true }).stale,
      false,
    )
    // ...whereas the unarmed frame it replaces was (this is the flash the card used to paint).
    assert.equal(detectStaleRevision({ capturedUpdatedAt: opened, liveUpdatedAt: afterOwn, capturedNeedsYou: true, liveNeedsYou: true }).stale, true)
    // Nothing else is masked: an ask answered by someone else while our write was armed still surfaces.
    assert.equal(
      detectStaleRevision({ capturedUpdatedAt: staleBaselineForOwnWrite(opened, { from: opened }, afterOwn), liveUpdatedAt: afterOwn, capturedNeedsYou: true, liveNeedsYou: false }).stale,
      true,
    )
    // A later external change after the write was disarmed is compared against the adopted revision.
    assert.equal(staleBaselineForOwnWrite(afterOwn, null, 'T#2'), afterOwn)
    assert.equal(detectStaleRevision({ capturedUpdatedAt: afterOwn, liveUpdatedAt: 'T#2' }).stale, true)

    // Arbitrary revisions: an armed frame never reports stale on the revision alone, and the
    // unarmed baseline is exactly the captured revision.
    fc.assert(
      fc.property(fc.string(), fc.string(), fc.string(), (captured, from, live) => {
        const armed = staleBaselineForOwnWrite(captured, { from }, live)
        // Once the push has landed (live differs from what the write was composed
        // against), the armed frame compares against live and is never stale on the
        // revision alone. Before it lands, the baseline is still the captured revision.
        if (live.trim() && live.trim() !== from.trim()) {
          assert.equal(detectStaleRevision({ capturedUpdatedAt: armed, liveUpdatedAt: live }).stale, false)
        } else {
          assert.equal(armed, captured.trim())
        }
        assert.equal(staleBaselineForOwnWrite(captured, null, live), captured.trim())
        assert.equal(staleBaselineForOwnWrite(captured, undefined, live), captured.trim())
      }),
      { numRuns: 500 },
    )
  })
})

describe('provenance label', () => {
  it('reads "per <owner> · <age>" and degrades to an empty string without an owner', () => {
    assert.equal(stripProvenance({ owner_label: 'Helios agent', age: '2h' }), 'per Helios agent · 2h')
    assert.equal(stripProvenance({ owner_label: 'Helios agent' }), 'per Helios agent')
    assert.equal(stripProvenance({ age: '2h' }), '')
    assert.equal(stripProvenance(null), '')
  })

  it('is wired onto the CI, diff-impact and receipt strips, and nowhere without an owner', async () => {
    const { readFileSync } = await import('node:fs')
    const card = readFileSync(new URL('../src/components/AskView.tsx', import.meta.url), 'utf8')
    // The label is the queue row's owner (readable label, else the lead) and the ask's wait age.
    assert.match(card, /stripProvenance\(\{ owner_label: item\.owner_label \|\| item\.lead, age: inboxRowAge\(item\) \}\)/)
    // CI: on the context strip, only when a CI pill is actually there and there is an owner.
    assert.match(card, /contextPills\.some\(\(pill\) => pill\.key === 'ci'\) && provenance && \(/)
    assert.match(card, /<Provenance label=\{provenance\} testId="ask-context-provenance" \/>/)
    // Diff-impact and receipt: the same label on both owner-asserted strips.
    assert.match(card, /<DiffImpactBlock impact=\{diffImpact\} provenance=\{provenance\} \/>/)
    assert.match(card, /<ReceiptStripBlock receipt=\{receipt\} provenance=\{provenance\} \/>/)
  })
})

describe('owner replies render inline', () => {
  it('threads the founder questions and the latest owner reply after the last one', () => {
    const thread = ownerThread([
      { id: 'c1', author: 'lead:helios', created_at: '2026-01-02T00:00:00Z', text: 'Ready to ship.' },
      { id: 'c2', author: 'amaryl', author_label: 'You', created_at: '2026-01-03T00:00:00Z', text: 'FENG_QUESTION Which region?' },
      { id: 'c3', author: 'lead:helios', created_at: '2026-01-03T01:00:00Z', text: 'us-east-1 only.' },
      { id: 'c4', author: 'amaryl', author_label: 'You', created_at: '2026-01-04T00:00:00Z', text: 'FENG_QUESTION And the budget?' },
      { id: 'c5', author: 'lead:helios', created_at: '2026-01-04T02:00:00Z', text: 'The cap is $120.' },
      { id: 'c6', author: 'amaryl', author_label: 'You', created_at: '2026-01-04T03:00:00Z', text: 'HUMAN_ANSWER Approve' },
      // A lead quoting the prefix is not a founder question (and it is a real owner comment, so
      // it is what the owner last said: see the reply assertion below).
      { id: 'c7', author: 'lead:atlas', created_at: '2026-01-04T04:00:00Z', text: 'FENG_QUESTION was asked earlier.' },
    ])
    assert.deepEqual(thread.questions.map((q) => q.text), ['Which region?', 'And the budget?'])
    // The reply is the LATEST owner comment after the last question. Here that is the lead's
    // follow-up note, not the older "$120" answer.
    assert.equal(thread.reply?.text, 'FENG_QUESTION was asked earlier.')
    // Without that note, the newest real answer shows.
    const withoutNote = ownerThread([
      { id: 'c2', author: 'amaryl', author_label: 'You', created_at: '2026-01-03T00:00:00Z', text: 'FENG_QUESTION Which region?' },
      { id: 'c3', author: 'lead:helios', created_at: '2026-01-03T01:00:00Z', text: 'us-east-1 only.' },
      { id: 'c4', author: 'amaryl', author_label: 'You', created_at: '2026-01-04T00:00:00Z', text: 'FENG_QUESTION And the budget?' },
      { id: 'c5', author: 'lead:helios', created_at: '2026-01-04T02:00:00Z', text: 'The cap is $120.' },
    ])
    assert.equal(withoutNote.reply?.text, 'The cap is $120.')
    // No question yet: no thread, even with comments.
    assert.deepEqual(ownerThread([{ id: 'c1', text: 'Ready to ship.' }]), { questions: [], reply: null })
    assert.deepEqual(ownerThread(undefined), { questions: [], reply: null })
  })

  it('shows the LATEST owner reply after the last question, never the oldest', () => {
    // Rows arrive oldest first. The owner answered twice since the question; the card must show
    // the newest answer, not the first one (a stale first reply reads as "still wrong").
    const thread = ownerThread([
      { id: 'c1', author: 'amaryl', author_label: 'You', created_at: '2026-01-03T00:00:00Z', text: 'FENG_QUESTION Which region?' },
      { id: 'c2', author: 'lead:helios', created_at: '2026-01-03T01:00:00Z', text: 'us-east-1 only.' },
      { id: 'c3', author: 'lead:helios', created_at: '2026-01-03T02:00:00Z', text: 'Correction: us-east-1 and eu-west-1.' },
      { id: 'c4', author: 'lead:helios', created_at: '2026-01-03T03:00:00Z', text: 'Final: all regions, behind the flag.' },
    ])
    assert.equal(thread.reply?.text, 'Final: all regions, behind the flag.')
    assert.equal(thread.reply?.id, 'c4')
    // The same holds when the rows are given newest first: order is by timestamp, not position.
    const reversed = ownerThread([
      { id: 'c4', author: 'lead:helios', created_at: '2026-01-03T03:00:00Z', text: 'Final: all regions, behind the flag.' },
      { id: 'c2', author: 'lead:helios', created_at: '2026-01-03T01:00:00Z', text: 'us-east-1 only.' },
      { id: 'c1', author: 'amaryl', author_label: 'You', created_at: '2026-01-03T00:00:00Z', text: 'FENG_QUESTION Which region?' },
    ])
    assert.equal(reversed.reply?.text, 'Final: all regions, behind the flag.')
  })

  it('never shows an automated board comment as the owner reply', () => {
    // The board posts delivery/automation notes in the owner's voice slot. They are not an answer.
    const automated = [
      { id: 'n1', author: 'answer-deliver', created_at: '2026-01-03T01:00:00Z', text: 'NUDGE Delivered to lead:helios.' },
      { id: 'n2', author: 'watcher', created_at: '2026-01-03T01:30:00Z', text: 'HANDOFF from=watcher to=helios\nStill waiting.' },
      { id: 'n3', author: 'watcher', created_at: '2026-01-03T02:00:00Z', text: 'WORKER_STALL No turn for 2h.' },
      { id: 'n4', author: 'amaryl', author_label: 'You', created_at: '2026-01-03T02:30:00Z', text: 'HUMAN_ANSWER Approve' },
    ]
    const base = { id: 'c1', author: 'amaryl', author_label: 'You', created_at: '2026-01-03T00:00:00Z', text: 'FENG_QUESTION Which region?' }
    // Only automated rows after the question: still waiting on the owner.
    assert.deepEqual(ownerThread([base, ...automated]), {
      questions: [{ id: 'c1', author: 'You', createdAt: '2026-01-03T00:00:00Z', text: 'Which region?' }],
      reply: null,
    })
    // A real owner reply that came BEFORE a later automated note is still the reply (the newest real one).
    const real = { id: 'c2', author: 'lead:helios', created_at: '2026-01-03T01:15:00Z', text: 'us-east-1 only.' }
    assert.equal(ownerThread([base, ...automated, real]).reply?.text, 'us-east-1 only.')
  })
})

describe('Need more information is a non-consuming reply', () => {
  it('composes a bare question (no "Need more information:" answer prefix)', () => {
    assert.equal(composeQuestion('  Which region?  '), 'Which region?')
    assert.equal(composeQuestion('   '), '')
    assert.equal(QUESTION_PREFIX, 'FENG_QUESTION')
  })

  it('posts to /api/question and never calls /api/answer', async () => {
    const calls: Array<{ url: string; method: string; body: Record<string, unknown> }> = []
    const origFetch = globalThis.fetch
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      calls.push({ url, method: init?.method || 'GET', body: init?.body ? JSON.parse(String(init.body)) : {} })
      return new Response(JSON.stringify({ ok: true, id: 'demo-g1', gate_open: true, resolved: false }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }) as typeof fetch
    try {
      const res = await askQuestion('demo-g1', 'Which region?', { expectedUpdatedAt: '2026-01-10T00:00:00Z#0' })
      assert.equal(res.status, 200)
      assert.equal(res.data.gate_open, true)
    } finally {
      globalThis.fetch = origFetch
    }
    assert.equal(calls.length, 1)
    assert.equal(calls[0].method, 'POST')
    assert.equal(new URL(calls[0].url, 'http://x').pathname, '/api/question')
    assert.ok(!calls.some((c) => c.url.includes('/api/answer')), 'never posts an answer')
    assert.equal(calls[0].body.issue_id, 'demo-g1')
    assert.equal(calls[0].body.body, 'Which region?')
    assert.ok(!('challenge_id' in calls[0].body), 'no passkey challenge')
    assert.ok(!('webauthn' in calls[0].body))
  })

  it('is wired so the info choice can only reach the question endpoint, never the answer one', async () => {
    const { readFileSync } = await import('node:fs')
    const api = readFileSync(new URL('../src/api.ts', import.meta.url), 'utf8')
    const card = readFileSync(new URL('../src/components/AskView.tsx', import.meta.url), 'utf8')
    const app = readFileSync(new URL('../src/App.tsx', import.meta.url), 'utf8')
    // The question client posts to /api/question and nothing else.
    const askQuestionSrc = api.slice(api.indexOf('export async function askQuestion('), api.indexOf('export async function submitNudge('))
    assert.match(askQuestionSrc, /fetchJson<Record<string, unknown>>\('\/api\/question'/)
    assert.doesNotMatch(askQuestionSrc, /\/api\/answer/)
    // In the card, the info choice branch calls onAskQuestion and returns; it never falls through to onSubmitAnswer.
    const sendSrc = card.slice(card.indexOf('const send = async (force = false) =>'), card.indexOf('const send = async (force = false) =>') + 1400)
    const infoBranch = sendSrc.slice(sendSrc.indexOf('if (isQuestion) {'), sendSrc.indexOf('if (!body) return'))
    assert.match(infoBranch, /onAskQuestion\(item\.id, note\.trim\(\)/)
    assert.doesNotMatch(infoBranch, /onSubmitAnswer/)
    // App wires the info choice to the question callback, which calls askQuestion and never submitAnswer.
    // Every onAskQuestion= binding in App.tsx is collected, whatever its shape. The card element is
    // mounted twice, the Home card and the rail card, through one render: there is exactly one
    // binding, and both cards go through it. A binding may only be the callback itself or an arrow
    // that forwards what the card passed to question( and does nothing else: it never answers and
    // never calls the API past the callback.
    const bindings: string[] = []
    for (let at = app.indexOf('onAskQuestion='); at >= 0; at = app.indexOf('onAskQuestion=', at + 1)) {
      const open = app.indexOf('{', at)
      assert.equal(open, at + 'onAskQuestion='.length, 'a binding is a JSX expression: onAskQuestion={...}')
      let depth = 0
      let close = -1
      for (let i = open; i < app.length; i++) {
        if (app[i] === '{') depth++
        else if (app[i] === '}' && --depth === 0) {
          close = i
          break
        }
      }
      assert.ok(close > open, 'the binding closes')
      bindings.push(app.slice(open + 1, close).trim())
    }
    const surfaces = [...app.matchAll(/\brenderAsk\([^)]*'(main|rail)'\)/g)].map((m) => m[1])
    assert.deepEqual(surfaces, ['main', 'rail'], 'the card element is mounted for the Home card and the rail card')
    assert.equal([...app.matchAll(/\brenderAsk\(/g)].length, 2, 'and for nothing else')
    assert.equal(bindings.length, 1, 'so there is exactly one onAskQuestion= binding, and both cards go through it')
    for (const binding of bindings) {
      // The arrow hands the card's three arguments to question( in the same order, plus at most the
      // surface: the callback's own parameter, or a literal. Nothing else may be an argument.
      const forwardsToQuestion =
        /^\(\s*(\w+)\s*,\s*(\w+)\s*,\s*(\w+)\s*\)\s*=>\s*question\(\s*\1\s*,\s*\2\s*,\s*\3\s*(?:,\s*(?:surface|'main'|'rail'))?\s*\)$/
      assert.ok(
        binding === 'question' || forwardsToQuestion.test(binding),
        `onAskQuestion is {question} or an arrow that only calls question(...): got ${binding}`,
      )
      assert.doesNotMatch(binding, /submitAnswer|askQuestion/, 'the binding never answers, and never calls the API past the callback')
    }
    const questionCb = app.slice(app.indexOf('const question = useCallback('), app.indexOf('const handleResolveAlert = useCallback('))
    assert.match(questionCb, /askQuestion\(id, cleanBody, opts\)/)
    assert.doesNotMatch(questionCb, /submitAnswer|setPendingAnswered|navigate\(\{ name: 'needs' \}/)
    // "Need more information" is never composed into an answer body any more.
    assert.doesNotMatch(card, /head = 'Need more information'/)
  })

  it('arms its own write before the POST, so no banner ever flashes about its own question', async () => {
    // After the founder's own question the row's revision moves (T#0 -> T#1). The card used to keep
    // T#0 as its baseline, so it showed a stale banner AND "changed since last view", and blocked
    // the next submit. The card now arms its write BEFORE the POST (the server pushes the new row
    // before it answers), adopts the live revision in the commit it arrives in, and clears the note.
    const { readFileSync } = await import('node:fs')
    const card = readFileSync(new URL('../src/components/AskView.tsx', import.meta.url), 'utf8')
    const send = card.slice(card.indexOf('const send = async (force = false) =>'), card.indexOf('const requestSend = () => {'))
    const info = send.slice(send.indexOf('if (isQuestion) {'), send.indexOf('if (!body) return'))
    const armAt = info.indexOf('setOwnWrite({ issueId: item.id, from: ')
    const postAt = info.indexOf('await onAskQuestion(')
    assert.ok(armAt >= 0 && postAt >= 0, 'the question path both arms its write and posts')
    // Armed BEFORE the POST: the server pushes the new revision before it answers, so a card that
    // only armed itself afterwards rendered two false banners for one commit and then cleared them.
    assert.ok(armAt < postAt, 'the card must arm its own write before awaiting the POST')
    // The baseline is never advanced in send(): a new revision is adopted only by the effect, once
    // the server has confirmed it. send() writes capturedRev in exactly one place, on refusal, to
    // RESTORE the revision the write was composed against (undoing a guessed adoption).
    const capturedWrites = [...info.matchAll(/setCapturedRev\(/g)]
    assert.equal(capturedWrites.length, 1, 'send() touches the baseline only on refusal')
    // A refused write (stale 409, error) returns false, wrote nothing, and must disarm AND restore:
    // while armed, the effect may have adopted a revision that was not ours (a change that landed
    // between composing and the server's refusal). That is a real conflict the server's verdict
    // must still be allowed to show, so the baseline goes back to what this was composed against.
    const afterPost = info.slice(postAt)
    assert.match(
      afterPost,
      /if \(sent === false\) \{\s*setOwnWrite\(null\)\s*setCapturedRev\(\{ issueId: item\.id, updatedAt: expectedUpdatedAt \|\| liveRevision, needsYou: Boolean\(item\.needs_you\) \}\)\s*return/,
      'a refused question disarms and restores the composed-against revision',
    )
    // The note that was just sent is cleared, with its baseline, so it is not re-sent or guarded as unsent.
    assert.match(afterPost, /setNote\(''\)/)
    assert.match(afterPost, /baselineNoteRef\.current = ''/)
    // The effect that adopts the revision moves BOTH marks together (the captured baseline and the
    // last-view mark), so neither banner can fire against the card's own write.
    const effect = card.slice(card.indexOf('const next = revisionAfterOwnWrite('), card.indexOf('// Highlight an ask whose revision changed'))
    assert.match(effect, /setCapturedRev\(\{ issueId: item\.id, updatedAt: next/)
    assert.match(effect, /lastViewRef\.current = \{ issueId: item\.id, updatedAt: next \}/)
    assert.match(effect, /rememberLastViewedRevision\(storage, item\.id, next\)/)
    assert.match(effect, /setChangedSinceLastView\(null\)/)
    assert.match(effect, /setOwnWrite\(null\)/, 'the mark is one-shot: a later external change is still reported')
    // ...and it sits BEFORE the last-view effect, so that effect sees the new revision as already viewed.
    assert.ok(
      card.indexOf('const next = revisionAfterOwnWrite(') < card.indexOf('const change = evaluateLastView('),
      'the own-write effect must run before the last-view effect',
    )
  })
})
