// Synthetic fixture state and Playwright route handlers for the paired strategy e2e gate.

const HEX = "0123456789abcdef";

function hexFor(label, length = 24) {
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
];

export const RAW_CANARIES = [
  "RAW-NATIVE-ID-7f3a9c",
  "/Users/private/raw-session.json",
  "raw-host.internal",
];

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
  gammaOpencodeOriginal: opaque("agh1", "gamma/opencode/original"),
  betaAgyOriginal: opaque("agh1", "beta/agy/original"),
  alphaArtifact: opaque("art1", "alpha/artifact"),
  alphaArtifactV2: opaque("art1", "alpha/artifact/v2"),
  alphaTopic: opaque("top1", "alpha/topic"),
  betaTopic: opaque("top1", "beta/topic"),
  alphaDecision: opaque("dec1", "alpha/decision"),
  alphaProposal: opaque("prop1", "alpha/proposal"),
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
    destination: "local",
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
    source: source || mode,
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
    share: { previews: 0, confirms: 0, deliveries: [] },
    requests: [],
    unknownCalls: [],
    faults: [],
    promptCalls: [],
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
        source: "direct_resume",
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
        source: "handoff_preview",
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
        source: "direct_resume",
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
        source: "native_only",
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
        source: "handoff_preview",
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
        source: "direct_resume",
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

  state.handoffs[HANDLES.alphaAgyHandoff] = {
    handoff_key: HANDLES.alphaAgyHandoff,
    client: "agy",
    project: "domain-alpha",
    title: "Alpha review",
    source: "handoff_preview",
    coverage: { messages: 3, artifacts: 1 },
    omissions: ["tool_calls"],
    no_sync_notice: "Summary only for older turns.",
    messages: state.messages[HANDLES.alphaAgy],
  };
  state.handoffs[HANDLES.gammaOpencodeHandoff] = {
    handoff_key: HANDLES.gammaOpencodeHandoff,
    client: "opencode",
    project: "domain-gamma",
    title: "Gamma exploration",
    source: "handoff_preview",
    coverage: { messages: 2, artifacts: 0 },
    omissions: ["attachments"],
    no_sync_notice: "Older turns omitted.",
    messages: state.messages[HANDLES.gammaOpencode],
  };

  state.originals = [
    {
      id: HANDLES.gammaOpencodeOriginal,
      original_handle: HANDLES.gammaOpencodeOriginal,
      client: "opencode",
      project: "domain-gamma",
      title: "Gamma desktop original",
      app: "Desktop App",
      mode: "direct_resume",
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

  state.artifacts = [
    {
      id: HANDLES.alphaArtifact,
      title: "Alpha architecture map",
      kind: "document",
      project: "domain-alpha",
      version: 2,
      status: "ready",
      updated_at: "2026-12-30T12:00:00Z",
      versions: [
        { id: HANDLES.alphaArtifactV2, version: 2, created_at: "2026-12-30T12:00:00Z" },
        { id: HANDLES.alphaArtifact, version: 1, created_at: "2026-12-29T12:00:00Z" },
      ],
    },
  ];

  state.topics = {
    [HANDLES.alphaTopic]: {
      id: HANDLES.alphaTopic,
      project: "domain-alpha",
      title: "Alpha architecture discussion",
      status: "open",
      updated_at: "2026-12-30T12:00:00Z",
      replies: [
        { id: opaque("rep1", "alpha/reply/1"), author: "Analyst One", role: "participant", text: "Initial architecture note.", covered: true, correction: false, created_at: "2026-12-30T10:00:00Z" },
        { id: opaque("rep1", "alpha/reply/2"), author: "Analyst Two", role: "participant", text: "Correction to the architecture note.", covered: false, correction: true, created_at: "2026-12-30T10:30:00Z" },
      ],
      decisions: [
        { id: HANDLES.alphaDecision, kind: "accepted", title: "Accept Alpha architecture", status: "accepted", created_at: "2026-12-30T11:00:00Z" },
        { id: HANDLES.alphaProposal, kind: "proposal", title: "Propose Alpha fallback", status: "proposed", created_at: "2026-12-30T11:30:00Z" },
      ],
    },
    [HANDLES.betaTopic]: {
      id: HANDLES.betaTopic,
      project: "domain-beta",
      title: "Beta working notes discussion",
      status: "open",
      updated_at: "2026-12-30T11:00:00Z",
      replies: [],
      decisions: [],
    },
  };

  state.discussions = [
    { id: HANDLES.alphaTopic, project: "domain-alpha", title: "Alpha architecture discussion", updated_at: "2026-12-30T12:00:00Z", status: "open" },
    { id: HANDLES.betaTopic, project: "domain-beta", title: "Beta working notes discussion", updated_at: "2026-12-30T11:00:00Z", status: "open" },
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

function originalsFor(state, projectId, client) {
  return state.originals.filter((o) => {
    if (projectId && o.project !== projectId) return false;
    if (client && o.client !== client) return false;
    return true;
  });
}

function mutation(state, extra = {}) {
  return {
    ok: true,
    revision: revisionOf(state),
    strategy_sessions: snapshotFor(state),
    ...extra,
  };
}

function previewPayload(state, original, extra = {}) {
  return {
    ok: true,
    revision: revisionOf(state),
    preview: {
      original_handle: original.original_handle,
      client: original.client,
      project: original.project,
      title: original.title,
      app: original.app,
      mode: original.mode,
      source: original.source,
      coverage: original.coverage,
      omissions: original.omissions || [],
      no_sync_notice: original.no_sync_notice || "",
      eligible: original.eligible !== false,
      reason: original.reason || "",
      messages: state.messages[original.original_handle] || [
        message(`m-preview-${original.original_handle.slice(-4)}`, "user", "Analyst One", "Imported prior prompt.", { imported: true, source: original.mode }),
        message(`m-preview-reply-${original.original_handle.slice(-4)}`, "assistant", original.app, "Imported prior reply.", { client: original.client, model: "imported-history", imported: true, source: original.mode }),
      ],
    },
    original: {
      ...original,
      messages: state.messages[original.original_handle] || [],
    },
    ...extra,
  };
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
      json: { ok: true, revision: revisionOf(state), originals: originalsFor(state, projectId, client) },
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
    return { status: 200, json: previewPayload(state, original) };
  }

  if (method === "POST" && path === "/workspaces/import/confirm") {
    const handle = body.original_handle || body.handle || body.id;
    const original = state.originals.find((o) => o.original_handle === handle || o.id === handle);
    if (!original) return { status: 404, json: { detail: "unknown original" } };
    if (original.eligible === false) {
      return { status: 403, json: { detail: original.reason || "original not eligible" } };
    }
    const project = state.projects[original.project];
    const client = original.client;
    const clientMeta = state.clients.find((c) => c.id === client) || CLIENTS[0];
    const sessionHandle = opaque("sh1", `${original.project}/${client}/imported`);
    const handoffKey = original.mode === "handoff_preview" ? opaque("hk1", `${original.project}/${client}/imported`) : "";
    project.setups[client] = setup({
      client,
      project: original.project,
      participant: clientMeta.participant,
      display: clientMeta.display,
      app: clientMeta.app,
      mode: original.mode,
      title: original.title,
      sessionHandle,
      handoffKey,
      imported: true,
      source: original.mode,
      coverage: original.coverage,
      omissions: original.omissions || [],
      noSyncNotice: original.no_sync_notice || "",
      preferred: false,
    });
    state.messages[sessionHandle] = [
      message(opaque("msg1", `${sessionHandle}/1`), "user", clientMeta.display, "Imported prior prompt.", {
        participant: clientMeta.participant,
        display: clientMeta.display,
        client,
        imported: true,
        source: original.mode,
      }),
      message(opaque("msg1", `${sessionHandle}/2`), "assistant", clientMeta.app, "Imported prior reply.", {
        client,
        model: "imported-history",
        imported: true,
        source: original.mode,
      }),
    ];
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
    state.importConfirms += 1;
    bump(state);
    return { status: 200, json: mutation(state, { setup: project.setups[client], session_handle: sessionHandle }) };
  }

  if (method === "POST" && path === "/workspaces/import/cancel") {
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
    const clientMeta = state.clients.find((c) => c.id === client) || CLIENTS[0];
    const title = (original && original.title) || (previous && previous.title) || "Replaced conversation";
    const mode = (original && original.mode) || (previous && previous.mode) || "direct_resume";
    const sessionHandle = opaque("sh1", `${project.id}/${client}/replace/${state.revision}`);
    const handoffKey = mode === "handoff_preview" ? opaque("hk1", `${project.id}/${client}/replace/${state.revision}`) : "";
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
    state.share.previews += 1;
    const recipients = [
      { id: "role-owner", role: "owner", label: "Owner", participant: "analyst-one", display: "Analyst One" },
      { id: "role-reviewer", role: "reviewer", label: "Reviewer", participant: "analyst-two", display: "Analyst Two" },
      { id: "role-observer", role: "observer", label: "Observer", participant: "analyst-three", display: "Analyst Three" },
    ];
    return {
      status: 200,
      json: {
        ok: true,
        revision: revisionOf(state),
        preview: {
          finding_id: body.finding_id || HANDLES.alphaDecision,
          title: body.title || "Shared finding",
          project: project.id,
          recipients,
          max_recipients: 6,
          consent_required: true,
          one_time: true,
        },
        recipients,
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
    const deliveryKey = body.finding_id || body.title || "finding";
    const already = state.share.deliveries.find((d) => d.key === deliveryKey);
    if (!already) {
      state.share.deliveries.push({
        key: deliveryKey,
        project: project.id,
        recipients: Array.isArray(body.recipients) ? body.recipients.slice(0, 6) : [],
        one_time: true,
      });
    }
    return {
      status: 200,
      json: mutation(state, {
        shared: true,
        duplicate: Boolean(already),
        one_time: true,
        delivery: already || state.share.deliveries[state.share.deliveries.length - 1],
      }),
    };
  }

  if (method === "POST" && path === "/workspaces/originals/scan") {
    bump(state);
    return { status: 200, json: mutation(state, { originals: originalsFor(state, state.selectedProject) }) };
  }

  if (method === "GET" && path === "/overview") {
    return {
      status: 200,
      json: {
        ok: true,
        revision: revisionOf(state),
        selected_project: state.selectedProject,
        discussions: state.discussions.filter((d) => d.project === state.selectedProject),
        artifacts: state.artifacts.filter((a) => a.project === state.selectedProject),
        decisions: state.topics[HANDLES.alphaTopic] ? state.topics[HANDLES.alphaTopic].decisions : [],
        topics: Object.values(state.topics).filter((t) => t.project === state.selectedProject),
      },
    };
  }

  if (method === "GET" && path === "/index") {
    return {
      status: 200,
      json: {
        ok: true,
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
    return { status: 200, json: { ok: true, revision: revisionOf(state), topic } };
  }

  if (method === "GET" && path.startsWith("/handoffs/")) {
    const rest = path.slice("/handoffs/".length);
    const slash = rest.indexOf("/");
    const key = decodeURIComponent(slash === -1 ? rest : rest.slice(0, slash));
    const action = slash === -1 ? "" : rest.slice(slash + 1);
    const handoff = state.handoffs[key];
    if (!handoff) return { status: 404, json: { detail: "unknown handoff" } };
    if (action === "snapshot") {
      return { status: 200, json: { ok: true, revision: revisionOf(state), handoff, snapshot: handoff } };
    }
    if (action === "prompt") {
      return { status: 200, json: { ok: true, revision: revisionOf(state), handoff_key: key, prompt: handoff.prompt || "Continue this conversation in the paired client." } };
    }
    return { status: 404, json: { detail: "unknown handoff action" } };
  }

  if (method === "POST" && path === "/handoffs/preview") {
    const key = body.handoff_key || body.handoffKey;
    const handoff = state.handoffs[key];
    if (!handoff) return { status: 404, json: { detail: "unknown handoff" } };
    return {
      status: 200,
      json: {
        ok: true,
        revision: revisionOf(state),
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
    const sessionHandle = opaque("sh1", `${handoff.project}/${handoff.client}/handoff`);
    project.setups[handoff.client] = setup({
      client: handoff.client,
      project: handoff.project,
      participant: clientMeta.participant,
      display: clientMeta.display,
      app: clientMeta.app,
      mode: "handoff_complete",
      title: handoff.title,
      sessionHandle,
      handoffKey: key,
      imported: true,
      source: handoff.source,
      coverage: handoff.coverage,
      omissions: handoff.omissions,
      noSyncNotice: handoff.no_sync_notice,
      preferred: false,
    });
    state.messages[sessionHandle] = (handoff.messages || []).map((m) => ({ ...m, imported: true, source: handoff.source }));
    bump(state);
    return { status: 200, json: mutation(state, { setup: project.setups[handoff.client], session_handle: sessionHandle }) };
  }

  if (path.startsWith("/sessions/")) {
    const rest = path.slice("/sessions/".length);
    const slash = rest.indexOf("/");
    const handle = decodeURIComponent(slash === -1 ? rest : rest.slice(0, slash));
    const action = slash === -1 ? "" : rest.slice(slash + 1);
    const match = setupForHandle(state, handle);
    const session = state.messages[handle];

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

  return { status: 404, json: { detail: `unhandled strategy endpoint: ${method} ${path}` } };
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

  await page.route("**/api/**", async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    if (url.pathname === "/api/health") {
      await route.continue();
      return;
    }
    if (url.pathname === "/api/artifacts" || url.pathname.startsWith("/api/artifacts/")) {
      await route.fallback();
      return;
    }
    unknown.push({ method: req.method(), path: url.pathname, url: req.url() });
    await route.fulfill({ status: 404, contentType: "application/json", body: JSON.stringify({ detail: "unknown fixture api" }) });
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
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ ok: true, artifacts: state.artifacts, items: state.artifacts }),
      });
      return;
    }
    const id = decodeURIComponent(url.pathname.replace(/^\/api\/artifacts\/?/, ""));
    const artifact = state.artifacts.find((a) => a.id === id);
    if (artifact) {
      await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ ok: true, artifact, ...artifact }) });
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
    const result = handleStrategyRequest(state, { method, pathname, body, query: url.searchParams });
    const headers = { "content-type": "application/json", ...(result.headers || {}) };
    if (result.raw !== undefined) {
      await route.fulfill({ status: result.status, headers, body: result.raw });
      return;
    }
    await route.fulfill({ status: result.status, headers, body: JSON.stringify(result.json) });
  });
}
