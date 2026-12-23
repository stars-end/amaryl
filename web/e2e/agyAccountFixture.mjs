/**
 * Synthetic Antigravity multi-account fixtures for the browser gates, shared by the
 * fixture server and the specs that intercept the account routes themselves.
 *
 * Made-up account ids, labels and percentages only: nothing here names a real profile
 * directory, email or host. `accountFixture(activeId)` returns the `/api/agy/accounts`
 * shape with exactly one account marked active, so a switch is observable in the payload.
 */

/** A reset stamp `ms` from now, in the ISO form the backend sends. */
function resetIn(ms) {
  return new Date(Date.now() + ms).toISOString().replace(/\.\d{3}Z$/, 'Z')
}

/**
 * Two configured accounts, each with the Gemini and Claude & GPT groups the backend emits
 * per signed-in account (`gemini` + `3p`, 5h / 7d windows). The first is low on weekly
 * quota and the second is healthy, so the two accounts' bars and badges differ.
 */
const SYNTHETIC_ACCOUNTS = [
  {
    id: 'primary',
    label: 'Primary',
    app_data_dir: 'antigravity-cli',
    available: true,
    signed_in: true,
    gemini_5h_pct: 69,
    gemini_weekly_pct: 8,
    claude_5h_pct: 100,
    claude_weekly_pct: 100,
    groups: [
      {
        id: 'gemini',
        label: 'Gemini',
        primary: true,
        windows: [
          { id: '5h', label: '5h', left_pct: 69, used_pct: 31, resets_at: resetIn(3 * 3600_000 + 12 * 60_000) },
          { id: '7d', label: '7d', left_pct: 8, used_pct: 92, resets_at: resetIn(4 * 86400_000 + 5 * 3600_000) },
        ],
      },
      {
        id: '3p',
        label: 'Claude & GPT',
        primary: false,
        windows: [
          { id: '5h', label: '5h', left_pct: 100, used_pct: 0, resets_at: '' },
          { id: '7d', label: '7d', left_pct: 100, used_pct: 0, resets_at: '' },
        ],
      },
    ],
  },
  {
    id: 'secondary',
    label: 'Secondary',
    app_data_dir: 'antigravity-secondary',
    available: true,
    signed_in: true,
    gemini_5h_pct: 94,
    gemini_weekly_pct: 86,
    claude_5h_pct: 100,
    claude_weekly_pct: 92,
    groups: [
      {
        id: 'gemini',
        label: 'Gemini',
        primary: true,
        windows: [
          { id: '5h', label: '5h', left_pct: 94, used_pct: 6, resets_at: resetIn(3 * 3600_000 + 12 * 60_000) },
          { id: '7d', label: '7d', left_pct: 86, used_pct: 14, resets_at: resetIn(4 * 86400_000 + 5 * 3600_000) },
        ],
      },
      {
        id: '3p',
        label: 'Claude & GPT',
        primary: false,
        windows: [
          { id: '5h', label: '5h', left_pct: 100, used_pct: 0, resets_at: '' },
          { id: '7d', label: '7d', left_pct: 92, used_pct: 8, resets_at: '' },
        ],
      },
    ],
  },
]

/** A third account that is configured but signed out: its badge reads "Sign in". */
const SIGNED_OUT_ACCOUNT = {
  id: 'spare',
  label: 'Spare',
  app_data_dir: 'antigravity-spare',
  available: false,
  signed_in: false,
  error: 'Please sign in',
}

/** A configured account whose quota poll failed: signed out, with the poll error on the row. */
const ERRORED_ACCOUNT = {
  id: 'backup',
  label: 'Backup',
  app_data_dir: 'antigravity-backup',
  available: false,
  signed_in: false,
  error: 'quota poll timed out',
}

/** An unknown active id falls back to the first account so a payload never has zero active rows. */
const activeIndex = (activeId) => Math.max(0, SYNTHETIC_ACCOUNTS.findIndex((a) => a.id === activeId))

/**
 * The `/api/agy/accounts` payload with `activeId` active, plus the signed-out spare when
 * `withSpare` and the errored backup when `withErrored`. Both extras default off.
 */
export function accountFixture(activeId = 'primary', { withSpare = false, withErrored = false } = {}) {
  const idx = activeIndex(activeId)
  const accounts = SYNTHETIC_ACCOUNTS.map((a, i) => ({ ...a, active: i === idx }))
  if (withSpare) accounts.push({ ...SIGNED_OUT_ACCOUNT, active: false })
  if (withErrored) accounts.push({ ...ERRORED_ACCOUNT, active: false })
  return { ok: true, active_account: accounts[idx].id, accounts }
}

/** The groups of the active account, for `usage.agy.groups`. */
export function activeGroups(activeId) {
  return SYNTHETIC_ACCOUNTS[activeIndex(activeId)].groups
}

/** The badge text `formatAgyAccountSummary` renders for an account, by id. */
export const ACCOUNT_BADGES = { primary: '7d 8% · 5h 69%', secondary: '7d 86% · 5h 94%', spare: 'Sign in' }

/** Provider group ids every signed-in account carries, in backend order. */
export const ACCOUNT_GROUP_IDS = ['gemini', '3p']
