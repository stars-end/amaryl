// Synthetic fixture state and Playwright route handlers for the paired strategy e2e gate.

const HEX = "0123456789abcdef";

function hexFor(label, length = 32) {
  let h = 0x811c9dc5;
  for (let i = 0; i < label.length; i += 1) {
    h ^= label.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  let out = "";
  let x = h || 1;
  for (let i = 0; i < length; i += 1) {
    x = (Math.imul(x, 1664525) + 1013904223) >>> 0;
    out += HEX[(x >>> 16) & 0xf];
  }
  return out;
}

export function opaque(prefix, label) {
  return `${prefix}_${hexFor(label)}`;
}

export const PROJECT_IDS = ["domain-alpha", "domain-beta", "domain-gamma"];
export const PROJECT_LABELS = {
  "domain-alpha": "Alpha",
  "domain-beta": "Beta",
  "domain-gamma": "Gamma",
};

export const CLIENTS = [
  {
    id: "opencode",
    label: "Desktop Client",
    participant: "analyst-one",
    display: "Analyst One",
    app: "Desktop App",
    capability: "paired",
    reason: "",
  },
  {
    id: "agy",
    label: "Companion Client",
    participant: "analyst-two",
    display: "Analyst Two",
    app: "Companion App",
    capability: "paired",
    reason: "",
  },
]
const CLIENT_IDS = CLIENTS.map((c) => c.id);
;

export const RAW_CANARIES = [
  "RAW-NATIVE-ID-7f3a9c",
  "/raw/private/raw-session.json",
  "raw-host.internal",
];

export const ARTIFACT_TEXT = "# Alpha architecture map\n\nShared strategy artifact for review.\n";

export const HANDLES = {
  alphaOpencode: opaque("sh1", "alpha/opencode/session"),
  alphaAgy: opaque("sh1", "alpha/agy/session"),
  betaOpencode: opaque("sh1", "beta/opencode/session"),
  betaAgy: opaque("sh1", "beta/agy/session"),
  gammaOpencode: opaque("sh1", "gamma/opencode/session"),
  gammaAgy: opaque("sh1", "gamma/agy/session"),
  alphaOpencodeHandoff: opaque("hk1", "alpha/opencode/handoff"),
  alphaAgyHandoff: opaque("hk1", "alpha/agy/handoff"),
  betaOpencodeHandoff: opaque("hk1", "beta/opencode/handoff"),
  gammaOpencodeHandoff: opaque("hk1", "gamma/opencode/handoff"),
  gammaAgyHandoff: opaque("hk1", "gamma/agy/handoff"),
  alphaAgyShortcut: opaque("sc1", "alpha/agy/shortcut"),
  alphaAgyOriginal: opaque("agh1", "alpha/agy/original"),
  alphaAgyLongOriginal: opaque("agh1", "alpha/agy/long"),
  alphaOpencodeOriginal: opaque("agh1", "alpha/opencode/original"),
  alphaAgyArchiveOriginal: opaque("agh1", "alpha/agy/archive"),
  gammaOpencodeOriginal: opaque("agh1", "gamma/opencode/original"),
  betaAgyOriginal: opaque("agh1", "beta/agy/original"),
  alphaArtifact: hexFor("alpha/artifact", 64),
  alphaArtifactV2: hexFor("alpha/artifact/v2", 64),
  alphaTopic: opaque("top1", "alpha/topic"),
  alphaSecondTopic: opaque("top1", "alpha/topic/second"),
  alphaDisposableTopic: opaque("top1", "alpha/disposable-trial"),
  betaTopic: opaque("top1", "beta/topic"),
  alphaDecision: opaque("dec1", "alpha/decision"),
  alphaProposal: opaque("prop1", "alpha/proposal"),
  alphaUnknownDecision: opaque("unk1", "alpha/unknown-decision"),
  alphaDisposableDecision: opaque("unk1", "alpha/disposable-decision"),
};

function setup({
  client,
  project,
  participant,
  display,
  app,
  mode,
  title,
  sessionHandle,
  handoffKey,
  imported = false,
  nativeOnly = false,
  reason = "",
  source,
  coverage = null,
  omissions = [],
  noSyncNotice = "",
  preferred = false,
}) {
  return {
    client,
    project,
    destination: `${project}:${client}`,
    participant,
    display,
    app,
    mode,
    session_handle: sessionHandle,
    handoff_key: handoffKey,
    title,
    imported,
    native_only: nativeOnly,
    reason,
    source: source && typeof source === "object" ? source : { app: app || "", host: "fixture-host" },
    coverage,
    omissions,
    no_sync_notice: noSyncNotice,
    updated_at: "2026-12-30T12:00:00Z",
    preferred,
  };
}

function message(id, role, author, text, extra = {}) {
  return {
    id,
    role,
    author,
    participant: extra.participant || "",
    display: extra.display || "",
    client: extra.client || "",
    text,
    content: text,
    created_at: extra.created_at || "2026-12-30T12:00:00Z",
    imported: Boolean(extra.imported),
    source: extra.source || "",
    model: extra.model || "",
  };
}

export function createFixtureState() {
  const state = {
    revision: 1,
    selectedProject: "domain-alpha",
    clients: CLIENTS.map((c) => ({ ...c })),
    projects: {},
    messages: {},
    handoffs: {},
    originals: [],
    artifacts: [],
    topics: {},
    discussions: [],
    share: {
      previews: 0,
      confirms: 0,
      duplicateConfirms: 0,
      readbacks: 0,
      deliveries: [],
      notifications: [],
      pending: {},
      failRecipients: [],
      disconnectedRecipients: [],
    },
    requests: [],
    allRequests: [],
    unknownCalls: [],
    deniedTargets: [],
    indexEntries: [],
    faults: [],
    promptCalls: [],
    agySseExtra: {},
    agyDelayedReply: false,
    importConfirms: 0,
    rawCanaries: [...RAW_CANARIES],
    counters: { message: 1, shortcut: 1 },
  };

  state.projects["domain-alpha"] = {
    id: "domain-alpha",
    label: "Alpha",
    preferred: { opencode: true, agy: false },
    setups: {
      opencode: setup({
        client: "opencode",
        project: "domain-alpha",
        participant: "analyst-one",
        display: "Analyst One",
        app: "Desktop App",
        mode: "direct_resume",
        title: "Alpha architecture",
        sessionHandle: HANDLES.alphaOpencode,
        handoffKey: HANDLES.alphaOpencodeHandoff,
        source: { app: "Desktop App", host: "fixture-host" },
        coverage: { messages: 4, artifacts: 1 },
        preferred: true,
      }),
      agy: setup({
        client: "agy",
        project: "domain-alpha",
        participant: "analyst-two",
        display: "Analyst Two",
        app: "Companion App",
        mode: "handoff_preview",
        title: "Alpha review",
        sessionHandle: HANDLES.alphaAgy,
        handoffKey: HANDLES.alphaAgyHandoff,
        imported: true,
        source: { app: "Companion App", host: "fixture-host", original_handle: HANDLES.alphaAgyOriginal },
        coverage: { messages: 3, artifacts: 1 },
        omissions: ["tool_calls"],
        noSyncNotice: "Summary only for older turns.",
      }),
    },
    shortcuts: [
      {
        id: HANDLES.alphaAgyShortcut,
        client: "agy",
        title: "Alpha private shortcut",
        app: "Companion App",
        original_handle: HANDLES.alphaAgyOriginal,
        created_at: "2026-12-29T09:00:00Z",
        verified: true,
      },
    ],
    authorship: [
      {
        participant: "analyst-one",
        display: "Analyst One",
        client: "opencode",
        title: "Alpha architecture",
        session_handle: HANDLES.alphaOpencode,
        replaced_at: "",
        replaced_by: "",
        source: "direct_resume",
        origin: "desktop",
      },
      {
        participant: "analyst-two",
        display: "Analyst Two",
        client: "agy",
        title: "Alpha review",
        session_handle: HANDLES.alphaAgy,
        replaced_at: "",
        replaced_by: "",
        source: "handoff_preview",
        origin: "companion",
      },
    ],
  };

  state.projects["domain-beta"] = {
    id: "domain-beta",
    label: "Beta",
    preferred: { opencode: true, agy: false },
    setups: {
      opencode: setup({
        client: "opencode",
        project: "domain-beta",
        participant: "analyst-one",
        display: "Analyst One",
        app: "Desktop App",
        mode: "direct_resume",
        title: "Beta working notes",
        sessionHandle: HANDLES.betaOpencode,
        handoffKey: HANDLES.betaOpencodeHandoff,
        source: { app: "Desktop App", host: "fixture-host" },
        coverage: { messages: 2, artifacts: 0 },
        preferred: true,
      }),
      agy: setup({
        client: "agy",
        project: "domain-beta",
        participant: "analyst-two",
        display: "Analyst Two",
        app: "Companion App",
        mode: "native_only",
        title: "Beta native thread",
        sessionHandle: HANDLES.betaAgy,
        handoffKey: "",
        nativeOnly: true,
        reason: "Native-only conversation",
        source: { app: "Companion App", host: "fixture-host", original_handle: HANDLES.betaAgyOriginal },
        coverage: null,
      }),
    },
    shortcuts: [],
    authorship: [
      {
        participant: "analyst-one",
        display: "Analyst One",
        client: "opencode",
        title: "Beta working notes",
        session_handle: HANDLES.betaOpencode,
        replaced_at: "",
        replaced_by: "",
        source: "direct_resume",
        origin: "desktop",
      },
    ],
  };

  state.projects["domain-gamma"] = {
    id: "domain-gamma",
    label: "Gamma",
    preferred: { opencode: false, agy: true },
    setups: {
      opencode: setup({
        client: "opencode",
        project: "domain-gamma",
        participant: "analyst-one",
        display: "Analyst One",
        app: "Desktop App",
        mode: "handoff_preview",
        title: "Gamma exploration",
        sessionHandle: HANDLES.gammaOpencode,
        handoffKey: HANDLES.gammaOpencodeHandoff,
        source: { app: "Desktop App", host: "fixture-host", original_handle: HANDLES.gammaOpencodeOriginal },
        coverage: { messages: 2, artifacts: 0 },
        omissions: ["attachments"],
        noSyncNotice: "Older turns omitted.",
      }),
      agy: setup({
        client: "agy",
        project: "domain-gamma",
        participant: "analyst-two",
        display: "Analyst Two",
        app: "Companion App",
        mode: "direct_resume",
        title: "Gamma follow-up",
        sessionHandle: HANDLES.gammaAgy,
        handoffKey: HANDLES.gammaAgyHandoff,
        imported: true,
        source: { app: "Companion App", host: "fixture-host" },
        coverage: { messages: 2, artifacts: 0 },
        preferred: true,
      }),
    },
    shortcuts: [],
    authorship: [
      {
        participant: "analyst-two",
        display: "Analyst Two",
        client: "agy",
        title: "Gamma follow-up",
        session_handle: HANDLES.gammaAgy,
        replaced_at: "",
        replaced_by: "",
        source: "direct_resume",
        origin: "companion",
      },
    ],
  };

  state.messages[HANDLES.alphaOpencode] = [
    message("m-alpha-1", "user", "Analyst One", "Outline the Alpha architecture.", { participant: "analyst-one", display: "Analyst One", client: "opencode" }),
    message("m-alpha-2", "assistant", "Desktop Client", "Here is the Alpha architecture outline.", { client: "opencode", model: "desk-model-1" }),
  ];
  state.messages[HANDLES.alphaAgy] = [
    message("m-alpha-3", "user", "Analyst Two", "Review the Alpha tradeoffs.", { participant: "analyst-two", display: "Analyst Two", client: "agy", imported: true, source: "handoff_preview" }),
    message("m-alpha-4", "assistant", "Companion Client", "Tradeoffs summarized for review.", { client: "agy", model: "comp-model-1", imported: true, source: "handoff_preview" }),
  ];
  state.messages[HANDLES.betaOpencode] = [
    message("m-beta-1", "user", "Analyst One", "Capture the Beta working notes.", { participant: "analyst-one", display: "Analyst One", client: "opencode" }),
    message("m-beta-2", "assistant", "Desktop Client", "Beta notes captured.", { client: "opencode", model: "desk-model-1" }),
  ];
  state.messages[HANDLES.gammaOpencode] = [
    message("m-gamma-1", "user", "Analyst One", "Explore Gamma options.", { participant: "analyst-one", display: "Analyst One", client: "opencode" }),
    message("m-gamma-2", "assistant", "Desktop Client", "Gamma options outlined.", { client: "opencode", model: "desk-model-1" }),
  ];
  state.messages[HANDLES.gammaAgy] = [
    message("m-gamma-3", "user", "Analyst Two", "Follow up on Gamma.", { participant: "analyst-two", display: "Analyst Two", client: "agy" }),
    message("m-gamma-4", "assistant", "Companion Client", "Follow-up complete.", { client: "agy", model: "comp-model-1" }),
  ];

  const handoffFields = (extra) => ({
    kind: "strategy",
    available: true,
    reason: "",
    state: "ready",
    app: extra.client === "agy" ? "Companion App" : "Desktop App",
    destination: {
      harness: extra.client === "agy" ? "agy-acp" : "opencode",
      scope: "isolated-strategy",
      label: "Imported",
      imported: true,
    },
    responding_client: extra.client,
    responding_model: "fixture-model",
    imported: false,
    updated_at: "2026-12-30T12:00:00Z",
    ...extra,
  });
  state.handoffs[HANDLES.alphaAgyHandoff] = handoffFields({
    handoff_key: HANDLES.alphaAgyHandoff,
    original_handle: HANDLES.alphaAgyOriginal,
    client: "agy",
    project: "domain-alpha",
    title: "Alpha review",
    source: { app: "Companion App", host: "fixture-host", original_handle: HANDLES.alphaAgyOriginal },
    coverage: { messages: 3, artifacts: 1 },
    omissions: ["tool_calls"],
    no_sync_notice: "Summary only for older turns.",
    imported: true,
    messages: state.messages[HANDLES.alphaAgy],
  });
  state.handoffs[HANDLES.gammaOpencodeHandoff] = handoffFields({
    handoff_key: HANDLES.gammaOpencodeHandoff,
    original_handle: HANDLES.gammaOpencodeOriginal,
    client: "opencode",
    project: "domain-gamma",
    title: "Gamma exploration",
    source: { app: "Desktop App", host: "fixture-host", original_handle: HANDLES.gammaOpencodeOriginal },
    coverage: { messages: 2, artifacts: 0 },
    omissions: ["attachments"],
    no_sync_notice: "Older turns omitted.",
    messages: state.messages[HANDLES.gammaOpencode],
  });
  state.handoffs[HANDLES.gammaAgyHandoff] = handoffFields({
    handoff_key: HANDLES.gammaAgyHandoff,
    client: "agy",
    project: "domain-gamma",
    title: "Gamma follow-up",
    source: { app: "Companion App", host: "fixture-host" },
    coverage: { messages: 2, artifacts: 0 },
    omissions: [],
    no_sync_notice: "",
    imported: true,
    messages: state.messages[HANDLES.gammaAgy],
  });
  for (let i = 1; i <= 24; i += 1) {
    state.messages[HANDLES.alphaAgy].push(
      message(
        "m-alpha-extra-" + i,
        i % 2 ? "user" : "assistant",
        i % 2 ? "Analyst Two" : "Companion Client",
        "Extra Alpha turn " + i + " for scroll restoration.",
        { client: "agy", model: i % 2 ? "" : "comp-model-1" }
      )
    );
  }
  state.messages[HANDLES.alphaAgyLongOriginal] = [];
  for (let i = 1; i <= 40; i += 1) {
    const role = i % 2 === 1 ? "user" : "assistant";
    const padded = String(i).padStart(2, "0");
    state.messages[HANDLES.alphaAgyLongOriginal].push(
      message(
        "m-long-" + i,
        role,
        role === "user" ? "Analyst Two" : "Companion Client",
        role === "user" ? "[source: strategy]\nLong history question " + padded : "Long history reply " + padded,
        role === "user"
          ? { participant: "analyst-two", display: "Analyst Two", client: "agy" }
          : { client: "agy", model: "comp-model-1" }
      )
    );
  }

  state.originals = [
    {
      id: HANDLES.gammaOpencodeOriginal,
      original_handle: HANDLES.gammaOpencodeOriginal,
      client: "opencode",
      project: "domain-gamma",
      title: "Gamma desktop original",
      app: "Desktop App",
      mode: "direct_resume",
      session_handle: HANDLES.gammaOpencode,
      eligible: true,
      source: "desktop",
      coverage: { messages: 2, artifacts: 0 },
      omissions: [],
      no_sync_notice: "",
      updated_at: "2026-12-30T11:00:00Z",
    },
    {
      id: HANDLES.alphaAgyOriginal,
      original_handle: HANDLES.alphaAgyOriginal,
      client: "agy",
      project: "domain-alpha",
      title: "Alpha companion original",
      app: "Companion App",
      mode: "handoff_preview",
      eligible: true,
      source: "companion",
      coverage: { messages: 3, artifacts: 1 },
      omissions: ["tool_calls"],
      no_sync_notice: "Summary only for older turns.",
      updated_at: "2026-12-30T11:05:00Z",
    },
    {
      id: HANDLES.alphaOpencodeOriginal,
      original_handle: HANDLES.alphaOpencodeOriginal,
      client: "opencode",
      project: "domain-alpha",
      title: "Alpha desktop original",
      app: "Desktop App",
      mode: "direct_resume",
      eligible: true,
      source: "desktop",
      coverage: { messages: 4, artifacts: 1 },
      omissions: [],
      no_sync_notice: "",
      updated_at: "2026-12-30T11:15:00Z",
    },
    {
      id: HANDLES.alphaAgyArchiveOriginal,
      original_handle: HANDLES.alphaAgyArchiveOriginal,
      client: "agy",
      project: "domain-alpha",
      title: "Alpha companion original",
      app: "Companion App",
      mode: "native_only",
      eligible: false,
      reason: "Archive thread can only be reopened in Companion Client.",
      source: "companion",
      coverage: null,
      omissions: [],
      no_sync_notice: "",
      updated_at: "2026-12-30T11:20:00Z",
    },
    {
      id: HANDLES.alphaAgyLongOriginal,
      original_handle: HANDLES.alphaAgyLongOriginal,
      client: "agy",
      project: "domain-alpha",
      title: "Alpha long history",
      app: "Companion App",
      mode: "handoff_preview",
      eligible: true,
      source: "companion",
      coverage: {
        total_messages: null,
        covered_messages: null,
        omitted_messages: null,
        complete: null,
        omitted_fields: [],
      },
      omissions: [],
      no_sync_notice: "",
      updated_at: "2026-12-30T11:25:00Z",
    },
    {
      id: HANDLES.betaAgyOriginal,
      original_handle: HANDLES.betaAgyOriginal,
      client: "agy",
      project: "domain-beta",
      title: "Beta native original",
      app: "Companion App",
      mode: "native_only",
      eligible: false,
      reason: "Native-only thread",
      source: "companion",
      coverage: null,
      omissions: [],
      no_sync_notice: "",
      updated_at: "2026-12-30T11:10:00Z",
    },
  ];

  const artifactSha = hexFor("alpha/artifact/notes", 64);
  state.artifacts = [
    {
      id: HANDLES.alphaArtifactV2,
      repo: "alpha-repo",
      ownerTarget: "alpha-repo:agy",
      ownerHarness: "agy",
      title: "Alpha architecture map",
      createdAt: "2026-12-30T12:00:00Z",
      status: "ready",
      files: [
        {
          name: "alpha-notes.md",
          path: `files/${artifactSha}`,
          kind: "md",
          mime: "text/markdown",
          bytes: ARTIFACT_TEXT.length,
          sha256: artifactSha,
        },
      ],
      widgets: [],
      shared: true,
      version: 2,
      project: "domain-alpha",
      updated_at: "2026-12-30T12:00:00Z",
      versions: [
        { id: HANDLES.alphaArtifactV2, version: 2, created_at: "2026-12-30T12:00:00Z" },
        { id: HANDLES.alphaArtifact, version: 1, created_at: "2026-12-29T12:00:00Z" },
      ],
    },
  ];

  const alphaSynthesisV1 = {
    synthesis_key: opaque("syn1", "alpha/synthesis/1"),
    summary: "Synthesis v1 prior baseline for Alpha.",
    text: "Synthesis v1 prior baseline for Alpha.",
    actor: "Analyst One",
    model: "desk-model-1",
    role: "analyst-one",
    revision: 3,
    comment_revision: 3,
    through: 3,
    created_at: "2026-12-30T09:00:00Z",
    coverage: "messages 1-2",
    evidence: ["Alpha prior measurement"],
    open_questions: ["Is the Alpha latency baseline stable?"],
  };
  const alphaSynthesisV2 = {
    synthesis_key: opaque("syn1", "alpha/synthesis/2"),
    summary: "Synthesis v2 current baseline for Alpha.",
    text: "Synthesis v2 current baseline for Alpha.",
    actor: "Analyst Two",
    model: "comp-model-1",
    role: "analyst-two",
    revision: 6,
    comment_revision: 6,
    through: 6,
    created_at: "2026-12-30T12:00:00Z",
    coverage: "messages 1-6",
    evidence: ["Alpha latency benchmark", "Alpha architecture map v2"],
    open_questions: ["Should the Alpha fallback be tested?"],
  };
  const alphaCaptures = [
    {
      capture_key: opaque("cap1", "alpha/capture/1"),
      role: "analyst-one",
      display: "Analyst One",
      actor: "Analyst One",
      model: "desk-model-1",
      client: "opencode",
      position: "agree",
      take: "first",
      summary: "Covered reply: baseline confirmed in the first take.",
      comment_revision: 2,
      created_at: "2026-12-30T09:30:00Z",
      evidence: ["Alpha prior measurement"],
    },
    {
      capture_key: opaque("cap1", "alpha/capture/2"),
      role: "analyst-two",
      display: "Analyst Two",
      actor: "Analyst Two",
      model: "comp-model-1",
      client: "agy",
      position: "amend",
      take: "followup",
      summary: "Correction: latency baseline revised after synthesis.",
      comment_revision: 5,
      created_at: "2026-12-30T11:45:00Z",
      evidence: ["Alpha latency benchmark"],
    },
  ];
  const secondSynthesis = {
    synthesis_key: opaque("syn1", "alpha/second/synthesis/1"),
    summary: "Older synthesis: Alpha follow-up notes.",
    text: "Older synthesis: Alpha follow-up notes.",
    actor: "Analyst One",
    model: "desk-model-1",
    role: "analyst-one",
    revision: 2,
    comment_revision: 2,
    through: 2,
    created_at: "2026-12-29T09:00:00Z",
    coverage: "messages 1",
    evidence: ["Older Alpha follow-up evidence"],
  };
  state.topics = {
    [HANDLES.alphaTopic]: {
      id: HANDLES.alphaTopic,
      project: "domain-alpha",
      title: "Alpha architecture discussion",
      status: "open",
      updated_at: "2026-12-30T12:00:00Z",
      observed_at: "2026-12-30T12:00:00Z",
      revision: 6,
      original_question: "How should Alpha architecture proceed?",
      replies: [
        { id: opaque("rep1", "alpha/reply/1"), author: "Analyst One", role: "participant", text: "Initial architecture note.", covered: true, correction: false, created_at: "2026-12-30T10:00:00Z" },
        { id: opaque("rep1", "alpha/reply/2"), author: "Analyst Two", role: "participant", text: "Correction to the architecture note.", covered: false, correction: true, created_at: "2026-12-30T10:30:00Z" },
      ],
      decisions: [
        { id: HANDLES.alphaDecision, kind: "accepted", title: "Accept Alpha architecture", status: "accepted", what_it_decides: "Accepted Alpha architecture baseline.", created_at: "2026-12-30T11:00:00Z" },
        { id: HANDLES.alphaProposal, kind: "proposal", title: "Propose Alpha fallback", status: "proposal", what_it_proposes: "Propose Alpha fallback option.", created_at: "2026-12-30T11:30:00Z" },
      ],
      synthesis: alphaSynthesisV2,
      syntheses: [alphaSynthesisV1, alphaSynthesisV2],
      captures: alphaCaptures,
      evidence: ["Alpha latency benchmark", "Alpha architecture map v2"],
      late_corrections: [
        {
          key: opaque("cor1", "alpha/correction/1"),
          source: "Analyst Two",
          role: "analyst-two",
          participant: "analyst-two",
          summary: "Correction: latency baseline revised after synthesis.",
          reason: "Measured after synthesis",
          position: "amend",
          revision: 5,
        },
      ],
      revisions_since: [
        { revision: 5, text: "revision 5: late correction recorded" },
        { revision: 6, text: "revision 6: synthesis v2 published" },
      ],
      post_synthesis_changes: true,
    },
    [HANDLES.alphaSecondTopic]: {
      id: HANDLES.alphaSecondTopic,
      project: "domain-alpha",
      title: "Alpha follow-up discussion",
      status: "open",
      updated_at: "2026-12-29T09:00:00Z",
      observed_at: "2026-12-29T09:00:00Z",
      revision: 2,
      original_question: "What should the Alpha follow-up cover?",
      replies: [],
      decisions: [],
      synthesis: secondSynthesis,
      syntheses: [secondSynthesis],
      captures: [
        {
          capture_key: opaque("cap1", "alpha/second/capture/1"),
          role: "analyst-one",
          display: "Analyst One",
          actor: "Analyst One",
          model: "desk-model-1",
          client: "opencode",
          position: "agree",
          take: "first",
          summary: "Older follow-up contribution.",
          comment_revision: 1,
          created_at: "2026-12-29T08:00:00Z",
        },
      ],
      evidence: ["Older Alpha follow-up evidence"],
    },
    [HANDLES.alphaDisposableTopic]: {
      id: HANDLES.alphaDisposableTopic,
      project: "domain-alpha",
      title: "trial-disposable scratch discussion",
      status: "open",
      updated_at: "2026-12-30T08:00:00Z",
      observed_at: "2026-12-30T08:00:00Z",
      revision: 1,
      replies: [],
      decisions: [],
      synthesis: null,
      syntheses: [],
      captures: [],
      evidence: [],
    },
    [HANDLES.betaTopic]: {
      id: HANDLES.betaTopic,
      project: "domain-beta",
      title: "Beta working notes discussion",
      status: "open",
      updated_at: "2026-12-30T11:00:00Z",
      observed_at: "2026-12-30T11:00:00Z",
      revision: 1,
      replies: [],
      decisions: [],
      synthesis: null,
      syntheses: [],
      captures: [],
      evidence: [],
    },
  };

  state.discussions = [
    { id: HANDLES.alphaTopic, project: "domain-alpha", title: "Alpha architecture discussion", updated_at: "2026-12-30T12:00:00Z", status: "open" },
    { id: HANDLES.alphaSecondTopic, project: "domain-alpha", title: "Alpha follow-up discussion", updated_at: "2026-12-29T09:00:00Z", status: "open" },
    { id: HANDLES.alphaDisposableTopic, project: "domain-alpha", title: "trial-disposable scratch discussion", updated_at: "2026-12-30T08:00:00Z", status: "open" },
    { id: HANDLES.betaTopic, project: "domain-beta", title: "Beta working notes discussion", updated_at: "2026-12-30T11:00:00Z", status: "open" },
  ];

  state.indexEntries = [
    {
      id: HANDLES.alphaDecision,
      title: "Accept Alpha architecture",
      status: "accepted",
      what_it_decides: "Accepted Alpha architecture baseline.",
      evidence: ["Alpha architecture map v2"],
      domains: ["domain-alpha"],
      source: { label: "Alpha architecture discussion", version: "v2" },
    },
    {
      id: HANDLES.alphaProposal,
      title: "Propose Alpha fallback",
      status: "proposal",
      what_it_proposes: "Propose Alpha fallback option.",
      evidence: ["Alpha prior measurement"],
      domains: ["domain-alpha"],
    },
    {
      id: HANDLES.alphaUnknownDecision,
      title: "Open Alpha question",
      status: "unknown",
      what_it_decides: "Status not recorded; not inferred from agreement or silence.",
      domains: ["domain-alpha"],
    },
    {
      id: HANDLES.alphaDisposableDecision,
      title: "trial-disposable decision",
      status: "accepted",
      what_it_decides: "Disposable decision must stay hidden.",
      domains: ["domain-alpha"],
    },
  ];

  return state;
}

export function revisionOf(state) {
  return state.revision.toString(16).padStart(8, "0");
}

export function snapshotFor(state) {
  return {
    ok: true,
    revision: revisionOf(state),
    selected_project: state.selectedProject,
    available: true,
    reason: "",
    no_sync_notice: "",
    omissions: [],
    projects: PROJECT_IDS.map((id) => {
      const project = state.projects[id];
      return {
        id,
        label: project.label,
        selected: state.selectedProject === id,
        setups: project.setups,
        preferred: project.preferred,
        shortcuts: project.shortcuts,
        authorship: project.authorship,
      };
    }),
    clients: state.clients,
  };
}

function bump(state) {
  state.revision += 1;
  return revisionOf(state);
}

export function queueFault(state, fault) {
  state.faults.push(fault);
}

function takeDelay(state, method, pathname) {
  const index = state.faults.findIndex((fault) => {
    if (!fault.delayOnly) return false;
    if (fault.method && fault.method !== method) return false;
    if (fault.pathIncludes && !pathname.includes(fault.pathIncludes)) return false;
    if (fault.pathEndsWith && !pathname.endsWith(fault.pathEndsWith)) return false;
    return true;
  });
  if (index === -1) return 0;
  const [fault] = state.faults.splice(index, 1);
  return fault.delayMs || 0;
}

function takeFault(state, method, pathname) {
  const index = state.faults.findIndex((fault) => {
    if (fault.method && fault.method !== method) return false;
    if (fault.pathIncludes && !pathname.includes(fault.pathIncludes)) return false;
    if (fault.pathEndsWith && !pathname.endsWith(fault.pathEndsWith)) return false;
    return true;
  });
  if (index === -1) return null;
  const [fault] = state.faults.splice(index, 1);
  return fault;
}

function projectFor(state, body, fallbackSelected = true) {
  const id = body.project || body.project_id || (fallbackSelected ? state.selectedProject : "");
  return state.projects[id] || null;
}

function findSetup(state, projectId, client) {
  const project = state.projects[projectId];
  if (!project) return null;
  return project.setups[client] || null;
}

function setupForHandle(state, handle) {
  for (const project of Object.values(state.projects)) {
    for (const [client, s] of Object.entries(project.setups)) {
      if (s && (s.session_handle === handle || s.handoff_key === handle)) {
        return { project, client, setup: s };
      }
    }
  }
  return null;
}

function originalHandoffKey(original) {
  return opaque("hk1", original.original_handle + "/handoff");
}

function originalsFor(state, projectId, client) {
  return state.originals
    .filter((o) => {
      if (projectId && o.project !== projectId) return false;
      if (client && o.client !== client) return false;
      return true;
    })
    .map((o) => ({
      ...o,
      handle: o.handle || o.original_handle,
      host: o.host || "fixture-host",
      verified: o.verified !== false,
      created_at: o.created_at || o.updated_at || "2026-12-30T11:00:00Z",
    }));
}

function mutation(state, extra = {}) {
  return {
    ok: true,
    revision: revisionOf(state),
    strategy_sessions: snapshotFor(state),
    ...extra,
  };
}

function messagesForOriginal(state, original) {
  const existing = state.messages[original.original_handle];
  if (Array.isArray(existing) && existing.length) return existing;
  const suffix = original.original_handle.slice(-4);
  const clientMeta = state.clients.find((c) => c.id === original.client) || CLIENTS[0];
  return [
    message(`m-preview-${suffix}`, "user", clientMeta.display, "Imported prior prompt.", {
      participant: clientMeta.participant,
      display: clientMeta.display,
      client: original.client,
      imported: true,
      source: original.mode,
    }),
    message(`m-preview-reply-${suffix}`, "assistant", original.app || clientMeta.app, "Imported prior reply.", {
      client: original.client,
      model: "imported-history",
      imported: true,
      source: original.mode,
    }),
  ];
}

function sourceForOriginal(state, original) {
  const clientMeta = state.clients.find((c) => c.id === original.client) || CLIENTS[0];
  return {
    app: original.app || clientMeta.app || "",
    host: original.host || "fixture-host",
    title: original.title || "",
    original_handle: original.original_handle,
    kept_intact: true,
  };
}

function previewPayload(state, original, extra = {}) {
  const clientMeta = state.clients.find((c) => c.id === original.client) || CLIENTS[0];
  const handoffKey = extra.handoff_key !== undefined ? extra.handoff_key : originalHandoffKey(original);
  const source = sourceForOriginal(state, original);
  const destination = {
    harness: original.client === "agy" ? "agy-acp" : "opencode",
    scope: "isolated-strategy",
    label: original.mode === "direct_resume" ? "Direct resume" : "Imported",
    imported: original.mode !== "direct_resume",
  };
  return {
    ok: true,
    revision: revisionOf(state),
    mode: original.mode,
    requires_confirmation: original.mode !== "direct_resume",
    handoff_key: handoffKey,
    session_handle: "",
    original_handle: original.original_handle,
    client: original.client,
    project: original.project,
    participant: clientMeta.participant || "",
    display: clientMeta.display || "",
    app: original.app || clientMeta.app || "",
    title: original.title || "",
    source,
    destination,
    coverage: original.coverage || {},
    omissions: original.omissions || [],
    no_sync_notice: original.no_sync_notice || "",
    eligible: original.eligible !== false,
    reason: original.reason || "",
    messages: messagesForOriginal(state, original),
    original: { ...original, messages: messagesForOriginal(state, original) },
    ...extra,
    strategy_sessions: snapshotFor(state),
  };
}

function snapshotCoverage(coverage, totalMessages) {
  const base = coverage && typeof coverage === "object" ? { ...coverage } : {};
  if (Object.prototype.hasOwnProperty.call(base, "total_messages") && base.total_messages == null) {
    base.total_messages = totalMessages;
  }
  if (Object.prototype.hasOwnProperty.call(base, "covered_messages") && base.covered_messages == null) {
    base.covered_messages = totalMessages;
  }
  if (Object.prototype.hasOwnProperty.call(base, "omitted_messages") && base.omitted_messages == null) {
    base.omitted_messages = 0;
  }
  if (Object.prototype.hasOwnProperty.call(base, "complete") && base.complete == null) {
    base.complete = true;
  }
  return base;
}

function handoffSnapshotPayload(state, key, handoff, query, extraMessages = []) {
  const all = Array.isArray(handoff.messages) ? handoff.messages : [];
  const total = all.length;
  let limit = 30;
  let before = total;
  if (query) {
    const rawLimit = query.get("limit");
    if (rawLimit != null && rawLimit !== "") {
      const parsed = Number(rawLimit);
      if (Number.isFinite(parsed) && parsed > 0) limit = Math.min(500, Math.floor(parsed));
    }
    const rawBefore = query.get("before");
    if (rawBefore != null && rawBefore !== "") {
      const parsed = Number(rawBefore);
      if (Number.isFinite(parsed)) before = Math.max(0, Math.min(total, Math.floor(parsed)));
    }
  }
  const start = Math.max(0, before - limit);
  const windowMessages = all.slice(start, before).map((item, index) => ({
    ...item,
    id: "m" + (start + index + 1),
  }));
  const extras = (Array.isArray(extraMessages) ? extraMessages : []).map((item, index) => ({
    ...item,
    id: item.id || "m" + (total + index + 1),
  }));
  const messages = windowMessages.concat(extras);
  const totalMessages = total + extras.length;
  return {
    ok: true,
    revision: revisionOf(state),
    kind: "strategy",
    available: handoff.available !== false,
    reason: handoff.reason || "",
    state: handoff.state || "ready",
    handoff_key: handoff.handoff_key || key,
    original_handle: handoff.original_handle || "",
    client: handoff.client || "",
    project: handoff.project || "",
    title: handoff.title || "",
    messages,
    total_messages: totalMessages,
    window_offset: start,
    has_more: start > 0,
    responding_client: handoff.responding_client || handoff.client || "",
    responding_model: handoff.responding_model || "fixture-model",
    imported: Boolean(handoff.imported),
    source: handoff.source && typeof handoff.source === "object" ? handoff.source : {},
    coverage: snapshotCoverage(handoff.coverage, totalMessages),
    omissions: handoff.omissions || [],
    no_sync_notice: handoff.no_sync_notice || "",
    updated_at: handoff.updated_at || "2026-12-30T12:00:00Z",
  };
}

function shareRecipientStatuses(state, project, invitedTo) {
  const fail = new Set((state.share.failRecipients || []).map((value) => String(value || "")));
  const disconnected = new Set(
    (state.share.disconnectedRecipients || []).map((value) => String(value || ""))
  );
  const setups = project && project.setups ? Object.values(project.setups).filter(Boolean) : [];
  return invitedTo.map((recipient) => {
    const setup = setups.find((s) => s.participant === recipient || s.client === recipient) || null;
    const connected = Boolean(setup && (setup.session_handle || setup.handoff_key || setup.mode));
    const row = {
      recipient,
      role: recipient,
      status: "invited",
      published: true,
      invited: true,
      delivered: false,
      answered: false,
      reason: "recipient_not_connected",
      error: "",
      slot: setup ? `${project.id}:${setup.client}` : "",
      reply_summary: "",
    };
    if (fail.has(recipient)) {
      row.status = "failed";
      row.reason = "dispatch_failed";
      row.error = "dispatch_failed";
    } else if (connected && !disconnected.has(recipient)) {
      row.status = "delivered";
      row.delivered = true;
      row.reason = "";
      row.error = "";
    }
    return row;
  });
}

export function handleStrategyRequest(state, { method, pathname, body, query }) {
  state.requests.push({ method, path: pathname, query, body });
  const fault = takeFault(state, method, pathname);
  if (fault) {
    return { status: fault.status || 500, json: { detail: fault.detail || "fixture fault" } };
  }

  const path = pathname.replace(/^\/api\/strategy/, "");

  if (method === "GET" && path === "/workspaces") {
    return { status: 200, json: snapshotFor(state) };
  }

  if (method === "GET" && path === "/workspaces/originals") {
    const projectId = query.get("project") || state.selectedProject;
    const client = query.get("client") || "";
    return {
      status: 200,
      json: {
        ok: true,
        available: true,
        reason: "",
        message: "",
        revision: revisionOf(state),
        originals: originalsFor(state, projectId, client),
      },
    };
  }

  if (method === "POST" && path === "/workspaces/select") {
    const projectId = body.project || body.project_id;
    if (!state.projects[projectId]) {
      return { status: 404, json: { detail: "unknown project" } };
    }
    state.selectedProject = projectId;
    bump(state);
    return { status: 200, json: mutation(state, { selected_project: projectId }) };
  }

  if (method === "POST" && path === "/workspaces/shortcuts") {
    const project = projectFor(state, body);
    if (!project) return { status: 404, json: { detail: "unknown project" } };
    const client = body.client || "agy";
    const existing = project.shortcuts.find((s) => s.client === client && s.title === body.title);
    if (existing) {
      return { status: 409, json: { detail: "shortcut already exists" } };
    }
    const id = opaque("sc1", `${project.id}/${client}/shortcut/${state.counters.shortcut++}`);
    const shortcut = {
      id,
      client,
      title: body.title || "Private shortcut",
      app: body.app || (client === "agy" ? "Companion App" : "Desktop App"),
      original_handle: body.original_handle || opaque("agh1", `${project.id}/${client}/original`),
      created_at: "2026-12-30T13:00:00Z",
      verified: true,
    };
    project.shortcuts.push(shortcut);
    bump(state);
    return { status: 200, json: mutation(state, { shortcut }) };
  }

  if (method === "DELETE" && path.startsWith("/workspaces/shortcuts/")) {
    const id = decodeURIComponent(path.slice("/workspaces/shortcuts/".length));
    let removed = false;
    for (const project of Object.values(state.projects)) {
      const idx = project.shortcuts.findIndex((s) => s.id === id);
      if (idx !== -1) {
        project.shortcuts.splice(idx, 1);
        removed = true;
      }
    }
    if (!removed) return { status: 404, json: { detail: "unknown shortcut" } };
    bump(state);
    return { status: 200, json: mutation(state) };
  }

  if (method === "POST" && path === "/workspaces/preferred") {
    const project = projectFor(state, body);
    if (!project) return { status: 404, json: { detail: "unknown project" } };
    const client = body.client;
    if (!project.setups[client]) return { status: 404, json: { detail: "unknown client" } };
    for (const key of Object.keys(project.preferred)) {
      project.preferred[key] = key === client;
    }
    if (!(client in project.preferred)) project.preferred[client] = true;
    for (const [key, s] of Object.entries(project.setups)) {
      if (s) s.preferred = key === client;
    }
    bump(state);
    return { status: 200, json: mutation(state) };
  }

  if (method === "POST" && path === "/workspaces/import/preview") {
    const handle = body.original_handle || body.handle || body.id;
    const original = state.originals.find((o) => o.original_handle === handle || o.id === handle);
    if (!original) return { status: 404, json: { detail: "unknown original" } };
    if (original.eligible === false) {
      return { status: 403, json: { detail: original.reason || "original not eligible" } };
    }
    const project = state.projects[original.project];
    if (!project) return { status: 404, json: { detail: "unknown project" } };
    const client = original.client;
    const clientMeta = state.clients.find((c) => c.id === client) || CLIENTS[0];
    const source = sourceForOriginal(state, original);
    const messages = messagesForOriginal(state, original);
    if (original.mode === "direct_resume") {
      const existing = project.setups[client];
      const sessionHandle =
        original.session_handle ||
        (existing && existing.mode === "direct_resume" ? existing.session_handle : "") ||
        opaque("sh1", `${original.project}/${client}/resume`);
      project.setups[client] = setup({
        client,
        project: original.project,
        participant: clientMeta.participant,
        display: clientMeta.display,
        app: original.app || clientMeta.app,
        mode: "direct_resume",
        title: original.title,
        sessionHandle,
        handoffKey: "",
        imported: false,
        source,
        coverage: original.coverage,
        omissions: original.omissions || [],
        noSyncNotice: original.no_sync_notice || "",
        preferred: Boolean(existing && existing.preferred),
      });
      if (!state.messages[sessionHandle]) state.messages[sessionHandle] = messages;
      if (!project.authorship.some((entry) => entry.session_handle === sessionHandle)) {
        project.authorship.push({
          participant: clientMeta.participant,
          display: clientMeta.display,
          client,
          title: original.title,
          session_handle: sessionHandle,
          replaced_at: "",
          replaced_by: "",
          source: original.mode,
          origin: original.source,
        });
      }
      bump(state);
      return {
        status: 200,
        json: previewPayload(state, original, {
          handoff_key: "",
          session_handle: sessionHandle,
          setup: project.setups[client],
        }),
      };
    }
    const handoffKey = originalHandoffKey(original);
    state.handoffs[handoffKey] = {
      kind: "strategy",
      available: true,
      reason: "",
      state: "ready",
      handoff_key: handoffKey,
      original_handle: original.original_handle,
      client,
      project: original.project,
      title: original.title,
      app: original.app || clientMeta.app,
      destination: {
        harness: client === "agy" ? "agy-acp" : "opencode",
        scope: "isolated-strategy",
        label: "Imported",
        imported: true,
      },
      source,
      coverage: original.coverage || {},
      omissions: original.omissions || [],
      no_sync_notice: original.no_sync_notice || "",
      imported: false,
      responding_client: client,
      responding_model: "imported-history",
      updated_at: original.updated_at || "2026-12-30T11:00:00Z",
      messages,
    };
    bump(state);
    return { status: 200, json: previewPayload(state, original, { handoff_key: handoffKey }) };
  }

  if (method === "POST" && path === "/workspaces/import/confirm") {
    const previewHandoffKey = body.handoff_key || body.handoffKey || "";
    const handoffEntry = previewHandoffKey ? state.handoffs[previewHandoffKey] : null;
    const handle = (handoffEntry && handoffEntry.original_handle) || body.original_handle || body.handle || body.id;
    const original = state.originals.find((o) => o.original_handle === handle || o.id === handle);
    if (!original) return { status: 404, json: { detail: "unknown original" } };
    if (original.eligible === false) {
      return { status: 403, json: { detail: original.reason || "original not eligible" } };
    }
    const project = state.projects[original.project];
    if (!project) return { status: 404, json: { detail: "unknown project" } };
    const client = original.client;
    const clientMeta = state.clients.find((c) => c.id === client) || CLIENTS[0];
    const source = sourceForOriginal(state, original);
    let sessionHandle = "";
    let handoffKey = "";
    let mode = original.mode;
    if (original.mode === "handoff_preview") {
      handoffKey = previewHandoffKey || originalHandoffKey(original);
      const entry = state.handoffs[handoffKey];
      if (!entry) return { status: 404, json: { detail: "This handoff is no longer available." } };
      entry.imported = true;
      entry.handoff_key = handoffKey;
      entry.original_handle = original.original_handle;
      entry.client = client;
      entry.project = original.project;
      entry.title = original.title;
      entry.source = source;
      entry.coverage = original.coverage || {};
      entry.omissions = original.omissions || [];
      entry.no_sync_notice = original.no_sync_notice || "";
      entry.responding_client = client;
      entry.responding_model = "fixture-model";
      if (!Array.isArray(entry.messages) || !entry.messages.length) entry.messages = messagesForOriginal(state, original);
      mode = "handoff_complete";
      project.setups[client] = setup({
        client,
        project: original.project,
        participant: clientMeta.participant,
        display: clientMeta.display,
        app: clientMeta.app,
        mode: "handoff_complete",
        title: original.title,
        sessionHandle: "",
        handoffKey,
        imported: true,
        source,
        coverage: original.coverage,
        omissions: original.omissions || [],
        noSyncNotice: original.no_sync_notice || "",
        preferred: false,
      });
    } else {
      sessionHandle = original.session_handle || opaque("sh1", `${original.project}/${client}/resume`);
      project.setups[client] = setup({
        client,
        project: original.project,
        participant: clientMeta.participant,
        display: clientMeta.display,
        app: original.app || clientMeta.app,
        mode: "direct_resume",
        title: original.title,
        sessionHandle,
        handoffKey: "",
        imported: false,
        source,
        coverage: original.coverage,
        omissions: original.omissions || [],
        noSyncNotice: original.no_sync_notice || "",
        preferred: false,
      });
      if (!state.messages[sessionHandle]) state.messages[sessionHandle] = messagesForOriginal(state, original);
    }
    const authorshipHandle = sessionHandle || handoffKey;
    if (!project.authorship.some((entry) => entry.session_handle === authorshipHandle)) {
      project.authorship.push({
        participant: clientMeta.participant,
        display: clientMeta.display,
        client,
        title: original.title,
        session_handle: authorshipHandle,
        replaced_at: "",
        replaced_by: "",
        source: original.mode,
        origin: original.source,
      });
    }
    state.importConfirms += 1;
    bump(state);
    return {
      status: 200,
      json: mutation(state, {
        mode,
        requires_confirmation: false,
        handoff_key: handoffKey,
        session_handle: sessionHandle,
        setup: project.setups[client],
        original_handle: original.original_handle,
        project: original.project,
        client,
      }),
    };
  }

  if (method === "POST" && path === "/workspaces/import/cancel") {
    const key = body.handoff_key || body.handoffKey || "";
    if (key) delete state.handoffs[key];
    bump(state);
    return { status: 200, json: mutation(state) };
  }

  if (method === "POST" && path === "/workspaces/unlink") {
    const project = projectFor(state, body);
    if (!project) return { status: 404, json: { detail: "unknown project" } };
    const client = body.client;
    if (!project.setups[client]) return { status: 404, json: { detail: "no setup to unlink" } };
    delete project.setups[client];
    if (client in project.preferred) project.preferred[client] = false;
    bump(state);
    return { status: 200, json: mutation(state) };
  }

  if (method === "POST" && path === "/workspaces/replace") {
    const project = projectFor(state, body);
    if (!project) return { status: 404, json: { detail: "unknown project" } };
    if (body.expected_revision && body.expected_revision !== revisionOf(state)) {
      return { status: 409, json: { detail: "stale revision" } };
    }
    const previousSetup = body.client ? project.setups[body.client] : null;
    if (
      body.expected_session_handle &&
      previousSetup &&
      previousSetup.session_handle &&
      previousSetup.session_handle !== body.expected_session_handle
    ) {
      return { status: 409, json: { detail: "stale session" } };
    }
    const client = body.client;
    if (!CLIENT_IDS.includes(client)) return { status: 404, json: { detail: "unknown client" } };
    const original = state.originals.find(
      (o) => (o.original_handle === body.original_handle || o.id === body.original_handle || o.id === body.id) && o.project === project.id && o.client === client
    );
    const previous = project.setups[client];
    if (!original && !previous) return { status: 404, json: { detail: "nothing to replace" } };
    if (original && original.eligible === false) {
      return { status: 403, json: { detail: original.reason || "original not eligible" } };
    }
    if (body.confirm !== true && original) {
      return {
        status: 200,
        json: previewPayload(state, original, {
          handoff_key: body.handoff_key || originalHandoffKey(original),
        }),
      };
    }
    const clientMeta = state.clients.find((c) => c.id === client) || CLIENTS[0];
    const title = (original && original.title) || (previous && previous.title) || "Replaced conversation";
    const mode = (original && original.mode) || (previous && previous.mode) || "direct_resume";
    const sessionHandle = opaque("sh1", `${project.id}/${client}/replace/${state.revision}`);
    const handoffKey =
      mode === "handoff_preview"
        ? body.handoff_key || opaque("hk1", project.id + "/" + client + "/replace/" + state.revision)
        : "";
    project.setups[client] = setup({
      client,
      project: project.id,
      participant: clientMeta.participant,
      display: clientMeta.display,
      app: clientMeta.app,
      mode,
      title,
      sessionHandle,
      handoffKey,
      imported: Boolean(original),
      source: mode,
      coverage: (original && original.coverage) || (previous && previous.coverage) || null,
      omissions: (original && original.omissions) || [],
      noSyncNotice: (original && original.no_sync_notice) || "",
      preferred: Boolean(previous && previous.preferred),
    });
    if (previous && previous.session_handle) {
      const entry = project.authorship.find((a) => a.client === client && a.session_handle === previous.session_handle);
      if (entry) {
        entry.replaced_at = "2026-12-30T14:00:00Z";
        entry.replaced_by = sessionHandle;
      }
    }
    project.authorship.push({
      participant: clientMeta.participant,
      display: clientMeta.display,
      client,
      title,
      session_handle: sessionHandle,
      replaced_at: "",
      replaced_by: "",
      source: mode,
      origin: (original && original.source) || "replace",
    });
    bump(state);
    return { status: 200, json: mutation(state, { setup: project.setups[client] }) };
  }

  if (method === "POST" && path === "/workspaces/share/preview") {
    const project = projectFor(state, body);
    if (!project) return { status: 404, json: { detail: "unknown project" } };
    const position = String(body.position || "").trim().toLowerCase();
    if (position && !["agree", "amend", "object", "uncertain"].includes(position)) {
      return { status: 400, json: { detail: "unknown share stance", error: "invalid_position" } };
    }
    state.share.previews += 1;
    const requested = Array.isArray(body.recipients)
      ? body.recipients.map((value) => String(value || "").trim()).filter(Boolean).slice(0, 6)
      : [];
    const recipients = requested.length ? requested : ["analyst-one"];
    const recipientRoles = recipients.map((recipient) => {
      const clientMeta = state.clients.find((client) => client.participant === recipient) || null;
      return {
        recipient,
        role: clientMeta ? clientMeta.id : "participant",
        label: clientMeta ? clientMeta.label : recipient,
        display: clientMeta ? clientMeta.display : recipient,
      };
    });
    const shareKey = opaque("sk1", project.id + "/" + (body.client || "opencode") + "/share/" + state.revision);
    const pending = {
      share_key: shareKey,
      project: project.id,
      client: body.client || "",
      finding: body.finding || "",
      finding_id: body.finding_id || HANDLES.alphaDecision,
      title: body.title || "Shared finding",
      recipients,
      recipient_roles: recipientRoles,
      position,
      model: String(body.model || "").trim(),
      sender_role: String(body.sender_role || "").trim(),
      app: String(body.app || "").trim(),
    };
    state.share.pending[shareKey] = pending;
    return {
      status: 200,
      json: {
        ok: true,
        revision: revisionOf(state),
        share_key: shareKey,
        consent_required: true,
        standing_subscription: false,
        one_time: true,
        finding: pending.finding,
        project: project.id,
        client: pending.client,
        position: pending.position,
        recipients,
        recipient_roles: recipientRoles,
        preview: {
          ...pending,
          max_recipients: 6,
          consent_required: true,
          one_time: true,
        },
      },
    };
  }

  if (method === "POST" && path === "/workspaces/share/confirm") {
    const project = projectFor(state, body);
    if (!project) return { status: 404, json: { detail: "unknown project" } };
    if (body.consent !== true) {
      return { status: 400, json: { detail: "explicit consent required" } };
    }
    state.share.confirms += 1;
    const shareKey = body.share_key || body.shareKey || "";
    const pending = shareKey && state.share.pending[shareKey] ? state.share.pending[shareKey] : null;
    const deliveryKey = shareKey || (pending && pending.finding_id) || body.finding_id || body.title || "finding";
    const already = state.share.deliveries.find((d) => d.key === deliveryKey);
    if (already) state.share.duplicateConfirms += 1;
    let delivery = already || null;
    if (!delivery) {
      const recipients = pending
        ? pending.recipients
        : Array.isArray(body.recipients)
          ? body.recipients.map((value) => String(value || "").trim()).filter(Boolean).slice(0, 6)
          : [];
      const recipientRoles = pending
        ? pending.recipient_roles
        : recipients.map((recipient) => {
            const clientMeta = state.clients.find((client) => client.participant === recipient) || null;
            return {
              recipient,
              role: clientMeta ? clientMeta.id : "participant",
              label: clientMeta ? clientMeta.label : recipient,
              display: clientMeta ? clientMeta.display : recipient,
            };
          });
      const projectId = (pending && pending.project) || project.id;
      const deliveryProject = state.projects[projectId] || project;
      const invitedTo = recipients.slice();
      const statuses = shareRecipientStatuses(state, deliveryProject, invitedTo);
      const deliveredTo = statuses.filter((row) => row.delivered).map((row) => row.recipient);
      delivery = {
        key: deliveryKey,
        project: projectId,
        client: (pending && pending.client) || body.client || "",
        finding: (pending && pending.finding) || body.finding || "",
        finding_id: (pending && pending.finding_id) || body.finding_id || "",
        recipients,
        recipient_roles: recipientRoles,
        position: (pending && pending.position) || "",
        published: true,
        invited_to: invitedTo,
        delivered_to: deliveredTo,
        answered_by: [],
        topic_id: opaque("tp1", deliveryKey + "/share/topic"),
        round_key: `${deliveryKey}-round`,
        recipient_statuses: statuses,
        one_time: true,
        standing_subscription: false,
        consent: true,
      };
      state.share.deliveries.push(delivery);
      state.share.notifications.push({
        key: deliveryKey,
        project: delivery.project,
        recipients: delivery.recipients.slice(),
      });
    }
    return {
      status: 200,
      json: mutation(state, {
        shared: true,
        duplicate: Boolean(already),
        one_time: true,
        standing_subscription: false,
        share_key: shareKey,
        published: delivery.published,
        recipients: delivery.recipients.slice(),
        invited_to: delivery.invited_to.slice(),
        delivered_to: delivery.delivered_to.slice(),
        answered_by: delivery.answered_by.slice(),
        delivered: delivery.delivered_to.length,
        topic_id: delivery.topic_id,
        round_key: delivery.round_key,
        recipient_statuses: delivery.recipient_statuses.map((row) => ({ ...row })),
        idempotent_replay: Boolean(already),
        delivery,
      }),
    };
  }

  if (method === "GET" && path.startsWith("/workspaces/share/")) {
    const shareKey = decodeURIComponent(path.slice("/workspaces/share/".length));
    const delivery = state.share.deliveries.find((entry) => entry.key === shareKey) || null;
    if (!delivery) {
      const pending = state.share.pending[shareKey];
      if (!pending) {
        return { status: 404, json: { detail: "This share preview is no longer available." } };
      }
      return {
        status: 200,
        json: {
          ok: true,
          share_key: shareKey,
          shared: false,
          published: false,
          recipients: pending.recipients.slice(),
          invited_to: [],
          delivered_to: [],
          answered_by: [],
          recipient_statuses: [],
          topic_id: pending.topic_id || "",
          round_key: "",
          capture_revision: "",
          standing_subscription: false,
          revision: revisionOf(state),
          readback_available: false,
          readback_reason: "share_not_confirmed",
        },
      };
    }
    state.share.readbacks += 1;
    const statuses = delivery.recipient_statuses.map((row) => ({ ...row }));
    for (const row of statuses) {
      if (row.delivered && !row.answered) {
        row.answered = true;
        row.status = "answered";
        row.reply_summary = `Independent reply from ${row.recipient}.`;
        row.reason = "";
        row.error = "";
        break;
      }
    }
    delivery.recipient_statuses = statuses;
    delivery.delivered_to = statuses.filter((row) => row.delivered).map((row) => row.recipient);
    delivery.answered_by = statuses.filter((row) => row.answered).map((row) => row.recipient);
    return {
      status: 200,
      json: {
        ok: true,
        share_key: shareKey,
        shared: true,
        published: delivery.published,
        recipients: delivery.recipients.slice(),
        invited_to: delivery.invited_to.slice(),
        delivered_to: delivery.delivered_to.slice(),
        answered_by: delivery.answered_by.slice(),
        delivered: delivery.delivered_to.length,
        recipient_statuses: statuses,
        topic_id: delivery.topic_id,
        round_key: delivery.round_key,
        capture_revision: "",
        idempotent_replay: false,
        standing_subscription: false,
        revision: revisionOf(state),
        readback_available: true,
        readback_reason: "",
      },
    };
  }

  if (method === "POST" && path === "/workspaces/originals/scan") {
    bump(state);
    return {
      status: 200,
      json: mutation(state, {
        available: true,
        reason: "",
        message: "",
        originals: originalsFor(state, state.selectedProject, body.client || ""),
      }),
    };
  }

  if (method === "GET" && path === "/overview") {
    const selectedTopics = Object.values(state.topics).filter((t) => t.project === state.selectedProject);
    const selectedProject = state.projects[state.selectedProject];
    const homes = selectedProject
      ? [
          {
            id: `home-${state.selectedProject}`,
            title: `${selectedProject.label} strategy`,
            state: "ready",
            available: true,
            stale: false,
            current_focus: "",
            evidence_backed_direction: "",
            linked_topics: selectedTopics.map((t) => ({ id: t.id, title: t.title, status: t.status })),
          },
        ]
      : [];
    return {
      status: 200,
      json: {
        ok: true,
        available: true,
        reason: "",
        observed_at: "2026-12-30T12:00:00Z",
        homes,
        participants: [],
        collaborators: [],
        revision: revisionOf(state),
        selected_project: state.selectedProject,
        discussions: state.discussions.filter((d) => d.project === state.selectedProject),
        artifacts: state.artifacts.filter((a) => a.project === state.selectedProject),
        decisions: state.topics[HANDLES.alphaTopic] ? state.topics[HANDLES.alphaTopic].decisions : [],
        topics: selectedTopics,
      },
    };
  }

  if (method === "GET" && path === "/index") {
    return {
      status: 200,
      json: {
        ok: true,
        available: true,
        reason: "",
        observed_at: "2026-12-30T12:00:00Z",
        entries: state.indexEntries || [],
        warnings: [],
        revision: revisionOf(state),
        discussions: state.discussions,
        artifacts: state.artifacts,
        topics: Object.values(state.topics),
      },
    };
  }

  if (method === "GET" && path.startsWith("/topics/")) {
    const id = decodeURIComponent(path.slice("/topics/".length));
    const topic = state.topics[id];
    if (!topic) return { status: 404, json: { detail: "unknown topic" } };
    const sinceRaw = query.get("since");
    const since = sinceRaw != null && /^\d+$/.test(sinceRaw) ? Number(sinceRaw) : null;
    const syntheses = Array.isArray(topic.syntheses) ? topic.syntheses : [];
    const captures = Array.isArray(topic.captures) ? topic.captures : [];
    const revision = topic.revision != null ? topic.revision : state.revision;
    const sinceSyntheses = since != null
      ? syntheses.filter((entry) => Number(entry.comment_revision ?? entry.revision ?? 0) > since)
      : [];
    const sinceCaptures = since != null
      ? captures.filter((entry) => Number(entry.comment_revision ?? entry.revision ?? 0) > since)
      : [];
    const sinceRevisions = since != null
      ? (topic.revisions_since || []).filter((entry) => Number(entry.revision ?? 0) > since).map((entry) => entry.text)
      : (topic.revisions_since || []).map((entry) => entry.text);
    const lateCorrections = topic.late_corrections || [];
    const forum = {
      available: true,
      reason: "",
      observed_at: topic.observed_at || topic.updated_at || "2026-12-30T12:00:00Z",
      schema: "strategy-forum-projection-v1",
      topic_id: id,
      title: topic.title,
      status: topic.status,
      checkpoint: since,
      explicit_checkpoint: since,
      original_question: topic.original_question || "",
      current_synthesis: topic.synthesis || null,
      through_revision: revision,
      revisions_since_checkpoint: sinceRevisions,
      captures_since_checkpoint: sinceCaptures,
      syntheses_since_checkpoint: sinceSyntheses,
      dissent: topic.forum_dissent || [],
      calls_for_evidence: topic.calls_for_evidence || [],
      late_corrections: lateCorrections,
      post_synthesis_changes: topic.post_synthesis_changes === true || lateCorrections.length > 0,
      replies: topic.replies || [],
      captures: [],
      synthesis: topic.synthesis || null,
      syntheses: [],
      ...(topic.forum || {}),
    };
    return {
      status: 200,
      json: {
        ok: true,
        available: topic.available !== false,
        reason: topic.reason || "",
        observed_at: topic.observed_at || topic.updated_at || "2026-12-30T12:00:00Z",
        issue_id: id,
        title: topic.title,
        alias: topic.alias || "",
        domain: topic.project,
        status: topic.status,
        revision,
        since_revision: since,
        forum,
        revision_id: revisionOf(state),
        topic,
        synthesis: topic.synthesis || null,
        current_synthesis: topic.synthesis || null,
        syntheses,
        captures,
        evidence: topic.evidence || [],
        decisions: topic.decisions || [],
        version_history: topic.version_history || [],
        homes: topic.homes || [
          {
            id: `home-${topic.project}`,
            title: `${state.projects[topic.project]?.label || topic.project} strategy`,
            domain: topic.project,
            status: "ready",
          },
        ],
        participants: topic.participants || [],
        rounds: topic.rounds || [],
        open_questions: topic.open_questions || [],
        uncertainties: topic.uncertainties || [],
        implications: topic.implications || [],
      },
    };
  }

  if (method === "GET" && path.startsWith("/handoffs/")) {
    const rest = path.slice("/handoffs/".length);
    const slash = rest.indexOf("/");
    const key = decodeURIComponent(slash === -1 ? rest : rest.slice(0, slash));
    const action = slash === -1 ? "" : rest.slice(slash + 1);
    if (Array.isArray(state.deniedTargets) && state.deniedTargets.includes(key)) {
      return { status: 403, json: { detail: "Target is mismatched or revoked for this project." } };
    }
    const handoff = state.handoffs[key];
    if (!handoff) return { status: 404, json: { detail: "unknown handoff" } };
    if (action === "events") {
      const payload = handoffSnapshotPayload(state, key, handoff, null, state.agySseExtra[key] || []);
      return {
        status: 200,
        headers: { "content-type": "text/event-stream", "cache-control": "no-cache" },
        raw: "retry: 60000\n\nevent: snapshot\ndata: " + JSON.stringify(payload) + "\n\n",
      };
    }
    if (action === "snapshot") {
      return {
        status: 200,
        json: handoffSnapshotPayload(state, key, handoff, query),
      };
    }
    if (action === "prompt") {
      return { status: 200, json: { ok: true, revision: revisionOf(state), handoff_key: key, prompt: handoff.prompt || "Continue this conversation in the paired client." } };
    }
    return { status: 404, json: { detail: "unknown handoff action" } };
  }

  if (method === "POST" && path === "/handoffs/preview") {
    const original = state.originals.find(
      (o) => o.original_handle === body.original_handle || o.id === body.original_handle
    );
    let key = body.handoff_key || body.handoffKey || "";
    if (!key && original) key = originalHandoffKey(original);
    let handoff = state.handoffs[key];
    if (!handoff && original) {
      const clientMeta = state.clients.find((c) => c.id === original.client) || CLIENTS[0];
      handoff = {
        kind: "strategy",
        available: true,
        reason: "",
        state: "ready",
        handoff_key: key,
        original_handle: original.original_handle,
        client: original.client,
        project: original.project,
        title: original.title,
        app: original.app || clientMeta.app,
        destination: {
          harness: original.client === "agy" ? "agy-acp" : "opencode",
          scope: "isolated-strategy",
          label: "Imported",
          imported: true,
        },
        source: sourceForOriginal(state, original),
        coverage: original.coverage || {},
        omissions: original.omissions || [],
        no_sync_notice: original.no_sync_notice || "",
        imported: false,
        responding_client: original.client,
        responding_model: "imported-history",
        updated_at: original.updated_at || "2026-12-30T11:00:00Z",
        messages: messagesForOriginal(state, original),
      };
      state.handoffs[key] = handoff;
    }
    if (!handoff) return { status: 404, json: { detail: "unknown handoff" } };
    return {
      status: 200,
      json: {
        ok: true,
        revision: revisionOf(state),
        mode: handoff.source && handoff.source.original_handle ? "handoff_preview" : "handoff_preview",
        requires_confirmation: true,
        handoff_key: key,
        original_handle: handoff.original_handle || "",
        client: handoff.client,
        project: handoff.project,
        title: handoff.title,
        source: handoff.source && typeof handoff.source === "object" ? handoff.source : {},
        destination: handoff.destination || {},
        coverage: handoff.coverage || {},
        omissions: handoff.omissions || [],
        no_sync_notice: handoff.no_sync_notice || "",
        messages: handoff.messages || [],
        preview: {
          handoff_key: key,
          client: handoff.client,
          project: handoff.project,
          title: handoff.title,
          source: handoff.source,
          coverage: handoff.coverage,
          omissions: handoff.omissions,
          no_sync_notice: handoff.no_sync_notice,
          messages: handoff.messages || [],
        },
        handoff,
      },
    };
  }

  if (method === "POST" && path === "/handoffs/confirm") {
    const key = body.handoff_key || body.handoffKey;
    const handoff = state.handoffs[key];
    if (!handoff) return { status: 404, json: { detail: "unknown handoff" } };
    const project = state.projects[handoff.project];
    const clientMeta = state.clients.find((c) => c.id === handoff.client) || CLIENTS[0];
    handoff.imported = true;
    handoff.handoff_key = key;
    if (!handoff.source || typeof handoff.source !== "object") {
      const original = state.originals.find((o) => o.original_handle === handoff.original_handle);
      handoff.source = original ? sourceForOriginal(state, original) : { app: clientMeta.app, host: "fixture-host" };
    }
    project.setups[handoff.client] = setup({
      client: handoff.client,
      project: handoff.project,
      participant: clientMeta.participant,
      display: clientMeta.display,
      app: clientMeta.app,
      mode: "handoff_complete",
      title: handoff.title,
      sessionHandle: "",
      handoffKey: key,
      imported: true,
      source: handoff.source,
      coverage: handoff.coverage,
      omissions: handoff.omissions,
      noSyncNotice: handoff.no_sync_notice,
      preferred: false,
    });
    bump(state);
    return {
      status: 200,
      json: mutation(state, {
        mode: "handoff_complete",
        requires_confirmation: false,
        setup: project.setups[handoff.client],
        handoff_key: key,
        session_handle: "",
      }),
    };
  }

  if (method === "POST" && path.startsWith("/handoffs/")) {
    const rest = path.slice("/handoffs/".length);
    const slash = rest.indexOf("/");
    const key = decodeURIComponent(slash === -1 ? rest : rest.slice(0, slash));
    const action = slash === -1 ? "" : rest.slice(slash + 1);
    if (Array.isArray(state.deniedTargets) && state.deniedTargets.includes(key)) {
      return { status: 403, json: { detail: "Target is mismatched or revoked for this project." } };
    }
    const handoff = state.handoffs[key];
    if (!handoff) return { status: 404, json: { detail: "unknown handoff" } };
    if (action === "prompt") {
      const keyIdem = body.idempotency_key || body.idempotencyKey || "";
      const existing = state.promptCalls.find(
        (call) => keyIdem && call.idempotency_key === keyIdem && call.handoff_key === key
      );
      if (existing) {
        return {
          status: 200,
          json: mutation(state, {
            duplicate: true,
            handoff_key: key,
            message: existing.message,
            messages: handoff.messages || [],
          }),
        };
      }
      const text = body.text || body.prompt || body.message || "";
      const clientMeta = state.clients.find((c) => c.id === handoff.client) || CLIENTS[0];
      const userMessage = message(
        opaque("msg1", key + "/prompt/" + state.counters.message++),
        "user",
        clientMeta.display,
        "[source: strategy]\n" + text,
        { participant: clientMeta.participant, display: clientMeta.display, client: handoff.client, created_at: "2026-12-30T15:00:00Z" }
      );
      const replyMessage = message(
        opaque("msg1", key + "/reply/" + state.counters.message++),
        "assistant",
        clientMeta.app,
        "Acknowledged: " + text,
        { client: handoff.client, model: "fixture-model", created_at: "2026-12-30T15:00:01Z" }
      );
      if (!Array.isArray(handoff.messages)) handoff.messages = [];
      handoff.messages.push(userMessage);
      const appendSessionMessage = (msg) => {
        const match = setupForHandle(state, key);
        if (!match) return;
        const sh = match.setup.session_handle;
        if (sh && state.messages[sh] !== handoff.messages) {
          if (!state.messages[sh]) state.messages[sh] = [];
          state.messages[sh].push(msg);
        }
      };
      appendSessionMessage(userMessage);
      const delayed = Boolean(state.agyDelayedReply) && handoff.client === "agy";
      if (delayed) {
        handoff.state = "working";
      } else {
        handoff.messages.push(replyMessage);
        appendSessionMessage(replyMessage);
      }
      state.promptCalls.push({
        handle: key,
        handoff_key: key,
        client: handoff.client,
        project: handoff.project,
        idempotency_key: keyIdem,
        prompt: text,
        message: userMessage,
        at: "2026-12-30T15:00:00Z",
      });
      bump(state);
      if (delayed) {
        setTimeout(() => {
          if (!Array.isArray(handoff.messages)) handoff.messages = [];
          handoff.messages.push(replyMessage);
          appendSessionMessage(replyMessage);
          handoff.state = "idle";
          bump(state);
        }, 2600);
        return {
          status: 200,
          json: mutation(state, {
            handoff_key: key,
            message: userMessage,
            messages: handoff.messages,
            idempotency_key: keyIdem,
          }),
        };
      }
      return {
        status: 200,
        json: mutation(state, {
          handoff_key: key,
          message: userMessage,
          reply: replyMessage,
          messages: handoff.messages,
          idempotency_key: keyIdem,
        }),
      };
    }
    return { status: 404, json: { detail: "unknown handoff action" } };
  }

  if (path.startsWith("/sessions/")) {
    const rest = path.slice("/sessions/".length);
    const slash = rest.indexOf("/");
    const handle = decodeURIComponent(slash === -1 ? rest : rest.slice(0, slash));
    const action = slash === -1 ? "" : rest.slice(slash + 1);
    if (Array.isArray(state.deniedTargets) && state.deniedTargets.includes(handle)) {
      return { status: 403, json: { detail: "Target is mismatched or revoked for this project." } };
    }
    const match = setupForHandle(state, handle);
    const session = state.messages[handle];

    if (method === "GET" && action === "") {
      if (!session && !match) return { status: 404, json: { detail: "unknown session" } };
      return {
        status: 200,
        json: {
          ok: true,
          revision: revisionOf(state),
          session_id: handle,
          session_handle: handle,
          title: match ? match.setup.title : "",
          server: "local",
          cwd: "",
          state: "idle",
          messages: session || [],
          transcript: session || [],
          permissions: [],
          setup: match ? match.setup : null,
        },
      };
    }

    if (method === "GET" && action === "messages") {
      if (!session && !match) return { status: 404, json: { detail: "unknown session" } };
      return {
        status: 200,
        json: {
          ok: true,
          revision: revisionOf(state),
          session_handle: handle,
          messages: session || [],
          transcript: session || [],
          setup: match ? match.setup : null,
        },
      };
    }

    if (method === "GET" && action === "assets") {
      if (!session && !match) return { status: 404, json: { detail: "unknown session" } };
      return { status: 200, json: { ok: true, revision: revisionOf(state), session_handle: handle, assets: [], items: [] } };
    }

    if (method === "GET" && action.startsWith("permission/")) {
      return { status: 200, json: { ok: true, revision: revisionOf(state), id: action.slice("permission/".length), status: "pending" } };
    }

    if (method === "GET" && action === "events") {
      return {
        status: 200,
        headers: { "content-type": "text/event-stream", "cache-control": "no-cache" },
        raw: 'retry: 60000\n\nevent: ready\ndata: {"ok":true}\n\n',
      };
    }

    if (method === "POST" && action === "prompt") {
      if (!match) return { status: 404, json: { detail: "unknown session" } };
      const key = body.idempotency_key || body.idempotencyKey || "";
      const existing = state.promptCalls.find((call) => key && call.idempotency_key === key && call.handle === handle);
      if (existing) {
        return {
          status: 200,
          json: mutation(state, {
            duplicate: true,
            session_handle: handle,
            message: existing.message,
            messages: state.messages[handle] || [],
          }),
        };
      }
      const text = body.prompt || body.text || body.message || "";
      const clientMeta = state.clients.find((c) => c.id === match.client) || CLIENTS[0];
      const userMessage = message(
        opaque("msg1", `${handle}/prompt/${state.counters.message++}`),
        "user",
        clientMeta.display,
        text,
        { participant: clientMeta.participant, display: clientMeta.display, client: match.client, created_at: "2026-12-30T15:00:00Z" }
      );
      const replyMessage = message(
        opaque("msg1", `${handle}/reply/${state.counters.message++}`),
        "assistant",
        clientMeta.app,
        `Acknowledged: ${text}`,
        { client: match.client, model: "fixture-model", created_at: "2026-12-30T15:00:01Z" }
      );
      if (!state.messages[handle]) state.messages[handle] = [];
      state.messages[handle].push(userMessage, replyMessage);
      const call = { handle, client: match.client, project: match.project.id, idempotency_key: key, prompt: text, message: userMessage, at: "2026-12-30T15:00:00Z" };
      state.promptCalls.push(call);
      bump(state);
      return {
        status: 200,
        json: mutation(state, {
          session_handle: handle,
          message: userMessage,
          reply: replyMessage,
          messages: state.messages[handle],
          idempotency_key: key,
        }),
      };
    }

    if (method === "POST" && action === "abort") {
      if (!match) return { status: 404, json: { detail: "unknown session" } };
      return { status: 200, json: mutation(state, { aborted: true, session_handle: handle }) };
    }
  }

  state.unknownCalls.push({ method, path: pathname, url: pathname });
  return { status: 404, json: { detail: "unhandled strategy endpoint: " + method + " " + path } };
}

function parseBody(route) {
  try {
    const buffer = route.request().postDataBuffer();
    if (!buffer) return {};
    const text = buffer.toString("utf8");
    if (!text) return {};
    return JSON.parse(text);
  } catch {
    return {};
  }
}

export async function installPairedStrategyRoutes(page, state, options = {}) {
  const unknown = state.unknownCalls;
  const origin = options.origin || "";

  if (typeof page.on === "function") {
    page.on("request", (req) => {
      try {
        const url = new URL(req.url());
        state.allRequests.push({ method: req.method(), url: req.url(), path: url.pathname });
      } catch {
        state.allRequests.push({ method: req.method(), url: req.url(), path: "" });
      }
    });
  }

  await page.route("**/api/**", async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    if (url.pathname === "/api/health") {
      await route.continue();
      return;
    }
    if (url.pathname.startsWith("/api/strategy/")) {
      unknown.push({ method: req.method(), path: url.pathname, url: req.url() });
      await route.fulfill({ status: 404, contentType: "application/json", body: JSON.stringify({ detail: "unknown fixture api" }) });
      return;
    }
    await route.fallback();
  });

  await page.route("**/api/auth/challenge", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ challenge_id: "fixture-challenge", demo_bypass: true }),
    });
  });

  await page.route("**/api/artifacts**", async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    if (url.pathname === "/api/artifacts" || url.pathname === "/api/artifacts/") {
      const repo = (url.searchParams.get("repo") || "").trim();
      const artifacts = repo ? state.artifacts.filter((item) => item.repo === repo) : state.artifacts;
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ ok: true, artifacts }),
      });
      return;
    }
    const fileMatch = url.pathname.match(/^\/api\/artifacts\/([^/]+)\/files\/([^/]+)$/);
    if (fileMatch && req.method() === "GET") {
      const id = decodeURIComponent(fileMatch[1]);
      const name = decodeURIComponent(fileMatch[2]);
      const artifact = state.artifacts.find((item) => item.id === id);
      const file = artifact && Array.isArray(artifact.files) ? artifact.files.find((item) => item.name === name) : null;
      if (artifact && file) {
        await route.fulfill({
          status: 200,
          contentType: file.mime || "text/plain",
          body: ARTIFACT_TEXT,
        });
        return;
      }
      unknown.push({ method: req.method(), path: url.pathname, url: req.url() });
      await route.fulfill({ status: 404, contentType: "application/json", body: JSON.stringify({ detail: "unknown artifact file" }) });
      return;
    }
    const id = decodeURIComponent(url.pathname.replace(/^\/api\/artifacts\/?/, ""));
    const artifact = state.artifacts.find((item) => item.id === id);
    if (artifact) {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ ok: true, artifact, ...artifact }),
      });
      return;
    }
    unknown.push({ method: req.method(), path: url.pathname, url: req.url() });
    await route.fulfill({ status: 404, contentType: "application/json", body: JSON.stringify({ detail: "unknown artifact" }) });
  });

  await page.route("**/api/workspaces**", async (route) => {
    const req = route.request();
    if (req.method() !== "GET") {
      await route.continue();
      return;
    }
    const response = await route.fetch();
    let payload = {};
    try {
      payload = await response.json();
    } catch {
      payload = {};
    }
    if (payload && typeof payload === "object") {
      payload.strategy_sessions = snapshotFor(state);
    }
    await route.fulfill({
      status: response.status(),
      headers: response.headers(),
      contentType: "application/json",
      body: JSON.stringify(payload),
    });
  });

  await page.route("**/api/strategy/**", async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    const method = req.method();
    const pathname = url.pathname;
    const body = method === "GET" || method === "HEAD" ? {} : parseBody(route);
    const delayMs = takeDelay(state, method, pathname);
    const result = handleStrategyRequest(state, { method, pathname, body, query: url.searchParams });
    if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
    const headers = { "content-type": "application/json", ...(result.headers || {}) };
    if (result.raw !== undefined) {
      await route.fulfill({ status: result.status, headers, body: result.raw });
      return;
    }
    await route.fulfill({ status: result.status, headers, body: JSON.stringify(result.json) });
  });
}
