/** What became of the delivery of a recorded answer to the agent that owns the work. */
import type { DecisionLayout } from './lib/decisionLayout'

export interface DeliveryState {
  state: 'sending' | 'delivered' | 'queued' | 'failed' | 'none'
  at: string
  target: string
  /** Repo lead it went to, when the delivery command routed by repo. */
  lead: string
  session: string
  detail: string
  /** Readable name of where it went, resolved in the app from live sessions. */
  where?: string
}

export interface BlockedWorkItem {
  id: string
  title: string
  status: string
  assignee: string
  priority?: number | null
  metadata?: Record<string, unknown>
}

export interface AskComment {
  id: string
  author: string
  author_label?: string
  created_at?: string | null
  text: string
}

/** Deterministic, content-free context strip for one ask. */
export interface DecisionContext {
  repo?: string
  epic?: string
  epic_title?: string
  pr?: string
  pr_url?: string
  blocks?: number
  ci?: string
  reversibility?: 'reversible' | 'irreversible' | ''
  /** PR B receipt strip: target environment, spend cap meter, irreversible callout. */
  target_env?: string
  spend_cap?: number | null
  spend_used?: number | null
  /** PR B diff-impact bar for the linked PR. Absent/None means no bar. */
  pr_additions?: number | null
  pr_deletions?: number | null
  pr_files?: number | null
  key_hunk?: string
}

/** Optional per-option consequence and short tags keyed by exact option label. */
export interface OptionDetail {
  label: string
  consequence?: string
  tags?: string[]
  /**
   * What choosing this option does to the work, as the Bead states it:
   * `resume` lets it run, `defer` pauses it, `stop` ends it, `reroute` sends it
   * elsewhere. A `defer` or `stop` option is a Hold and is drawn and worded as
   * one. Absent on a legacy ask: the option is treated as an ordinary choice.
   */
  intent?: 'resume' | 'stop' | 'defer' | 'reroute'
}

/** Typed evidence entry: image, mermaid, pr, spend, link, or text. */
export interface EvidenceItem {
  kind: 'image' | 'mermaid' | 'pr' | 'spend' | 'link' | 'text' | string
  text: string
  href?: string
  caption?: string
  /** For an image: which side of the Before/After screenshot compare it belongs to. */
  role?: 'before' | 'after'
}

export type AskFields = Pick<
  QueueItem,
  | 'ask_source'
  | 'ask_comment'
  | 'ask_kind'
  | 'ask'
  | 'ask_headline'
  | 'ask_context'
  | 'rec_why'
  | 'rec'
  | 'rec_index'
  | 'options'
  | 'option_details'
  | 'evidence'
  | 'evidence_items'
  | 'ask_before'
  | 'ask_after'
  | 'decision_context'
  | 'red_zone'
  | 'draft'
>

export interface QueueItem {
  id: string
  section: 'NEEDS YOU' | 'WAITING' | string
  needs_you: boolean
  title: string
  subtitle: string
  detail: string
  age?: string
  updated_at?: string
  /** Gate created_at (fallback updated_at): wait clock, never reset by owner comments. */
  wait_since?: string
  created_at?: string
  /** Legacy v1.0 bucket; every open ask is in the one flat list now. */
  bucket?: 'priority' | 'other'
  /**
   * Flat Needs Decision order, computed by the server: lowest priority among
   * the open work the gate blocks (P2 when it blocks nothing; never the gate's
   * own priority), the repo's rank in the configured repo order, then wait age.
   */
  effective_priority?: number
  repo_rank?: number
  /** One caution badge: `red_zone` (PROD / Red Zone), `irreversible`, or empty. Never a sort key. */
  risk?: 'red_zone' | 'irreversible' | '' | string
  /** A lead asked to withdraw this ask; the gate stays open and collapses into the Withdrawn strip. */
  withdraw_requested?: boolean
  /** Comments on the gate; `bd comments add` does not bump updated_at. */
  comment_count?: number
  /** Card revision: `<updated_at>#<comment_count>`. */
  revision?: string
  /** One quiet, content-free row tag: Red Zone, Irreversible, PROD, blocks N, or empty. */
  tag?: string
  repo?: string
  lead?: string
  urgency?: 'blocking_active' | 'blocking_open' | 'stale'
  blocked_work?: BlockedWorkItem[]
  /** Where the question came from; `none` means the owner wrote no question. */
  ask_source?: 'structured' | 'comment' | 'none'
  ask_comment?: AskComment | null
  ask_kind?: 'permission' | 'auth' | 'question'
  ask?: string
  ask_headline?: string
  ask_context?: string
  rec_why?: string
  rec?: string
  rec_index?: number | null
  options?: string[]
  option_details?: OptionDetail[]
  red_zone?: string
  evidence?: string[]
  evidence_items?: EvidenceItem[]
  ask_before?: string
  ask_after?: string
  decision_context?: DecisionContext
  draft?: string
  priority?: number | null
  owner?: string
  blocked_id?: string
  answered_at?: string
  owner_label?: string
  ask_title?: string
  blocked_title?: string
  answer?: string
  stale?: boolean
  delivery?: DeliveryState | null
}

export interface IntentItem {
  id: string
  title: string
  description: string
  repo: string
  created_at?: string | null
  age: string
}

export interface SoftAlert {
  version: number
  key: string
  severity: 'warn' | 'info' | 'error' | string
  status: 'active' | 'resolved' | string
  source: string
  repo: string
  bead: string
  summary: string
  action: string
  created_at: string
  updated_at: string
  resolved_at: string | null
  ttl_seconds: number
  needs_founder?: boolean
  /** System-1 decision-model priority metadata (absent when unavailable/unscored). */
  priority_score?: number
  priority_tier?: 'top' | 'normal' | 'low' | string
  noul_scores?: Record<string, number>
  priority_unavailable?: boolean
}

export interface SidebarConfig {
  primary_leads: string[]
  /** Parsed for backward compatibility; no longer changes behaviour (every repo is a single-agy repo). */
  agy_only_leads: string[]
  collapse_secondary_sections: boolean
  /** Repo group order; a list of names or a table keyed by repo name with an optional `color`. */
  repos?: string[] | Record<string, { color?: string } | undefined>
  /** Optional last-resort agy target for scope chats when nothing matches the repo; empty = first available. */
  fallback_agy_target?: string
}

export interface HealthResponse {
  ok: boolean
  version?: string
  build?: string
  demo?: boolean
  auth_mode?: 'demo' | 'webauthn'
  sidebar?: SidebarConfig
}

// --- Local-only UI telemetry ---

export type {
  TelemetryEvent,
  TelemetryOverdueRoute,
  TelemetryRoute,
  TelemetryStatus,
  TelemetrySubtab,
} from './lib/telemetryModel'
import type { TelemetryStatus } from './lib/telemetryModel'

export interface TelemetryExport {
  version: number
  exported_at: string
  retention_days: number
  route_policy: TelemetryStatus['route_policy']
  events: Record<string, unknown>[]
  view_daily: {
    day: string
    route: string
    subtab: string
    active_ms: number
    visits: number
    events: number
    last_seen_at: string
  }[]
}

export interface QueueResponse {
  queue_source_state?: 'complete' | 'partial' | 'unavailable'
  refresh_seconds?: number
  items: QueueItem[]
  counts: Record<string, number>
  intents: IntentItem[]
  alerts?: SoftAlert[]
  as_of: string | null
  title?: string
  owner_name?: string
  demo?: boolean
  optional_link_template?: string
  passkey_enrolled?: boolean
  auth_mode?: 'demo' | 'webauthn'
}

export type WorkObligationOwner = 'Worker' | 'GitHub' | 'Lead' | 'Release' | 'Founder'

export interface WorkEntry {
  why?: string
  at?: string | null
  issue: {
    id: string
    title: string
    status?: string
    assignee?: string
    priority?: number | null
    labels?: string[]
    pr_url?: string | null
    pr_number?: number | null
    needs_founder?: boolean
    metadata?: Record<string, unknown>
  }
}

export interface WorkLane {
  lane: string
  in_flight: WorkEntry[]
  stuck: WorkEntry[]
  shipped: WorkEntry[]
}

export interface WorkResponse {
  lanes: WorkLane[]
  as_of: string | null
}

export interface PeerReviewItem {
  reviewer: string
  verdict: 'SHIP' | 'HOLD' | string
  sha: string
  summary: string
  blockers: string[]
  notes: string[]
  blocker_count: number
  author?: string
  created_at?: string | null
}

export interface ReviewHoldItem {
  id: string
  title: string
  assignee: string
  reviewer: string
  sha: string
  summary: string
  blocker_count: number
  created_at?: string | null
}

export interface FocusItem {
  id: string
  title: string
  status: string
  human_status: string
  priority?: number | null
  assignee: string
  updated_at?: string | null
  age: string
  is_stale: boolean
  triage_reason: string
  latest_review?: PeerReviewItem | null
}

export interface LeadRow {
  lead: string
  slug: string
  state: string
  receipt_age: string
  active_workers?: number | null
  active_workers_estimate: boolean
  stale_workers: number
  /** Lead capacity, three separate counts (all in items). Null for a paused or coordinator lead; absent on an older payload. */
  coding_workers?: number | null
  /** In-progress Beads with an open PR: waiting on CI or the merge queue. */
  pr_pending?: number | null
  /** Beads this lead has deferred. A hold is parked, not a slot. */
  deferred_holds?: number | null
  is_stale: boolean
  latest_review?: PeerReviewItem | null
  role?: string
  /** A paused lead holds no slots: its capacity counts are null and it gets no breakdown row. */
  paused?: boolean
  repo?: string
  order?: number
  glyph?: string
  tone?: string
  agy_alias?: string
  aliases?: string[]
  default?: boolean
  /** Display-only label; routing and matching stay keyed on `slug`. */
  display_name?: string
  current: {
    id: string
    title: string
    status: string
    updated_at?: string | null
  } | null
}

export interface SpecProof {
  repo?: string
  counts?: Record<string, number>
  failing_details?: Array<{ requirement?: string; path?: string }>
}

export type TriageKind = 'blocked' | 'stalled' | 'unassigned'

export interface TriageItem {
  id: string
  title: string
  priority?: number | null
  reason: string
  age: string
  updated_at?: string | null
  triage_kind?: TriageKind
  repo?: string
}

export interface ClosedItem {
  id: string
  title: string
  priority?: number | null
  closed_at?: string | null
  labels?: string[]
  age: string
}

export interface ActivityEvent {
  id: string
  time: string
  created_at?: string | null
  author_display: string
  author_lead: string
  issue_lead: string
  issue_id: string
  kind: string
  detail: string
}

export interface CompactIssue {
  id: string
  title: string
  status: string
  human_status: string
  priority?: number | null
  assignee: string
  updated_at?: string | null
  labels?: string[]
  closed_at?: string | null
}

export interface InternalsInfo {
  version: string
  demo: boolean
  refresh_seconds?: number
  full_refresh_seconds?: number
  delivery_command?: string
  focus_mode?: string
  leads_mode?: string
  timezone?: string
}

/** Non-routine accepted strategy outcome projected into the Unified Priority Inbox. */
export interface AcceptedOutcomeRow {
  outcome_key: string
  key: string
  bead: string
  title?: string
  mode: string
  acceptor: string
  build: string
  requested: string
  delivered: string
  evidence: string[]
  implications: string[]
  notify_roles: string[]
  notify_consent: boolean
  auto_assess: boolean
  actor: string
  model: string
  at: string
  revision: number | null
  outcome_spec_ref: string
  project: string
  topic: string
  lifecycle_state: string
  bead_status: string
  bead_missing: boolean
  read_states: Record<string, string>
  reviewed_by: string[]
  review_later_by: string[]
  unread_by: string[]
  priority: 'urgent' | 'high' | string
  tier?: 'urgent' | 'high' | string
  red_zone: boolean
}

export interface BoardResponse {
  focus_title: string
  focus_mode: string
  leads_mode: string
  focus_now: FocusItem[]
  leads: LeadRow[]
  review_holds?: ReviewHoldItem[]
  specs: SpecProof[]
  triage: TriageItem[]
  triage_old: TriageItem[]
  triage_cap: number
  closed: ClosedItem[]
  activity: ActivityEvent[]
  all_issues: CompactIssue[]
  deferred?: CompactIssue[]
  /** Durable all-status strategy homes and retained topics (never age out with the 24h closed window). */
  strategy?: CompactIssue[]
  /** Urgent and high accepted outcomes for the Unified Priority Inbox (routine work is excluded). */
  high_priority_outcomes?: AcceptedOutcomeRow[]
  lanes: WorkLane[]
  internals: InternalsInfo
  as_of: string | null
}

export interface DependencyLink {
  id: string
  title: string
  status?: string
  priority?: number | null
  dependency_type?: string
}

export type BeadActionKind =
  | 'comment'
  | 'close'
  | 'reopen'
  | 'unclaim'
  | 'set_priority'
  | 'park'
  | 'defer'
  | 'dispatch_to_lead'

export interface BeadActionParams {
  action: BeadActionKind
  body?: string
  reason?: string
  priority?: number
  lead?: string
  expected_updated_at?: string
  force?: boolean
}

export interface PushVapidKeyResponse {
  enabled?: boolean
  configured: boolean
  public_key: string | null
  reason?: string
}

export interface PushSubscriptionPublic {
  endpoint: string
  user_agent: string | null
  principal: string
  created_at: string
  updated_at: string
}

export interface PushSubscriptionsResponse {
  enabled?: boolean
  subscriptions: PushSubscriptionPublic[]
  reason?: string
}

export interface PushTestResponse {
  ok: boolean
  enabled?: boolean
  configured?: boolean
  attempted?: number
  delivered?: number
  expired_count?: number
  reason?: string
  detail?: string
}

export interface DetailResponse {
  issue: Record<string, unknown>
  comments: Array<{
    id?: string
    author?: string
    author_label?: string
    created_at?: string
    text?: string
  }>
  peer_reviews?: PeerReviewItem[]
  blocked_by?: DependencyLink[]
  blocks?: DependencyLink[]
  /** What was asked, also for an answered ask (the founder-ask comment before the answer). */
  ask?: AskFields
  /** The newest answer the board recorded on this Bead. */
  answer?: { id: string; created_at?: string | null; text: string } | null
  /** Validated + locally hydrated Decision Artifact v1 view (only when metadata opts in). */
  decision_view?: DecisionView | null
}

export interface WorkerSession {
  session_id: string
  bead?: string
  title: string
  active?: boolean
  session_url: string
  updated_at?: string
  last_turn_id?: string
  needs_attention?: '' | 'permission' | 'question' | string
  attention_summary?: string
  remote?: boolean
  worker_host?: string
  worker_backend?: string
  worker_state?: string
  repo?: string
  /** Evidence-derived capacity signals carried from runtime telemetry; never manually maintained flags. */
  last_progress_at?: string
  last_tool?: string
  phase?: string
  activity?: string
  in_flight_inference?: boolean
  provider_wait?: boolean
  ttft_ms?: number | null
  running_tests?: boolean
  waiting_external?: boolean
  waiting_on?: string
  investigating?: boolean
  recovering?: boolean
  stalled?: boolean
}

export interface ReviewTarget {
  session_title?: string
  session_id?: string
  session_url?: string
  directory?: string
  workers?: WorkerSession[]
  target_name: string
  window_label: string
  block_id: string
  app: string
  state: string
  delivery_mode: string
  read_only?: boolean
  runtime?: string
  pin_state?: '' | 'pinned' | 'tab' | 'missing'
  adhoc?: boolean
  model?: string
  thought_level?: string
  updated_at?: string
  last_preview?: string
  last_turn_id?: string
  needs_attention?: '' | 'permission' | 'question' | 'error' | string
  attention_summary?: string
  carry_over?: AgyCarryoverPreview | null
}

export interface SessionEventPayload {
  source: 'agy' | 'opencode' | 'beads' | string
  target_name: string
  parent_target?: string
  label?: string
  session_id?: string
  kind: 'turn_complete' | 'error' | 'permission' | 'needs_attention' | 'gate' | string
  attention_kind?: 'permission' | 'question' | ''
  prev_state?: string
  state?: string
  summary?: string
  at?: string
  turn_id?: string
  issue_id?: string
  worker_host?: string
  worker_backend?: string
}

export interface AgyConfigChoice {
  value: string
  name: string
  description?: string
}

export interface AgyConfigOption {
  id: string
  name: string
  category?: string
  type?: string
  currentValue: string
  options?: AgyConfigChoice[]
}

export interface AgyToolDiff {
  path: string
  oldText: string
  newText: string
}

export interface AgyToolCall {
  id: string
  title: string
  kind?: string
  status?: string
  input?: string
  summary?: string
  diffs?: AgyToolDiff[]
}

export interface AgyCarryoverPreviewMessage {
  role: 'user' | 'assistant' | string
  text: string
  at?: string
}

export interface AgyCarryoverPreview {
  from_account: string
  from_label: string
  to_account: string
  to_label?: string
  from_session_id?: string
  from_title?: string
  to_session_id?: string
  consumed?: boolean
  turn_count: number
  captured_at?: string
  preview_messages?: AgyCarryoverPreviewMessage[]
}

// --- Session widget protocol v1 ---
// Server-attached from ```amaryl-widget fenced blocks; display only, never a gate.
export type WidgetColumnUnit = 'usd' | 'percent' | 'count' | 'duration_ms'

export interface WidgetColumn {
  label: string
  align?: 'left' | 'center' | 'right'
  /** Display-only typed formatting for numeric cells in this column. */
  unit?: WidgetColumnUnit
}

export interface WidgetChoiceOption {
  label: string
  detail?: string
}

export interface WidgetChoices {
  kind: 'choices'
  title?: string
  prompt: string
  options: WidgetChoiceOption[]
}

export interface WidgetCompare {
  kind: 'compare'
  title?: string
  columns: WidgetColumn[]
  rows: Array<
    | { label: string; left: string | number | boolean | null; right: string | number | boolean | null }
    | Array<string | number | boolean | null>
  >
  /** Decision artifact only: highlight cells that differ between columns. */
  highlight_diff?: boolean
}

export interface WidgetTable {
  kind: 'table'
  title?: string
  columns: WidgetColumn[]
  rows: Array<Array<string | number | boolean | null>>
  /** Decision artifact only: render client-side column sort controls. */
  sortable?: boolean
}

export interface WidgetDiagram {
  kind: 'diagram'
  title?: string
  source: string
}

export interface WidgetGallery {
  kind: 'gallery'
  title?: string
  items: Array<{ src: string; caption?: string; role?: 'before' | 'after' }>
  /** Decision artifact only: render a before/after scrub control when both roles exist. */
  compare_slider?: boolean
}

export type WidgetKpiUnit = WidgetColumnUnit
export type WidgetKpiTone = 'neutral' | 'live' | 'attn' | 'risk'

export interface WidgetKpiItem {
  label: string
  value: string | number
  unit?: WidgetKpiUnit
  delta?: string
  tone?: WidgetKpiTone
  detail?: string
}

export interface WidgetKpiStrip {
  kind: 'kpi_strip'
  title?: string
  items: WidgetKpiItem[]
}

export type WidgetChartType = 'bar' | 'line'
export type WidgetChartTone = 'accent' | 'live' | 'attn' | 'risk' | 'muted'

export interface WidgetChartSeries {
  name: string
  values: Array<number | null>
  tone?: WidgetChartTone
}

export interface WidgetChartReferenceLine {
  value: number
  label: string
}

export interface WidgetChart {
  kind: 'chart'
  title?: string
  chart_type: WidgetChartType
  unit?: WidgetKpiUnit
  labels: string[]
  series: WidgetChartSeries[]
  reference_line?: WidgetChartReferenceLine
}

export type WidgetDiffMode = 'unified' | 'before_after'
export type WidgetDiffOp = 'add' | 'del' | 'ctx'
export type WidgetDiffLanguage = 'js' | 'python' | 'json' | 'css' | 'shell' | 'yaml' | 'sql' | 'plain'

export interface WidgetDiffLine {
  op: WidgetDiffOp
  text: string
}

export interface WidgetDiffHunk {
  header?: string
  lines: WidgetDiffLine[]
}

export interface WidgetDiffBase {
  kind: 'diff'
  title?: string
  /** File or path label shown above the diff (plain text). */
  path?: string
  /** Optional syntax hint from a closed list. */
  language?: WidgetDiffLanguage
}

export interface WidgetDiffUnified extends WidgetDiffBase {
  mode: 'unified'
  hunks: WidgetDiffHunk[]
}

export interface WidgetDiffBeforeAfter extends WidgetDiffBase {
  mode: 'before_after'
  before: string
  after: string
}

export type WidgetDiff = WidgetDiffUnified | WidgetDiffBeforeAfter

export type WidgetChecklistStatus = 'done' | 'pending' | 'blocked' | 'failed' | 'skipped'

export interface WidgetChecklistItem {
  label: string
  status: WidgetChecklistStatus
  note?: string
}

export interface WidgetChecklist {
  kind: 'checklist'
  title?: string
  items: WidgetChecklistItem[]
}

export type WidgetV1 =
  | WidgetChoices
  | WidgetCompare
  | WidgetTable
  | WidgetDiagram
  | WidgetGallery
  | WidgetKpiStrip
  | WidgetChart
  | WidgetDiff
  | WidgetChecklist
export type WidgetKind = WidgetV1['kind']

// --- Decision Artifact v1 (decision-card-layout.v1 + live refs) ---
export type DecisionCell = string | number | boolean | null

export interface DecisionArtifactBase {
  id: string
  title?: string
}

export interface DecisionTableArtifact extends DecisionArtifactBase {
  kind: 'table'
  columns: WidgetColumn[]
  rows: DecisionCell[][]
  sortable?: boolean
}

export interface DecisionCompareArtifact extends DecisionArtifactBase {
  kind: 'compare'
  columns: WidgetColumn[]
  rows: Array<
    | { label: string; left: DecisionCell; right: DecisionCell }
    | DecisionCell[]
  >
  highlight_diff?: boolean
}

export interface DecisionDiagramArtifact extends DecisionArtifactBase {
  kind: 'diagram'
  source: string
}

export interface DecisionGalleryArtifact extends DecisionArtifactBase {
  kind: 'gallery'
  items: Array<{ src: string; caption?: string; role?: 'before' | 'after' }>
  compare_slider?: boolean
}

export interface DecisionKpiStripArtifact extends DecisionArtifactBase {
  kind: 'kpi_strip'
  items: WidgetKpiItem[]
}

export interface DecisionChartArtifact extends DecisionArtifactBase {
  kind: 'chart'
  chart_type: WidgetChartType
  unit?: WidgetKpiUnit
  labels: string[]
  series: WidgetChartSeries[]
  reference_line?: WidgetChartReferenceLine
}

export interface DecisionDiffUnifiedArtifact extends DecisionArtifactBase {
  kind: 'diff'
  title?: string
  path?: string
  language?: WidgetDiffLanguage
  mode: 'unified'
  hunks: WidgetDiffHunk[]
}

export interface DecisionDiffBeforeAfterArtifact extends DecisionArtifactBase {
  kind: 'diff'
  title?: string
  path?: string
  language?: WidgetDiffLanguage
  mode: 'before_after'
  before: string
  after: string
}

export type DecisionDiffArtifact = DecisionDiffUnifiedArtifact | DecisionDiffBeforeAfterArtifact

export interface DecisionChecklistArtifact extends DecisionArtifactBase {
  kind: 'checklist'
  items: WidgetChecklistItem[]
}

export interface DecisionLivePoolArtifact extends DecisionArtifactBase {
  kind: 'live_pool'
  scope?: 'all' | 'colab' | 'local'
}

export interface DecisionLiveQuotaArtifact extends DecisionArtifactBase {
  kind: 'live_quota'
  providers?: string[]
}

export interface DecisionLiveEvalsArtifact extends DecisionArtifactBase {
  kind: 'live_evals'
  window?: '24h' | '7d'
  arms?: string[]
}

export interface DecisionLiveShippingArtifact extends DecisionArtifactBase {
  kind: 'live_shipping'
  repo?: string
}

export interface DecisionLiveBeadTreeArtifact extends DecisionArtifactBase {
  kind: 'live_bead_tree'
  root_id?: string
}

export type DecisionParamType = 'int' | 'number' | 'bool' | 'enum'
export type DecisionDerivedFormat = 'int' | 'number' | 'usd' | 'usd_per_day' | 'percent' | 'days'
export type DecisionSafeExprOp = 'add' | 'sub' | 'mul' | 'div' | 'min' | 'max' | 'round' | 'ceil' | 'floor'
export type DecisionSafeExpr =
  | number
  | { ref: string }
  | { live_ref: string }
  | { op: DecisionSafeExprOp; args: DecisionSafeExpr[] }

export interface DecisionParamSpec {
  key: string
  label: string
  type: DecisionParamType
  min?: number
  max?: number
  step?: number
  choices?: string[]
  default: number | string | boolean
  unit?: string
}

export interface DecisionDerivedSpec {
  key: string
  label: string
  format: DecisionDerivedFormat
  warn_above?: number
  warn_below?: number
  expr: DecisionSafeExpr
}

export interface DecisionParamPickerArtifact extends DecisionArtifactBase {
  kind: 'param_picker'
  title: string
  bind_options?: string[]
  params: DecisionParamSpec[]
  derived?: DecisionDerivedSpec[]
}

export interface DecisionApprovalItem {
  key: string
  label: string
  detail?: string
  default: 'approve' | 'hold'
}

export interface DecisionApprovalMatrixArtifact extends DecisionArtifactBase {
  kind: 'approval_matrix'
  title: string
  bind_options?: string[]
  items: DecisionApprovalItem[]
}

export type DecisionArtifact =
  | DecisionTableArtifact
  | DecisionCompareArtifact
  | DecisionDiagramArtifact
  | DecisionGalleryArtifact
  | DecisionKpiStripArtifact
  | DecisionChartArtifact
  | DecisionDiffArtifact
  | DecisionChecklistArtifact
  | DecisionLivePoolArtifact
  | DecisionLiveQuotaArtifact
  | DecisionLiveEvalsArtifact
  | DecisionLiveShippingArtifact
  | DecisionLiveBeadTreeArtifact
  | DecisionParamPickerArtifact
  | DecisionApprovalMatrixArtifact

export interface LiveArtifactResult {
  status: 'ok' | 'unavailable' | string
  as_of?: string
  reason?: string
  [key: string]: unknown
}

export interface DecisionView {
  layout: DecisionLayout | null
  artifacts: DecisionArtifact[]
  resolved_live: Record<string, LiveArtifactResult>
  warnings: string[]
}

export interface WidgetEntry {
  index: number
  widget: WidgetV1
}

export interface WidgetRejection {
  index: number
  reason: string
}

export interface AgyMessage {
  id: string
  role: 'user' | 'assistant' | string
  text: string
  thoughts?: string
  thinking_title?: string
  thinking_update?: string
  thinking_updates?: string[]
  tools?: AgyToolCall[]
  images?: Array<{ mimeType: string }>
  source?: string
  at?: string
  optimistic?: boolean
  carried_over_from?: string
  carried_over_turns?: number
  widgets?: WidgetEntry[]
  widget_rejections?: WidgetRejection[]
}

export interface AgyBackgroundTask {
  id: string
  title: string
  kind: string
  status: string
}

export interface AgyHeldPrompt {
  text: string
  source?: string
  held_at?: string
  images?: Array<{ mimeType: string; data: string }>
}

/** Waiting-on-background state for an agy session (see AgySessionSnapshot). */
export interface AgyWaitingStatus {
  background_pending: boolean
  background_tasks: AgyBackgroundTask[]
  background_since: string
  held_prompt: AgyHeldPrompt | null
  stalled: boolean
  active_turns: number
}

export interface AgySchedule {
  id: number
  target: string
  name: string
  prompt: string
  kind: 'cron' | 'every' | 'once' | string
  spec: string
  tz: string
  max_runs: number | null
  runs_completed: number
  expires_at: number | null
  next_run_at: number | null
  last_run_at: number | null
  last_status: string
  status: string
  created_at: number
  created_by: string
}

export interface AgySessionSnapshot {
  target_name: string
  label: string
  session_id: string
  cwd: string
  title: string
  adhoc: boolean
  state: 'idle' | 'working' | 'error' | string
  loaded: boolean
  loading?: boolean
  error?: string
  last_preview?: string
  last_turn_id?: string
  created_at?: string
  updated_at?: string
  messages: AgyMessage[]
  total_messages?: number
  window_offset?: number
  has_more?: boolean
  queue_depth?: number
  config_options: AgyConfigOption[]
  available_commands?: Array<{ name: string; description: string }>
  usage?: { used?: number; size?: number }
  carry_over?: AgyCarryoverPreview | null
  /** Turns Amaryl is currently running for this session (0 while waiting on a background task). */
  active_turns?: number
  /** agy ended its turn but a background task is still running; the session is not idle. */
  background_pending?: boolean
  background_tasks?: AgyBackgroundTask[]
  background_since?: string
  /** Prompt received while background work was pending; delivered automatically once it finishes. */
  held_prompt?: AgyHeldPrompt | null
  /** Held prompt has had no agent output for the configured stall window. */
  stalled?: boolean
  /** Normalized waiting-on-background state maintained by the stream hook. */
  waiting?: AgyWaitingStatus
  /** ACP JSON-RPC -32003 or structured provider.quota error (newer backend). */
  quota_exhausted?: boolean
}

// --- Native Zero-Iframe OpenCode V2 Pane ---

export interface OpenCodeTokens {
  used: number
  input: number
  output: number
  reasoning: number
  cache: { read: number; write: number }
  size?: number
}

export interface OpenCodeToolCall extends AgyToolCall {
  name?: string
  output?: string
  duration_ms?: number
}

export interface OpenCodeMessage {
  id: string
  role: 'user' | 'assistant' | 'system' | string
  text: string
  reasoning?: string
  thoughts?: string
  thinking_title?: string
  thinking_update?: string
  thinking_updates?: string[]
  tool_calls?: OpenCodeToolCall[]
  tools?: OpenCodeToolCall[]
  source?: string
  model?: string
  cost?: number
  tokens?: OpenCodeTokens
  created_at?: string
  at?: string
  optimistic?: boolean
  widgets?: WidgetEntry[]
  widget_rejections?: WidgetRejection[]
}

/** One row of a session's media index (OpenCode's experimental session asset index, proxied). */
export interface OpenCodeSessionAsset {
  id: string
  session_id: string
  type: 'image' | 'video' | 'audio' | 'document'
  source: 'user' | 'tool' | 'generated' | 'reply' | 'written' | string
  /** Null when the index row carries no bytes (a file a reply only named). */
  mime: string | null
  name: string
  /** The proxied blob route; null when the asset has no bytes to show. */
  url: string | null
  message_id: string | null
  created_at: string | null
  bytes: number | null
  width: number | null
  height: number | null
  duration_ms: number | null
}

/**
 * One page of the media index. `available: false` means the OpenCode server has no asset index
 * (an older build answers 404, a server with its flag off answers 503, 401 when Amaryl could not
 * authenticate): the gallery then shows its fallback instead of an error.
 */
export interface OpenCodeSessionAssetPage {
  session_id: string
  server: string
  assets: OpenCodeSessionAsset[]
  has_more: boolean
  cursor: string | null
  counts: Partial<Record<OpenCodeSessionAsset['type'], number>>
  available: boolean
  status?: number
}

export interface OpenCodePermissionRequest {
  id: string
  session_id: string
  action: string
  resources: string[]
  message: string
  command?: string
  cwd?: string
  loading?: boolean
  incomplete?: boolean
  partial?: boolean
  truncated?: boolean
  elevated?: boolean
  save?: string[]
  metadata?: Record<string, unknown>
}

export interface OpenCodeContextTurn {
  turn?: number
  tokens: number
  cache_read?: number
  cache_write?: number
}

export interface OpenCodeContextStats {
  used?: number
  size?: number
  sources?: Partial<Record<'system' | 'tools' | 'messages' | 'cache' | 'media', number>> & Record<string, number | undefined>
  compactions?: number
  turns?: OpenCodeContextTurn[]
  cache_busts?: number
  origin?: string
}

export interface OpenCodeSessionSnapshot {
  session_id: string
  server: string
  title: string
  cwd: string
  agent?: string
  state: 'idle' | 'working' | 'error' | string
  error?: string
  quota_exhausted?: boolean
  model?: string
  cost?: number
  tokens?: OpenCodeTokens
  context_stats?: OpenCodeContextStats | null
  thinking_title?: string
  thinking_update?: string
  updated_at?: string
  messages: OpenCodeMessage[]
  permissions: OpenCodePermissionRequest[]
  has_more?: boolean
  cursor?: string | null
}

export interface AgyMessagesPage {
  target_name: string
  session_id: string
  messages: AgyMessage[]
  window_offset: number
  end_offset: number
  total_messages: number
  has_more: boolean
  carry_over?: AgyCarryoverPreview | null
}

export interface AgySavedConversation {
  sessionId: string
  cwd: string
  title: string
  updatedAt: string
}

export interface AgySessionsSummary {
  available: boolean
  sessions: ReviewTarget[]
  workspaces: Array<{ cwd: string; name: string }>
}

export interface UsageWindow {
  id: string
  label: string
  left_pct: number
  used_pct: number
  resets_at?: string
  display?: string
  pace?: number | null
  amount?: number
  limit?: number
  unit?: string
  unlimited?: boolean
}

export interface UsageProvider {
  id: string
  label: string
  primary: boolean
  updated_at?: string
  plan?: string
  balance?: string
  unlimited?: boolean
  windows: UsageWindow[]
}

export interface ComputeHostMemory {
  available: boolean
  used_gb?: number
  free_gb: number
  total_gb: number
  used_pct: number
}

export interface ComputeHostCpu {
  available: boolean
  load_1m: number
  load_5m: number
  load_15m: number
  cores: number
  used_pct: number
}

export interface ComputeHostDisk {
  available: boolean
  path: string
  used_gb: number
  free_gb: number
  total_gb: number
  used_pct: number
}

export interface ComputeHostResources {
  available: boolean
  label: string
  memory: ComputeHostMemory
  cpu: ComputeHostCpu
  disk: ComputeHostDisk
  updated_at: string
}

export interface RexPairingStatus {
  available: boolean
  ready: boolean
  state: string
  warning: string
  reason?: string
  expires_at?: string
  expires_in_seconds?: number | null
  checked_at?: string
}

export interface RexPairingInfo extends RexPairingStatus {
  deep_link: string
  qr_payload: string
  qr_matrix: number[][]
  qr_error: string
}

export interface ComputeColabQuota {
  available: boolean
  configured: boolean
  reason?: string
  backend?: string
  cu_balance: number | null
  cu_floor: number | null
  burn_24h: number | null
  burn_method?: 'cu_delta' | 'active_hours' | 'none' | string
  active_hours_24h?: number
  active_vms: number
  draining_vms: number
  stopped_vms: number
  booting_vms?: number
  unreachable_vms?: number
  max_vms: number
  remote_active_workers: number
  remote_capacity: number
  draining_active_workers?: number
  draining_capacity?: number
  max_capacity: number
  updated_at?: string
  pool_samples_24h?: number
  pct_time_high_util?: number | null
  pool_saturated_24h?: number
  pool_full_24h?: number
  allocation_refused_24h?: number
}

export interface ComputeCloudflareUsage {
  available: boolean
  configured: boolean
  reason?: string
  period_start?: string
  period_end?: string
  workers_requests: number
  workers_errors: number
  workers_quota: number
  pct_used: number
  do_requests: number
  do_quota?: number
  workflows_runs: number
  workflows_quota?: number
  updated_at?: string
  cached_at?: string
  stale?: boolean
  error?: string
}

export interface ComputeSailboxUsage {
  available: boolean
  configured: boolean
  reason?: string
  active_count: number
  total_count: number
  max_sandboxes: number
  telemetry_available?: boolean
  runs_24h?: number | null
  total_runs?: number | null
  cost_usd?: number | null
  credits_left?: number | null
  updated_at?: string
  cached_at?: string
  stale?: boolean
  error?: string
}

export interface LoginStatusItem {
  id: string
  label: string
  account: string
  healthy: boolean
  status: 'healthy' | 'drift' | 'offline' | 'expired' | 'missing' | 'locked_out' | 'resting' | 'idle' | string
  detail?: string
}

export interface LoginsSummary {
  healthy_count: number
  total_count: number
  degraded: LoginStatusItem[]
  items: LoginStatusItem[]
}

/** Auth *kind* of a configured provider; never the credential itself. */
export type ProviderAuthKind = 'api_key' | 'subscription' | string

export type ProviderTrafficStatus = 'healthy' | 'locked_out' | 'resting' | 'idle' | string

/** One provider's 24h traffic and health. Providers without a quota API only exist here. */
export interface ProviderTrafficItem {
  id: string
  label: string
  preset?: string
  auth: ProviderAuthKind
  enabled: boolean
  /** Present in the provider config file; false when only seen in the usage log. */
  configured?: boolean
  status: ProviderTrafficStatus
  /** ISO-8601 end of an active lockout / rest; empty otherwise. */
  status_until?: string
  calls: number
  ok: number
  rate_limited_429: number
  errors: number
  input_tokens: number
  cache_read_tokens: number
  output_tokens: number
  /** Newest call in the window; empty when the provider was idle for 24h. */
  last_served_at: string
}

export interface ProviderTraffic {
  available: boolean
  configured: boolean
  window: string
  /** True when the bounded log tail skipped rows older than the scanned range. */
  partial?: boolean
  items: ProviderTrafficItem[]
}

export type RoutingHopStatus = 'serving' | 'skipped' | 'overflow' | string
export type RoutingHopKind = 'provider' | 'group' | string

export interface RoutingHop {
  id: string
  kind: RoutingHopKind
  label: string
  provider?: string
  model?: string
  status: RoutingHopStatus
  /** `locked_out` / `resting` / `exhausted` / `off` / `cycle` / `depth` when unavailable. */
  reason?: string
  health?: string
  /** ISO-8601 end of an active lockout / rest; empty otherwise. */
  status_until?: string
  left_pct?: number | null
  unlimited?: boolean
  calls_24h?: number
  children?: RoutingHop[]
}

export interface RoutingGroup {
  id: string
  name: string
  routing: string
  affinity?: string
  note?: string
  active_hop?: string
  hops: RoutingHop[]
}

export interface RoutingPools {
  available: boolean
  configured: boolean
  groups: RoutingGroup[]
}

export interface AgyAccountQuota {
  id: string
  label: string
  app_data_dir: string
  active: boolean
  available: boolean
  signed_in: boolean
  updated_at?: string
  stale?: boolean
  error?: string
  groups?: UsageProvider[]
  gemini_5h_pct?: number | null
  gemini_weekly_pct?: number | null
  claude_5h_pct?: number | null
  claude_weekly_pct?: number | null
}

export interface AgyAccountsResponse {
  ok: boolean
  active_account: string
  accounts: AgyAccountQuota[]
  switched?: boolean
  carry_over?: boolean
  carried_over_targets?: string[]
}

export interface UsageResponse {
  as_of: string
  unit: 'left' | string
  gateway: {
    available: boolean
    label?: string
    gateway_alive: boolean
    version: string
    providers: UsageProvider[]
    limit_notices?: UsageLimitNotice[]
    burn_pace?: number | null
  }
  agy: {
    available: boolean
    updated_at: string
    stale: boolean
    error: string
    groups: UsageProvider[]
    active_account?: string
    accounts?: AgyAccountQuota[]
  }
  compute?: {
    host: ComputeHostResources
    colab: ComputeColabQuota
    cloudflare: ComputeCloudflareUsage
    sailbox: ComputeSailboxUsage
    rex_pairing?: RexPairingStatus
  }
  logins?: LoginsSummary
  capacity?: CapacitySummary
  /** Pay-as-you-go & overflow providers with 24h traffic; absent on older backends. */
  provider_traffic?: ProviderTraffic
  /** Routing groups & ordered overflow chains from Magpie's providers.json; absent on older backends. */
  routing_pools?: RoutingPools
}

export interface UsageLimitNotice {
  provider: string
  model: string
  why: string
  status: string
  until: string
}

export interface CapacityProviderRow {
  provider: string
  peak_inflight: number
  rate_limit_429_count: number
  upstream_error_count: number
  pace: number | null
}

export interface CapacitySummary {
  window: string
  available: boolean
  configured: boolean
  files_scanned: number
  providers: CapacityProviderRow[]
  lockouts: UsageLimitNotice[]
  burn_pace: number | null
}

export interface HostStatusResponse {
  as_of: string
  hostname: string
  memory: {
    available: boolean
    free_gb: number
    total_gb: number
    used_pct: number
  }
  agy: {
    account: string
    accounts: string[]
    drift: boolean
  }
  opencode: {
    reachable: boolean
    version: string
    accounts: { provider: string; account: string }[]
  }
}

export interface WorkerPoolHost {
  name: string
  backend: string
  state: string
  /** False when the configured pool host did not answer the inventory probe. */
  reachable?: boolean
}

export interface ReviewTargetsResponse {
  available: boolean
  session: string
  /** 'down' when the loopback OpenCode server stopped answering; '' when not probed. */
  opencode?: '' | 'ok' | 'down'
  opencode_restart?: boolean
  default_lead?: string
  pin_command?: string
  sidebar?: SidebarConfig
  targets: ReviewTarget[]
  worker_pool?: WorkerPoolHost[]
  error?: string
}

// --- Cloudflare Native read-only harness (cf-harness://) ---

export interface CfHarnessTargetSummary {
  target_name: string
  label: string
  session_id: string
  read_only: boolean
  runtime: string
  delivery_mode: 'cf-harness' | string
  app: 'cf-harness' | string
  state: 'idle' | 'working' | string
  auth_configured: boolean
}

export interface CfHarnessTargetsResponse {
  enabled: boolean
  targets: CfHarnessTargetSummary[]
}

export interface CfHarnessMetrics {
  turns: number
  tool_calls: number
  prompt_tokens?: number
  completion_tokens?: number
  tokens: number
  wall_ms: number
  host_ram_delta: number
  mode: 'llm-codemode' | 'snippet-zero-token' | 'direct-codemode' | string
  isolate_sha256?: string
  isolate_id?: string
  cache_key_kind?: string
}

export type CfHarnessEventType =
  | 'run_start'
  | 'turn_start'
  | 'tool_call'
  | 'tool_result'
  | 'assistant_message'
  | 'snippet_saved'
  | 'snippet_run'
  | 'metrics'
  | 'run_end'
  | 'error'

export interface CfHarnessEvent {
  seq: number
  run_id: string | null
  type: CfHarnessEventType | string
  payload: Record<string, unknown>
  created_at: string
}

export interface CfHarnessSnippet {
  name: string
  description: string
  code: string
  code_sha256: string
  created_at: string
  updated_at: string
  run_count: number
  last_run_at: string | null
}

export interface CfHarnessRunRecord {
  run_id: string
  prompt: string
  mode: string
  status: 'running' | 'completed' | 'failed' | string
  turns: number
  tool_calls: number
  prompt_tokens: number
  completion_tokens: number
  total_tokens: number
  wall_ms: number
  host_ram_delta: number
  final_answer: string | null
  error: string | null
  created_at: string
  finished_at: string | null
}

export interface CfHarnessSnapshot {
  target_name?: string
  label?: string
  session_id: string
  read_only: boolean
  runtime: string
  storage_class: string
  latest_seq: number
  events: CfHarnessEvent[]
  snippets: CfHarnessSnippet[]
  recent_runs: CfHarnessRunRecord[]
  active_streams: number
}

export interface CfHarnessPromptResponse {
  run_id: string
  status: 'completed' | 'failed' | string
  answer: string | null
  result?: unknown
  error?: string
  metrics: CfHarnessMetrics
}

export interface CfHarnessSnippetRunResponse {
  run_id: string
  snippet: CfHarnessSnippet
  execution: {
    ok: boolean
    result?: unknown
    logs?: string[]
    error?: string
    isolateId?: string
    sha256?: string
    wallMs?: number
  }
  metrics: CfHarnessMetrics
}

// --- Unified Fleet Activity & Automations (/api/fleet-activity) ---

export interface FleetPoolHost {
  name: string
  slot: number
  backend: string
  state: 'ACTIVE' | 'DRAINING' | 'STOPPED' | string
  healthy: boolean
  active_workers: number
  max_workers: number
  born_at: string
  drain_at: string
  stopped_at: string
  idle_since: string
  last_checked_at: string
  stop_reason: string
  last_error: string
}

export interface FleetPoolEvent {
  id: string
  kind: string
  host: string
  backend: string
  slot: number | null
  reason: string
  note: string
  bead_id: string
  worker_id: string
  cu_balance: number | null
  idle_min: number | null
  uptime_min: number | null
  summary: string
  at: string
}

export interface FleetAcpTarget {
  target_name: string
  label: string
  state: string
  model: string
  updated_at: string
  queue_depth: number
  last_preview: string
}

export interface FleetQueuedNudge {
  id: number
  target: string
  source: string
  bead_id: string
  kind: string
  status: string
  enqueued_at: string
  expires_at: string
  preview: string
}

export interface FleetAcpDispatch {
  id: string
  target: string
  source: string
  bead_id: string
  kind: string
  status: string
  at: string
}

export interface FleetAcpCooldown {
  target: string
  bead_id: string
  kind: string
  last_at: string
  retry_after: number
}

export interface FleetAutomationJob {
  id: string
  name: string
  schedule: string
  state: string
  last_run_at: string
  next_run_at: string
  last_status: string
  tokens_used: number
  summary: string
}

export interface FleetAutomationRun {
  id: string
  job: string
  status: string
  at: string
  duration_ms: number
  tokens: number
  zero_token: boolean
  triggered_prompt: boolean
  summary: string
}

export type FleetTimelineCategory = 'worker_pool' | 'acp' | 'delivery' | 'automation'

export interface FleetTimelineItem {
  id: string
  category: FleetTimelineCategory | string
  kind: string
  title: string
  detail: string
  actor: string
  target: string
  bead_id: string
  tone: 'live' | 'warn' | 'risk' | 'accent' | 'muted' | string
  at: string
}

export interface FleetActivityResponse {
  as_of: string
  demo: boolean
  worker_pool: {
    configured: boolean
    available: boolean
    backend: string
    auto_boot: boolean
    cu_balance: number | null
    cu_floor: number | null
    max_vms: number
    max_workers_per_host: number
    failover_order: string[]
    updated_at: string
    active_count: number
    draining_count: number
    stopped_count: number
    total_active_workers: number
    hosts: FleetPoolHost[]
    events: FleetPoolEvent[]
  }
  acp: {
    mode: string
    available: boolean
    targets: FleetAcpTarget[]
    queue: {
      pending: FleetQueuedNudge[]
      recent_dispatches: FleetAcpDispatch[]
      active_cooldowns: FleetAcpCooldown[]
    }
    session_events: SessionEventPayload[]
  }
  deliveries: DeliveryState[]
  automations: {
    configured: boolean
    jobs: FleetAutomationJob[]
    runs: FleetAutomationRun[]
  }
  timeline: FleetTimelineItem[]
}

// --- Model Evals (/api/evals) ---

export type EvalsWindow = '24h' | '7d' | '14d' | '30d'
export type EvalsRoleFilter = 'all' | 'worker' | 'lead'
export type CanaryVerdict = 'PASS' | 'WARN' | 'FAIL' | 'NONE' | string

export interface EvalsSeriesPoint {
  bucket: string
  calls: number
  ttft_p50_ms: number | null
  decode_tps_p50: number | null
  error_rate: number
}

export interface EvalsTelemetryRow {
  provider: string
  model: string
  role: 'all' | 'worker' | 'lead' | 'other' | string
  roles?: string[]
  calls: number
  errors: number
  error_rate: number
  sessions: number
  ttft_p50_ms: number | null
  ttft_p90_ms: number | null
  decode_tps_p50: number | null
  decode_tps_mean: number | null
  cache_hit_pct: number | null
  input_tokens: number
  output_tokens: number
  cached_tokens: number
  cost_usd: number
  avg_tokens_per_turn?: number
  series: EvalsSeriesPoint[]
}

export interface EvalsWorkerRepoRow {
  repo: string
  model: string
  beads: number
  clean_100_beads: number
  dominant_85_beads: number
  merged: number
  merge_rate: number
  first_pass_pct: number | null
  substantial_beads: number
  substantial_merged?: number
  substantial_first_pass_pct: number | null
  rework_tax_avg: number | null
  first_pass_pending?: number | null
  ci_fail_rate: number | null
  ci_red_runs_total?: number | null
  ci_pending?: number | null
  regressions_7d: number | null
  regressions_pending?: number | null
  med_merge_s: number | null
  ttft_p50_ms: number | null
  decode_tps: number | null
  cache_hit_pct: number | null
  premature_stop_pct: number | null
  canary_verdict: CanaryVerdict
  graduation_ready: boolean
  churn_3d_pct?: number | null
  churn_3d_fix_pct?: number | null
  churn_7d_pct?: number | null
  churn_7d_fix_pct?: number | null
  churn_3d_finalized_rows?: number | null
  churn_7d_finalized_rows?: number | null
  lead_defect_escape_rate?: number | null
  ic_drift_call_ratio?: number | null
  founder_steering_per_10_beads?: number | null
  lead_hold_catches_total?: number | null
  companion_hold_catches_total?: number | null
  post_merge_escape_unknown?: boolean | null
}

export interface EvalsWorkerScorecard extends Omit<EvalsWorkerRepoRow, 'repo'> {
  by_repo?: EvalsWorkerRepoRow[]
}

export interface EvalsLeadScorecard extends EvalsTelemetryRow {
  overseen_beads?: number
  overseen_merged?: number
  overseen_first_pass_pct?: number | null
  overseen_rework_tax_avg?: number | null
  churn_7d_pct?: number | null
  churn_7d_fix_pct?: number | null
  churn_7d_finalized_rows?: number | null
  total_lead_calls?: number | null
  lead_defect_escape_rate?: number | null
  ic_drift_call_ratio?: number | null
  founder_steering_per_10_beads?: number | null
  lead_hold_catches_total?: number | null
  companion_hold_catches_total?: number | null
  lead_review_verdicts_total?: number | null
  companion_review_verdicts_total?: number | null
  lead_hold_rate?: number | null
  companion_hold_rate?: number | null
  escaped_beads?: number | null
  total_defect_beads?: number | null
  merged_beads?: number | null
  steered_beads?: number | null
  founder_steering_count?: number | null
  founder_kickoff_count?: number | null
  founder_steering_unknown_merged?: boolean | null
  post_merge_escape_unknown?: boolean | null
}

export interface EvalsSummary {
  active_models: number
  worker_models: number
  lead_models: number
  total_calls: number
  total_errors: number
  error_rate: number
  total_beads: number
  merged_beads: number
  worker_first_pass_pct: number | null
  substantial_first_pass_pct: number | null
  median_ttft_ms: number | null
  median_decode_tps: number | null
  canary_status: CanaryVerdict
  total_cost_usd: number
  first_pass_pending?: number | null
}

export interface EvalsCoverageBanner {
  source: string
  reason: string
  detail: string
}

export interface EvalsWeeklyQuestion {
  number: number
  evidence_metric_ids: string[]
  answer_ref: string | null
  answer: string | null
  status: 'answered' | 'unanswered' | string
}

export interface EvalsWeeklyMetricRow {
  metric_id: string
  product: string
  kind: 'rate' | 'event' | string
  n: number | null
  numerator: number | null
  denominator: number | null
  rate: number | null
  verdict: string
  population?: string | null
  comparison_mode?: string | null
  missing_cohort?: string | null
  missing_count?: number | null
}

export interface EvalsFounderQuestion {
  question_id: string
  raised_by_metric: string | null
  question_ref: string | null
  options_ref: string | null
  recommendation_ref: string | null
  consequential: boolean
  status: string
}

export interface EvalsWeeklyReport {
  schema_version: string
  report_id: string | null
  window_start: string | null
  window_end: string | null
  generated_at?: string | null
  products: string[]
  questions: EvalsWeeklyQuestion[]
  metric_rows: EvalsWeeklyMetricRow[]
  founder_questions: EvalsFounderQuestion[]
  founder_questions_cap: number
  founder_questions_deferred_count: number
  warnings?: string[]
}

export interface EvalsBehavioralScannerCount {
  scanner: string
  polarity: string
  flagged: number
  scanned: number
}

export interface EvalsBehavioralFindings {
  schema: string
  engine?: string
  scan_id?: string | null
  complete: boolean
  transcripts: number
  findings_total: number
  findings_flagged: number
  by_scanner: EvalsBehavioralScannerCount[]
  sources: Array<{ kind: string; available: number | null; scanned: number }>
  warnings: string[]
  validation?: { ok: boolean | null; cases: number | null; mismatch_count: number | null }
}

export interface EvalsPairingRole {
  role: string
  sessions: number | null
  turns_total: number | null
  turns_avg?: number | null
  duration_s_total: number | null
  duration_s_avg?: number | null
  tool_calls_total?: number | null
  unknown_event_count?: number | null
}

export interface EvalsPairing {
  available: boolean
  window?: string | null
  roles: EvalsPairingRole[]
  turns_total: number | null
  duration_s_total: number | null
  unknown_event_count_sessions?: number | null
  note?: string | null
}

export interface EvalsRepoCoverage {
  repo: string
  prs: number | null
  covered: boolean
  pending_unknown: number | null
  reason: string | null
}

export interface EvalsCoverage {
  repos_declared: number
  repos_covered: number
  complete: boolean
  pending_unknown?: number | null
  repos: EvalsRepoCoverage[]
}

export interface EvalsPolicyEconomicsInputs {
  accepted_outcomes: number | null
  total_cost_usd: number | null
  worker_cost_usd: number | null
  total_requests: number | null
  worker_hours: number | null
  unfinalized: boolean
  lead_attribution_ambiguous: boolean
}

export interface EvalsPolicyEconomics {
  cost_per_accepted_outcome: number | null
  accepted_outcomes_per_worker_hour: number | null
  total_requests_per_outcome: number | null
  inputs: EvalsPolicyEconomicsInputs
  blocked_reason: string | null
}

export interface EvalsPolicyMetadata {
  source_revision: string | null
  experimental_arm: string | null
  source: string
  available: boolean
}

export interface EvalsResponse {
  window: EvalsWindow | string
  generated_at: string
  cached: boolean
  demo?: boolean
  policy?: EvalsPolicyMetadata | null
  policy_economics?: EvalsPolicyEconomics | null
  sources: {
    ledger: {
      configured: boolean
      path: string
      row_count: number
      total_rows?: number
    }
    summary?: {
      configured: boolean
      used: boolean
      path: string
      schema_version?: number | string | null
      generated_at?: string | null
      fallback_reason?: string | null
    }
    routing: {
      configured: boolean
      path: string
      files_scanned: number
    }
  }
  summary: EvalsSummary
  workers: EvalsWorkerScorecard[]
  workers_by_repo?: EvalsWorkerRepoRow[]
  leads: EvalsLeadScorecard[]
  telemetry: {
    overall: EvalsTelemetryRow[]
    by_role: EvalsTelemetryRow[]
  }
  coverage_banners?: EvalsCoverageBanner[]
  weekly_report?: EvalsWeeklyReport | null
  founder_questions?: EvalsFounderQuestion[]
  founder_questions_cap?: number
  founder_questions_deferred_count?: number
  behavioral_findings?: EvalsBehavioralFindings | null
  pairing?: EvalsPairing | null
  coverage?: EvalsCoverage | null
  projection_warnings?: string[]
}

// --- Live Product Scopes (/api/scopes) ---

export type ScopeTrackStatus =
  | 'blocked'
  | 'needs_decision'
  | 'active'
  | 'waiting'
  | 'verifying_dev'
  | 'shipped'
  | 'queued'

export interface ScopeWorker {
  session_id: string
  bead: string
  title: string
  active: boolean
  remote: boolean
  worker_host?: string
  worker_backend?: string
  session_url?: string
  updated_at?: string
  repo?: string
  parent_target?: string
  track_id?: string
  track_name?: string
  assignee?: string
}

export interface ScopePr {
  number?: number | null
  title: string
  url?: string
  state: 'open' | 'merged' | 'closed' | string
  merged_at?: string
  repo?: string
}

export interface ScopeChildIssue {
  id: string
  title: string
  status: string
  blocker_tier?: 'red' | 'muted' | null
  priority?: number | null
  issue_type?: string
  assignee?: string
  updated_at?: string
  closed_at?: string
  pr_number?: number | null
  pr_url?: string
  workers?: ScopeWorker[]
}

export interface ScopeEpicRef {
  id: string
  title: string
  status: string
  priority?: number | null
}

export interface ScopeTrackNeedRef {
  id: string
  title: string
  rec?: string
  red_zone?: boolean
}

export interface ScopeTrackAlertRef {
  key: string
  bead: string
  severity: string
  summary: string
  action?: string
}

export interface ScopeTrack {
  id: string
  name: string
  repo: string
  summary: string
  epic_ids: string[]
  epics: ScopeEpicRef[]
  children: ScopeChildIssue[]
  done: number
  total: number
  in_progress: number
  blocked: number
  red_blocked_count?: number
  muted_blocked_count?: number
  stale_blocked_hidden_count?: number
  waiting?: number
  waiting_reason?: string
  open: number
  closed_24h: number
  verifying_dev: boolean
  status: ScopeTrackStatus
  shipped_at: string
  latest_proof: string
  next_milestone: string
  active_workers: ScopeWorker[]
  recent_prs: ScopePr[]
  needs?: ScopeTrackNeedRef[]
  alerts?: ScopeTrackAlertRef[]
}

export interface ScopeShipped24hItem {
  id: string
  title: string
  closed_at: string
  track_id?: string
  pr_number?: number | null
}

export interface ProductScope {
  repo: string
  product_name: string
  is_platform: boolean
  home_rank?: number | null
  headline: string
  updated_at: string
  updated_by: string
  summary_age_seconds: number | null
  summary_stale: boolean
  deltas_since_summary: number
  dev_sha: string
  lead_target: string
  agy_target: string
  active_workers_count: number
  live_worker_count?: number
  active_workers: ScopeWorker[]
  needs_you_count?: number
  red_blocked_count?: number
  muted_blocked_count?: number
  stale_blocked_hidden_count?: number
  merged_24h: number
  closed_24h: number
  shipped_24h_items: ScopeShipped24hItem[]
  last_ship_at: string
  quiet_hours: number | null
  is_quiet: boolean
  unmapped_active: ScopeChildIssue[]
  tracks: ScopeTrack[]
  recently_completed_tracks: ScopeTrack[]
  source?: string
}

export interface ScopesPulse {
  active_workers: number
  local_workers: number
  remote_workers: number
  stale_workers: number
  workers: ScopeWorker[]
  merged_24h: number
  closed_24h: number
  last_ship_at: string
  last_ship_seconds: number | null
  is_quiet: boolean
  needs_count: number
  alerts_count: number
  blocked_tracks_count: number
  red_blocked_count?: number
  muted_blocked_count?: number
  stale_blocked_hidden_count?: number
  blockers_count: number
}

export interface ScopesResponse {
  as_of: string
  source_state: string
  scopes_dir: string
  pulse: ScopesPulse
  products: ProductScope[]
}

export type ComposerContextKind = 'track' | 'epic' | 'decision' | 'blocker'

export interface ComposerContextItem {
  key: string
  kind: ComposerContextKind
  repo: string
  title: string
  subtitle?: string
  status?: string
  beadIds?: string[]
  latestProof?: string
  nextMilestone?: string
  recommendation?: string
  severity?: string
  source?: string
}

// --- Fleet -> Shipping Speed (/api/shipping-speed), snapshot schema_version: 1 -------------
// Snake_case keys are the collector contract's own; missing numbers are `null` (never a zero).

export type ShippingSpeedStatus = 'ok' | 'warn' | 'red' | 'unknown'

export interface ShippingSpeedReason {
  rule: string
  /** Usually numeric, but the live collector emits strings like `"2/3"` for coverage rules. */
  observed: number | string | null
  threshold: number | null
  /** Unit of the metric (e.g. `seconds`, `count`); added by the server when known. */
  unit?: string | null
}

export interface ShippingSpeedStage {
  p50_s: number | null
  p90_s: number | null
  n: number | null
  status: ShippingSpeedStatus | null
  reason: string | null
}

export interface ShippingSpeedPrimitive {
  status: ShippingSpeedStatus
  /** Explains every non-ok status; empty for ok. */
  status_reasons: ShippingSpeedReason[]
  metrics: Record<string, number | null>
  // Top-N detail lists; only the ones this primitive carries are non-empty.
  stages?: Record<string, ShippingSpeedStage>
  repos?: Array<{
    repo: string
    merged_count?: number | null
    ttm_p50_s?: number | null
    ttm_p90_s?: number | null
    first_pass_clean_pct?: number | null
    clean_dirty_penalty_s?: number | null
    stages?: Record<string, ShippingSpeedStage>
  }>
  top_workflows?: Array<{ workflow: string; trigger: string; runs: number; minutes: number; usd_per_day: number; p90_duration_s: number }>
  slowest_steps?: Array<{ repo: string; steps: Array<{ step: string; avg_s: number; samples: number }> }>
  top_blocking_shells?: Array<{ pattern: string; total_ms: number; count: number }>
  top_worker_tool_errors?: Array<{ tool: string; count: number }>
  top_anomalies?: Array<{ kind: string; count: number }>
  /**
   * Live dx-shipping-speed shape is `{ count, top_sessions: [{ session, count }] }`;
   * the legacy synthetic shape was an array of `{ total, sessions: [{ ref, count }] }`.
   * Both are accepted and normalized in `fleetSpeedModel.ts`.
   */
  top_synthetic_wakes?: ShippingSpeedTopSyntheticWakes
  /** Live rows carry `bead_id` (plus repo/ci_red_runs/resumes/max_turns/score); legacy rows used `bead`. */
  top_thrashing_beads?: Array<{
    bead_id?: string
    bead?: string
    repo?: string | null
    ci_red_runs?: number | null
    resumes?: number | null
    max_turns?: number | null
    score?: number | null
  }>
  units?: Array<{ unit: string; active_state: string; failed: boolean; operator_stopped: boolean; fail_pct: number | null; duration_p90_s: number | null; last_run_age_s: number | null }>
  daemons?: Array<{ name: string; active: boolean | 'not_managed'; threads: number | null; rss_mb: number | null; restarts_24h: number | null }>
  amaryl_api_p95?: Array<{ endpoint: string; p95_ms: number | null }>
  /**
   * Live producer emits a `dict[str, str]` of source name → reason (e.g. `{"worker_db": "missing"}`);
   * legacy fixtures emitted a `string[]` of source names. Both are accepted and normalized.
   */
  source_errors?: ShippingSpeedSourceErrors
}

export interface ShippingSpeedWakeSession {
  session?: string
  ref?: string
  count: number
}

export interface ShippingSpeedSyntheticWakesObject {
  count?: number | null
  total?: number | null
  top_sessions?: ShippingSpeedWakeSession[]
  sessions?: ShippingSpeedWakeSession[]
}

export type ShippingSpeedTopSyntheticWakes =
  | ShippingSpeedSyntheticWakesObject
  | Array<{ total: number; sessions?: ShippingSpeedWakeSession[] }>

export type ShippingSpeedSourceErrors = string[] | Record<string, string | null> | null

export interface ShippingSpeedWindowRollup {
  samples: number
  from?: string
  to?: string
  status_counts?: Record<string, Record<string, number>>
  metrics?: Record<string, number | null>
  prior?: { samples?: number; metrics?: Record<string, number | null> } | null
  delta?: Record<string, number | null>
  source?: string
}

export interface ShippingSpeedSnapshot {
  schema_version: number
  generated_at: string
  status: ShippingSpeedStatus
  elapsed_ms: number | null
  primitives: Record<'waterfall' | 'ci_burn' | 'queue_capacity' | 'friction' | 'control_plane', ShippingSpeedPrimitive>
  windows?: Record<string, ShippingSpeedWindowRollup>
  alerts?: { raised?: string[]; resolved?: string[]; suppressed?: string[] }
}

export interface ShippingSpeedResponse {
  available: boolean
  /** Why not: `missing` | `corrupt` | `unsupported_schema`. */
  reason: string | null
  window: string
  snapshot: ShippingSpeedSnapshot | null
  window_rollup: ShippingSpeedWindowRollup | null
}

// --- Read-only Strategy destination (GET /api/strategy/*) ---

export type StrategyPreferenceStatus = 'recorded' | 'unknown' | 'not_recorded' | 'unavailable'

export interface StrategyPreference {
  status: StrategyPreferenceStatus
  state?: string | null
  summary?: string | null
  updated_at?: string | null
}

export interface StrategyBinding {
  slot?: string
  revision?: number | null
  state?: string | null
  alias?: string | null
  role?: string | null
  agent?: string | null
  harness?: string | null
  host?: string | null
  app?: string | null
  profile?: string | null
  scope?: string | null
  is_fork?: boolean | null
  at?: string | null
  stale?: boolean | null
}

export type StrategyTextItem =
  | string
  | { summary?: string; text?: string; title?: string; href?: string; [key: string]: unknown }

export interface StrategyCapture {
  capture_key?: string
  role?: string
  actor?: string
  model?: string
  round_key?: string
  take?: string
  provenance?: string
  relayed_from?: string | null
  position?: string
  summary?: string
  created_at?: string | null
  comment_revision?: number | null
  binding_revision?: number | null
  attribution_missing?: boolean
  attributed?: boolean
  legacy?: boolean
  malformed?: boolean
  evidence?: StrategyTextItem[]
}

export interface StrategyViewpoint {
  summary?: string
  text?: string
  statement?: string
  position?: string
  source?: string
  updated_at?: string
  at?: string
  role?: string
  model?: string
  evidence?: StrategyTextItem[]
  open_question?: StrategyTextItem | StrategyTextItem[]
  uncertainty?: StrategyTextItem | StrategyTextItem[]
  [key: string]: unknown
}

export interface StrategyContribution {
  summary?: string
  text?: string
  at?: string
  created_at?: string
  role?: string
  actor?: string
  model?: string
  round_key?: string
  capture_key?: string
  position?: string
  relayed_from?: string
  take?: string
  provenance?: string
  [key: string]: unknown
}

export interface StrategyOpenRequest {
  rounds?: Array<Record<string, unknown> | string>
  invitations?: Array<Record<string, unknown> | string>
  pending?: string[] | boolean | number
  missing_first_takes?: string[]
  summary?: string
}

export interface StrategyParticipant {
  role?: string
  display?: string
  agent?: string
  slot?: string
  harness?: string
  host?: string
  apps?: string[]
  counterpart_role?: string | null
  eligible?: boolean | null
  bound?: boolean
  ambiguous?: boolean
  binding?: StrategyBinding | null
  bindings?: StrategyBinding[]
  membership?: string
  state?: string
  stale?: boolean
  latest_capture?: StrategyCapture | null
  retained_viewpoint?: StrategyViewpoint | string | null
  last_contribution?: StrategyContribution | string | null
  open_request?: StrategyOpenRequest | null
  preference?: StrategyPreference | string | null
  [key: string]: unknown
}

export interface StrategyHomeRef {
  id?: string
  title?: string
  alias?: string
  status?: string
  href?: string
  [key: string]: unknown
}

export interface StrategyHome {
  id?: string
  slot?: string
  title?: string
  status?: string
  updated_at?: string | null
  description?: string
  current_focus?: string
  direction?: string
  evidence_backed_direction?: string
  founder_directions?: StrategyTextItem[]
  open_questions?: StrategyTextItem[]
  evidence?: StrategyTextItem[]
  linked_topics?: Array<StrategyHomeRef | string>
  related_decisions?: Array<StrategyHomeRef | string>
  available?: boolean
  reason?: string | null
  stale?: boolean
  state?: string
  [key: string]: unknown
}

export type StrategyCapability = 'board-only' | 'open original' | 'attach existing' | 'continue in Amaryl' | 'unavailable'

export interface StrategyHandoff {
  label?: string
  instructions?: string
  [key: string]: unknown
}

export interface StrategyConversationSummary {
  conversation_key?: string
  app?: string
  profile?: string
  alias?: string
  status?: string
  state?: string
  binding_revision?: number | null
  comment_revision?: number | null
  revision?: number | null
  is_current?: boolean
  [key: string]: unknown
}

export interface StrategyConversation {
  conversation_key?: string
  role?: string
  home?: string
  app?: string
  profile?: string
  alias?: string
  state?: string
  status?: string
  actor?: string
  created_at?: string
  at?: string
  binding_revision?: number | null
  comment_revision?: number | null
  revision?: number | null
  is_current?: boolean
  is_fork?: boolean
  successor?: StrategyConversationSummary | null
  replaced_by?: StrategyConversationSummary | null
  closed_by_left?: StrategyConversationSummary | null
  [key: string]: unknown
}

export interface StrategyObligation {
  role?: string
  participant?: string
  slot?: string
  agent?: string
  topic?: string
  topic_alias?: string
  source?: string
  kind?: string
  state?: string
  status?: string
  summary?: string
  question?: string
  mode?: string
  exposure?: string
  from?: string
  deadline?: string
  round_key?: string
  round?: string
  response_status?: string
  revision?: number | null
  binding_revision?: number | null
  comment_revision?: number | null
  outstanding?: boolean
  missing?: boolean
  satisfied?: boolean
  relayed?: boolean
  absent?: boolean
  declined?: boolean
  partial?: boolean
  answered?: boolean
  cancelled?: boolean
  expired?: boolean
  late?: boolean
  guest?: boolean
  evidence?: StrategyTextItem[]
  late_response?: Record<string, unknown> | null
  [key: string]: unknown
}

export interface StrategyCollaboratorPosition {
  target?: string
  target_kind?: string
  target_alias?: string
  target_title?: string
  role?: string
  summary?: string
  open_question?: string
  call_for_evidence?: string
  uncertainty?: string
  founder_direction?: string
  round_key?: string
  created_at?: string
  position?: string
  take?: string
  provenance?: string
  relayed_from?: string | null
  revision?: number | null
  comment_revision?: number | null
  evidence?: StrategyTextItem[]
  authority_references?: StrategyTextItem[]
  [key: string]: unknown
}

export interface StrategyCollaborator {
  role?: string
  display?: string
  slot?: string
  agent?: string
  harness?: string
  available?: boolean
  reason?: string | null
  bound?: boolean | null
  ambiguous?: boolean | null
  state?: string
  capability?: string
  capability_label?: string
  capability_reason?: string | null
  live_chat_enabled?: boolean
  handoff?: StrategyHandoff | null
  current_conversation?: StrategyConversation | null
  conversation_history?: StrategyConversation[]
  replaced_conversations?: StrategyConversation[]
  positions?: StrategyCollaboratorPosition[]
  evidence?: StrategyTextItem[]
  open_obligations?: StrategyObligation[]
  open_questions?: StrategyTextItem[]
  history_count?: number | null
  replaced_count?: number | null
  [key: string]: unknown
}

export interface StrategyForumOutcome {
  id?: string
  title?: string
  status?: string
  outcome?: string
  category?: string
  issue_type?: string
  updated_at?: string
  state?: string
  labels?: string[]
  relation_types?: string[]
  missing?: boolean
  href?: string
  reference?: string
  [key: string]: unknown
}

export interface StrategyForum {
  available: boolean
  reason?: string | null
  observed_at?: string | null
  schema?: string
  checkpoint?: number | null
  explicit_checkpoint?: number | null
  review_checkpoint?: number | null
  original_question?: string
  current_synthesis?: Record<string, unknown> | string | null
  synthesis?: Record<string, unknown> | string | null
  through_revision?: number | null
  revisions_since_checkpoint?: Array<Record<string, unknown> | string>
  captures_since_checkpoint?: StrategyCapture[]
  syntheses_since_checkpoint?: Array<Record<string, unknown> | string>
  dissent?: Array<Record<string, unknown> | string>
  disagreements?: Array<Record<string, unknown> | string>
  calls_for_evidence?: StrategyTextItem[]
  obligations?: StrategyObligation[]
  unanswered_obligations?: StrategyObligation[]
  outstanding_obligations?: StrategyObligation[]
  role_obligations?: StrategyObligation[]
  unanswered_role_obligations?: StrategyObligation[]
  missing_roles?: string[]
  missing_slots?: string[]
  role_states?: Array<Record<string, unknown>>
  authoritative_decisions?: Array<Record<string, unknown> | string>
  decision_references?: Array<Record<string, unknown> | string>
  authority_references?: Array<Record<string, unknown> | string>
  linked_outcomes?: Array<StrategyForumOutcome | string>
  implementation_outcomes?: Array<StrategyForumOutcome | string>
  experiment_outcomes?: Array<StrategyForumOutcome | string>
  post_synthesis_changes?: boolean | Record<string, unknown>
  late_corrections?: Array<Record<string, unknown> | string>
  cursor_status?: string
  cursor?: Record<string, unknown> | string | null
  state_hash?: string
  flags?: Record<string, unknown> | null
  state?: Record<string, unknown> | null
  source?: Record<string, unknown> | null
  personal_unread?: number | Record<string, unknown> | null
  wake_delivery?: Record<string, unknown> | null
  read_only?: boolean
  non_dispatching?: boolean
  zero_inference?: boolean
  [key: string]: unknown
}

export interface StrategyOverviewResponse {
  available: boolean
  reason?: string | null
  observed_at?: string | null
  homes?: StrategyHome[]
  participants?: StrategyParticipant[]
  collaborators?: StrategyCollaborator[]
  accepted_outcomes?: AcceptedOutcomeRow[]
  [key: string]: unknown
}

export interface StrategyTopicResponse {
  available: boolean
  reason?: string | null
  observed_at?: string | null
  issue_id?: string
  title?: string
  alias?: string
  domain?: string
  status?: string
  dispatch?: boolean | null
  revision?: number | null
  since_revision?: number | null
  forum?: StrategyForum
  [key: string]: unknown
}

export interface StrategyIndexDomain {
  domain?: string
  disposition?: string
  pinned_evidence?: string
  owner?: string
  owner_reference?: string
  smallest_independent_test?: string
}

export interface StrategyIndexEntry {
  id?: string
  anchor?: string
  title?: string
  status?: string
  source?: string | { label?: string; href?: string; version?: string; reference?: string }
  source_label?: string
  source_href?: string
  source_version?: string
  source_reference?: string
  what_it_decides?: string
  what_it_proposes?: string
  evidence?: string | string[]
  unknowns?: string | string[]
  status_change_rule?: string
  reference_bead?: string | null
  domains?: StrategyIndexDomain[]
  [key: string]: unknown
}

export interface StrategyIndexResponse {
  available: boolean
  reason?: string | null
  observed_at?: string | null
  entries?: StrategyIndexEntry[]
  warnings?: string[]
  [key: string]: unknown
}

export interface WorkspacePanelConfigDto {
  id: string
  kind: string
  title: string
  target: string
  group: string
  order: number
}

export interface WorkspaceConfigDto {
  id: string
  title: string
  kind: string
  shortcut: string
  order: number
  groups: string[]
  panels: WorkspacePanelConfigDto[]
}

export interface WorkspaceGroupDto {
  id: string
  title: string
  order: number
  panels: string[]
}

export interface WorkspaceParticipantDto {
  id: string
  kind: string
  display: string
  role: string
  lead: string
  target: string
  workspace: string
  aliases: string[]
}

export interface WorkspaceConfigErrorDto {
  code?: string
  message?: string
  path?: string
}

export interface WorkspaceConfigPlaceholderDto {
  id?: string
  kind?: string
  title?: string
  message?: string
  path?: string
  action?: string
}

export interface WorkspaceSnapshotResponse {
  ok: boolean
  source?: string
  revision: string
  observed_at?: string
  config_path?: string
  reload_target_seconds?: number
  stale?: boolean
  errors?: WorkspaceConfigErrorDto[]
  placeholders?: WorkspaceConfigPlaceholderDto[]
  workspaces: Record<string, WorkspaceConfigDto>
  workspace_order?: string[]
  groups: Record<string, WorkspaceGroupDto>
  participants?: Record<string, WorkspaceParticipantDto>
  targets?: Record<string, { kind?: string }>
  history_depth?: number
  last_reload_ms?: number
  last_reload_at?: string
  undone?: boolean
  undone_persisted?: boolean
  warning?: string
  detail?: string
  [key: string]: unknown
}
