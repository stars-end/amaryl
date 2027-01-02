// Paired strategy Sessions end-to-end gate with synthetic fixtures.

import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { mkdir } from "node:fs/promises";
import { chromium } from "playwright";
import { ensureBundle } from "../ensure-bundle.mjs";
import {
  createFixtureState,
  installPairedStrategyRoutes,
  snapshotFor,
  queueFault,
  revisionOf,
  opaque,
  PROJECT_IDS,
  PROJECT_LABELS,
  HANDLES,
  RAW_CANARIES,
} from "./pairedStrategyFixtures.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "../..");
const FIXTURE_PORT = Number(process.env.FIXTURE_PORT || 8799);
const FIXTURE_URL = process.env.FIXTURE_URL || `http://127.0.0.1:${FIXTURE_PORT}`;
const SHOTS_DIR = process.env.SHOTS_DIR || "";

const VIEWPORTS = [
  { name: "ultrawide", width: 3440, height: 1440 },
  { name: "laptop", width: 1440, height: 900 },
  { name: "phone", width: 390, height: 844 },
];

let fixtureProcess = null;

async function waitForHealth(url, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${url}/api/health`);
      if (res.ok) return;
      lastError = new Error(`health ${res.status}`);
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`fixture server not healthy: ${lastError && lastError.message}`);
}

async function startFixtureServer() {
  if (process.env.FIXTURE_URL) return;
  fixtureProcess = spawn(process.execPath, [path.join(__dirname, "fixture-server.mjs")], {
    cwd: ROOT,
    env: { ...process.env, FIXTURE_PORT: String(FIXTURE_PORT), PORT: String(FIXTURE_PORT) },
    stdio: ["ignore", "pipe", "pipe"],
  });
  fixtureProcess.stdout.on("data", () => {});
  fixtureProcess.stderr.on("data", () => {});
  await waitForHealth(FIXTURE_URL);
}

function stopFixtureServer() {
  if (fixtureProcess && !fixtureProcess.killed) {
    fixtureProcess.kill("SIGTERM");
  }
  fixtureProcess = null;
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function assertEqual(actual, expected, message) {
  if (actual !== expected) {
    throw new Error(`${message}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
  }
}

async function poll(fn, { timeout = 5000, interval = 50, label = "condition" } = {}) {
  const deadline = Date.now() + timeout;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, interval));
  }
  throw new Error(`timed out waiting for ${label}${lastError ? `: ${lastError.message}` : ""}`);
}

async function waitForProjectOptions(page, expectedCount = 3) {
  await page.waitForFunction(
    (count) => {
      const sel = document.querySelector('select[aria-label="Project"]');
      if (sel && sel.options.length === count && !sel.disabled) return true;
      const pills = Array.from(document.querySelectorAll('[data-testid^="strategy-project-"]'));
      return pills.length === count && pills.every((el) => !el.disabled);
    },
    expectedCount,
    { timeout: 15000 }
  );
}

async function waitForProjectSelected(page, projectId) {
  const label = PROJECT_LABELS[projectId] || projectId;
  await page.waitForFunction(
    ({ id, expectedLabel }) => {
      const sel = document.querySelector('select[aria-label="Project"]');
      if (sel) return sel.value === id && !sel.disabled;
      const pills = Array.from(document.querySelectorAll('[data-testid^="strategy-project-"]'));
      if (!pills.length) return false;
      const pill = pills.find(
        (el) =>
          el.getAttribute("data-testid") === `strategy-project-${id}` ||
          (el.textContent || "").trim() === expectedLabel
      );
      return Boolean(pill && pill.getAttribute("aria-pressed") === "true" && !pill.disabled);
    },
    { id: projectId, expectedLabel: label },
    { timeout: 15000 }
  );
}

async function readProjectOptions(page) {
  return page.evaluate(() => {
    const sel = document.querySelector('select[aria-label="Project"]');
    if (sel) {
      return {
        kind: "select",
        labels: Array.from(sel.options).map((option) => (option.textContent || "").trim()),
      };
    }
    const pills = Array.from(document.querySelectorAll('[data-testid^="strategy-project-"]'));
    return {
      kind: "pills",
      labels: pills.map((el) => (el.textContent || "").trim()),
    };
  });
}

async function waitForProjectsReady(page) {
  await waitForProjectOptions(page, 3);
}

async function waitForProject(page, projectId) {
  await waitForProjectSelected(page, projectId);
}

async function waitForPaneText(page, testId, text) {
  await page.waitForFunction(
    ({ id, expected }) => {
      const el = document.querySelector(`[data-testid="${id}"]`);
      return Boolean(el && (el.textContent || "").includes(expected));
    },
    { id: testId, expected: text },
    { timeout: 15000 }
  );
}

async function isNarrow(page) {
  return page.evaluate(() => window.innerWidth < 1024);
}

async function openPage(context, hash = "#/w/strategy") {
  const page = await context.newPage();
  await page.goto(`${FIXTURE_URL}/${hash}`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector('[data-testid="strategy-view"]', { timeout: 15000 });
  return page;
}

async function selectProject(page, projectId) {
  const select = page.locator('select[aria-label="Project"]');
  if (await select.count()) {
    await select.first().selectOption(projectId);
    return;
  }
  const label = PROJECT_LABELS[projectId];
  const byTestId = page.locator(`[data-testid="strategy-project-${projectId}"]`);
  if (await byTestId.count()) {
    await byTestId.first().click();
    return;
  }
  const byLabel = page.getByRole("button", { name: label, exact: true });
  if (await byLabel.count()) {
    await byLabel.first().click();
    return;
  }
  const byOption = page.getByRole("option", { name: label, exact: true });
  if (await byOption.count()) {
    await byOption.first().click();
    return;
  }
  await page.getByText(label, { exact: true }).first().click();
}

async function selectPane(page, pane) {
  const testId = pane === "shared" ? "strategy-pane-shared" : `strategy-pane-${pane}`;
  const button = page.locator(`[data-testid="${testId}"]`);
  if (await button.count()) {
    await button.first().click();
    return;
  }
  throw new Error(`pane switcher button missing: ${testId}`);
}

async function textOf(page, testId) {
  return page.locator(`[data-testid="${testId}"]`).first().innerText();
}

async function openAgyProvenance(page) {
  const details = page.locator('[data-testid="strategy-agy-provenance"]').first();
  await details.waitFor({ state: "visible", timeout: 15000 });
  assertEqual(await details.evaluate((el) => el.open), false, "provenance details collapsed by default");
  const closedText = await textOf(page, "strategy-agy-attribution");
  assert(!closedText.includes("Coverage:"), "collapsed provenance hides coverage details: " + closedText);
  await details.locator("summary").click();
  await poll(async () => details.evaluate((el) => el.open), { label: "provenance details opened" });
  return details;
}

async function takeShot(page, name) {
  if (!SHOTS_DIR) return;
  await mkdir(SHOTS_DIR, { recursive: true });
  await page.screenshot({ path: path.join(SHOTS_DIR, `paired-${name}.png`), fullPage: false });
}

async function withScenario(name, fn) {
  const browser = await chromium.launch({ headless: true });
  const results = [];
  try {
    for (const viewport of VIEWPORTS) {
      const context = await browser.newContext({ viewport: { width: viewport.width, height: viewport.height } });
      const state = createFixtureState();
      await installPairedStrategyRoutes(context, state, { origin: FIXTURE_URL });
      try {
        await fn({ context, state, viewport, browser });
        await takeShot(context.pages()[0] || (await context.newPage()), `${name}-${viewport.name}`);
        console.log(`PASS ${name} [${viewport.name}]`);
        results.push(true);
      } catch (error) {
        console.log(`FAIL ${name} [${viewport.name}]: ${error && error.message}`);
        results.push(false);
      } finally {
        await context.close();
      }
    }
  } finally {
    await browser.close();
  }
  return results.every(Boolean);
}

async function main() {
  await ensureBundle();
  await startFixtureServer();
  const outcomes = [];
  const scenarios = [
    ["passive-open", scenarioPassiveOpen],
    ["return-to-active-setup", scenarioReturnToActiveSetup],
    ["artifact-beside-pair", scenarioArtifactBesidePair],
    ["continue-desktop", scenarioContinueDesktop],
    ["continue-companion-app", scenarioContinueCompanionApp],
    ["agy-scan-guidance", scenarioAgyScanGuidance],
    ["handoff-method", scenarioHandoffMethod],
    ["agy-live-reply", scenarioAgyLiveReply],
    ["agy-history-pagination", scenarioAgyHistoryPagination],
    ["cancel-retry", scenarioCancelRetry],
    ["native-only-shortcut", scenarioNativeOnlyShortcut],
    ["ad-hoc-thread", scenarioAdHocThread],
    ["replace-one-conversation", scenarioReplaceOneConversation],
    ["independent-answers", scenarioIndependentAnswers],
    ["later-correction", scenarioLaterCorrection],
    ["mismatched-revoked-target", scenarioMismatchedRevokedTarget],
    ["send-privately", scenarioSendPrivately],
    ["slow-discussion", scenarioSlowDiscussion],
  ];
  const only = (process.env.PAIRED_E2E_ONLY || "")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);
  if (only.length) {
    const known = new Set(scenarios.map(([name]) => name));
    for (const name of only) {
      if (!known.has(name)) {
        console.error("unknown scenario: " + name);
        process.exit(1);
      }
    }
    const filtered = scenarios.filter(([name]) => only.includes(name));
    scenarios.length = 0;
    scenarios.push(...filtered);
  }
  for (const [name, fn] of scenarios) {
    outcomes.push(await withScenario(name, fn));
  }
  stopFixtureServer();
  const failed = outcomes.filter((ok) => !ok).length;
  if (failed > 0) {
    console.log(`${failed} scenario(s) failed`);
    process.exit(1);
  }
  console.log("ALL PAIRED STRATEGY SCENARIOS PASSED");
}

async function scenarioPassiveOpen({ context, state }) {
  const errors = [];
  const page = await context.newPage();
  page.on("pageerror", (err) => errors.push("pageerror: " + err.message));
  page.on("console", (msg) => {
    if (msg.type() === "error") errors.push("console: " + msg.text());
  });
  const strategyResponses = [];
  page.on("response", (response) => {
    try {
      const url = new URL(response.url());
      if (!url.pathname.startsWith("/api/strategy/")) return;
      strategyResponses.push(
        response
          .text()
          .then((text) => ({ url: response.url(), text }))
          .catch(() => null)
      );
    } catch {
      // ignore malformed response URLs
    }
  });
  await page.goto(FIXTURE_URL + "/#/w/strategy", { waitUntil: "domcontentloaded" });
  await page.waitForSelector('[data-testid="strategy-view"]', { timeout: 15000 });
  await waitForProjectOptions(page, 3);
  await page.waitForLoadState("networkidle").catch(() => {});
  await page.waitForSelector('[data-testid="strategy-opencode-pane"]', { state: "attached", timeout: 15000 });
  await page.waitForSelector('[data-testid="strategy-agy-pane"]', { state: "attached", timeout: 15000 });
  await page.waitForTimeout(250);
  await page.goto(FIXTURE_URL + "/#/w/strategy/discussions", { waitUntil: "domcontentloaded" });
  await page.waitForSelector('[data-testid="strategy-view"]', { timeout: 15000 });
  await page.waitForLoadState("networkidle").catch(() => {});
  await page.waitForTimeout(350);

  assert(errors.length === 0, "browser errors: " + errors.join(" | "));
  const nonGet = state.requests.filter((entry) => entry.method !== "GET");
  assert(nonGet.length === 0, "non-GET strategy requests: " + JSON.stringify(nonGet));
  const allNonGet = state.allRequests.filter((entry) => entry.method !== "GET");
  assert(allNonGet.length === 0, "non-GET requests: " + JSON.stringify(allNonGet.slice(0, 5)));
  assert(state.unknownCalls.length === 0, "unknown strategy calls: " + JSON.stringify(state.unknownCalls));
  const projectOptions = await readProjectOptions(page);
  assert(projectOptions.kind === "select" || projectOptions.kind === "pills", "project selector kind: " + projectOptions.kind);
  assertEqual(projectOptions.labels.length, 3, "project count");
  assertEqual(projectOptions.labels.join(","), "Alpha,Beta,Gamma", "project labels");
  assertEqual(await page.locator('[data-testid="strategy-opencode-pane"]').count(), 1, "opencode pane count");
  assertEqual(await page.locator('[data-testid="strategy-agy-pane"]').count(), 1, "agy pane count");
  const dom = await page.content();
  const stored = await page.evaluate(() => JSON.stringify(window.localStorage));
  const urls = state.allRequests.map((entry) => entry.url).join(" ");
  const responseBodies = (await Promise.all(strategyResponses)).filter(Boolean);
  assert(responseBodies.length > 0, "strategy responses captured for body scan");
  for (const canary of RAW_CANARIES) {
    assert(!dom.includes(canary), "canary in DOM: " + canary);
    assert(!stored.includes(canary), "canary in localStorage: " + canary);
    assert(!urls.includes(canary), "canary in request URL: " + canary);
    for (const body of responseBodies) {
      assert(!body.text.includes(canary), `canary in strategy response body ${body.url}: ${canary}`);
    }
  }
}

async function scenarioReturnToActiveSetup({ context, state }) {
  const page = await openPage(context, "#/w/strategy");
  await waitForProjectsReady(page);
  await page.waitForSelector(`[data-testid="opencode-native-pane"][data-session-id="${HANDLES.alphaOpencode}"]`, {
    state: "attached",
    timeout: 15000,
  });
  await waitForPaneText(page, "strategy-agy-transcript", "Tradeoffs summarized for review.");

  const execution = await context.newPage();
  await execution.goto(FIXTURE_URL + "/#/w/execution", { waitUntil: "domcontentloaded" });
  await execution.waitForSelector('[data-route="workspace"][data-workspace="execution"]', { timeout: 15000 });
  await execution.waitForTimeout(300);
  const execUrlBefore = execution.url();
  const execRoot = execution.locator("[data-route]").first();
  const execRouteBefore = await execRoot.getAttribute("data-route");
  const execWsBefore = await execRoot.getAttribute("data-workspace");

  const narrow = await isNarrow(page);
  if (narrow) await selectPane(page, "agy");
  const composer = page.locator('[data-testid="strategy-agy-composer"]');
  await composer.fill("Alpha draft kept across switches");
  const transcript = page.locator('[data-testid="strategy-agy-transcript"]');
  const scrollPlan = await transcript.evaluate((el) => {
    const max = Math.max(0, el.scrollHeight - el.clientHeight);
    const target = Math.min(max, Math.max(80, Math.round(max / 2)));
    el.scrollTop = target;
    el.dispatchEvent(new Event("scroll", { bubbles: true }));
    return { max, target };
  });
  assert(scrollPlan.max > 80, "alpha transcript not scrollable: " + JSON.stringify(scrollPlan));
  await page.waitForTimeout(350);
  if (narrow) await selectPane(page, "shared");
  await page.locator('[data-testid="strategy-companion-tab-decisions"]').click();
  if (narrow) {
    await page.locator('[data-testid="strategy-pane-agy"]').click();
    await page.waitForTimeout(100);
  } else {
    await page.locator('[data-testid="strategy-companion-collapse"]').click();
    await page.getByRole("button", { name: "Focus", exact: true }).click();
    await page.waitForTimeout(100);
  }

  await selectProject(page, "domain-beta");
  await waitForProject(page, "domain-beta");
  await page.waitForTimeout(150);

  await selectProject(page, "domain-gamma");
  await waitForProject(page, "domain-gamma");
  await waitForPaneText(page, "strategy-agy-transcript", "Follow up on Gamma.");
  if (narrow) await selectPane(page, "agy");
  queueFault(state, { method: "POST", pathEndsWith: "/prompt", delayOnly: true, delayMs: 900 });
  const gammaComposer = page.locator('[data-testid="strategy-agy-composer"]');
  await gammaComposer.fill("Gamma prompt while switching");
  await page.locator('[data-testid="strategy-agy-send"]').click();
  await poll(() => state.promptCalls.length === 1, { timeout: 5000, label: "gamma prompt recorded" });
  const promptsAfterSend = state.promptCalls.length;

  await selectProject(page, "domain-beta");
  await waitForProject(page, "domain-beta");
  await selectProject(page, "domain-alpha");
  await waitForProject(page, "domain-alpha");
  await page.waitForSelector(`[data-testid="opencode-native-pane"][data-session-id="${HANDLES.alphaOpencode}"]`, {
    state: "attached",
    timeout: 15000,
  });
  await waitForPaneText(page, "strategy-agy-transcript", "Tradeoffs summarized for review.");
  await page.waitForTimeout(600);

  assertEqual(state.promptCalls.length, promptsAfterSend, "project switches sent no prompt");
  const draftValue = await composer.evaluate((el) => el.value);
  assertEqual(draftValue, "Alpha draft kept across switches", "draft restored");
  if (!narrow) {
    const rail = page.locator('[data-testid="strategy-companion-rail"]');
    assertEqual(await rail.getAttribute("data-active-tab"), "decisions", "rail tab restored");
    assertEqual(await rail.getAttribute("data-collapsed"), "true", "rail collapsed restored");
  }
  if (narrow) {
    const opencodeVisible = await page.locator('[data-testid="strategy-opencode-pane"]').isVisible();
    const agyVisible = await page.locator('[data-testid="strategy-agy-pane"]').isVisible();
    assert(agyVisible && !opencodeVisible, "focus restored to agy");
  } else {
    const opencodeVisible = await page.locator('[data-testid="strategy-opencode-pane"]').isVisible();
    const agyVisible = await page.locator('[data-testid="strategy-agy-pane"]').isVisible();
    assert(opencodeVisible && !agyVisible, "focus restored to opencode");
    await page.getByRole("button", { name: "Pair", exact: true }).click();
    await page.waitForTimeout(500);
  }
  const restoredScroll = await transcript.evaluate((el) => el.scrollTop);
  assert(
    Math.abs(restoredScroll - scrollPlan.target) <= 2,
    "scroll restored: expected " + scrollPlan.target + ", got " + restoredScroll
  );
  if (narrow) {
    await selectPane(page, "shared");
    const rail = page.locator('[data-testid="strategy-companion-rail"]');
    assertEqual(await rail.getAttribute("data-active-tab"), "decisions", "rail tab restored on narrow");
  }
  assertEqual(execution.url(), execUrlBefore, "execution URL unchanged");
  assertEqual(await execRoot.getAttribute("data-route"), execRouteBefore, "execution route unchanged");
  assertEqual(await execRoot.getAttribute("data-workspace"), execWsBefore, "execution workspace unchanged");
  await execution.close();
}

async function scenarioArtifactBesidePair({ context, state }) {
  const errors = [];
  const page = await openPage(context, "#/w/strategy");
  page.on("pageerror", (err) => errors.push(err.message));
  await waitForProjectsReady(page);
  await waitForPaneText(page, "strategy-opencode-pane", "Outline the Alpha architecture.");
  await waitForPaneText(page, "strategy-agy-transcript", "Tradeoffs summarized for review.");
  const narrow = await isNarrow(page);
  if (narrow) await selectPane(page, "shared");
  await page.locator('[data-testid="strategy-companion-tab-artifacts"]').click();
  await page.waitForSelector('[data-testid="strategy-companion-artifact"]', { timeout: 15000 });
  const row = page.locator('[data-testid="strategy-companion-artifact"]').first();
  const rowText = await row.innerText();
  assert(rowText.includes("Alpha architecture map"), "artifact title shown: " + rowText);
  assert(rowText.includes("alpha-repo · 2"), "artifact repo and version shown: " + rowText);
  await row.locator('[data-testid="strategy-companion-artifact-open"]').click();
  await page.waitForSelector('[data-testid="artifact-side-pane"]', { state: "visible", timeout: 15000 });
  await waitForPaneText(page, "artifact-viewer-text", "Shared strategy artifact for review.");
  assertEqual((await textOf(page, "artifact-pane-title")).trim(), "Alpha architecture map", "artifact pane title");
  const artifactRequest = state.allRequests.find(
    (entry) => entry.path.startsWith("/api/artifacts/") && entry.path.endsWith("/files/alpha-notes.md")
  );
  assert(Boolean(artifactRequest), "artifact file fetched through /api/artifacts");
  if (narrow) {
    assertEqual(await page.locator('[data-testid="strategy-opencode-pane"]').count(), 1, "opencode pane attached");
    assertEqual(await page.locator('[data-testid="strategy-agy-pane"]').count(), 1, "agy pane attached");
    await selectPane(page, "opencode");
    await page.waitForTimeout(100);
    const opencodeVisible = await page.locator('[data-testid="strategy-opencode-pane"]').isVisible();
    const agyVisible = await page.locator('[data-testid="strategy-agy-pane"]').isVisible();
    assert(opencodeVisible && !agyVisible, "phone pane switch hides pair and shared panes");
    await selectPane(page, "shared");
    const narrowRail = page.locator('[data-testid="strategy-companion-rail"]');
    assertEqual(await narrowRail.getAttribute("data-active-tab"), "artifacts", "phone returns to artifacts tab");
    await page.waitForSelector('[data-testid="strategy-companion-artifact-list"]', { timeout: 15000 });
    await page.locator('[data-testid="strategy-companion-artifact-open"]').first().click();
    await page.waitForSelector('[data-testid="artifact-side-pane"]', { state: "visible", timeout: 15000 });
    await waitForPaneText(page, "artifact-viewer-text", "Shared strategy artifact for review.");
  } else {
    const opencodeVisible = await page.locator('[data-testid="strategy-opencode-pane"]').isVisible();
    const agyVisible = await page.locator('[data-testid="strategy-agy-pane"]').isVisible();
    assert(opencodeVisible && agyVisible, "both conversations stay visible beside the artifact");
    const rail = page.locator('[data-testid="strategy-companion-rail"]');
    await page.locator('[data-testid="strategy-companion-collapse"]').click();
    await page.waitForTimeout(100);
    assertEqual(await rail.getAttribute("data-collapsed"), "true", "rail collapsed");
    assertEqual(
      await page.locator('[data-testid="artifact-side-pane"]').count(),
      0,
      "artifact pane hidden while rail collapsed"
    );
    await page.locator('[data-testid="strategy-companion-collapse"]').click();
    await page.waitForSelector('[data-testid="artifact-side-pane"]', { state: "visible", timeout: 15000 });
    await waitForPaneText(page, "artifact-viewer-text", "Shared strategy artifact for review.");
    assertEqual(await rail.getAttribute("data-active-tab"), "artifacts", "artifact tab restored");
  }
  await page.locator('[data-testid="strategy-companion-artifact-back"]').click();
  await page.waitForSelector('[data-testid="strategy-companion-artifact-list"]', { timeout: 15000 });
  await page.locator('[data-testid="strategy-companion-tab-discussions"]').click();
  await page.waitForSelector('[data-testid="strategy-companion-discussion-list"]', { timeout: 15000 });
  const discussions = await textOf(page, "strategy-companion-discussion-list");
  assert(discussions.includes("Alpha architecture discussion"), "discussion list reachable: " + discussions);
  assertEqual(errors.length, 0, "browser errors");
  assertEqual(state.unknownCalls.length, 0, "unknown fixture calls");
  assertEqual(state.promptCalls.length, 0, "no prompts sent");
}

async function scenarioContinueDesktop({ context, state }) {
  const page = await openPage(context, "#/w/strategy");
  await waitForProjectsReady(page);
  await selectProject(page, "domain-gamma");
  await waitForProject(page, "domain-gamma");
  await waitForPaneText(page, "strategy-agy-transcript", "Follow up on Gamma.");
  assertEqual(
    await page.locator('[data-testid="strategy-continue-open"]').count(),
    1,
    "gamma desktop pane starts unconnected"
  );
  await page.locator('[data-testid="strategy-import-open"]').click();
  await page.waitForSelector('[data-testid="strategy-continue-modal"]', { state: "visible", timeout: 15000 });
  const rowSelector = `[data-original-handle="${HANDLES.gammaOpencodeOriginal}"]`;
  await page.waitForSelector(rowSelector, { timeout: 15000 });
  const row = page.locator(rowSelector);
  const rowText = await row.innerText();
  assert(rowText.includes("Gamma desktop original"), "original title shown");
  assert(rowText.includes("Verified: yes"), "original verified");
  assert(rowText.includes("Eligible: yes"), "original eligible");
  await page.locator('[data-testid="strategy-originals-scan"]').click();
  await poll(
    () =>
      state.requests.some(
        (entry) => entry.method === "POST" && entry.path === "/api/strategy/workspaces/originals/scan"
      ),
    { label: "originals scan" }
  );
  await page.waitForTimeout(150);
  const confirmsBefore = state.importConfirms;
  await row.locator('[data-testid="strategy-original-import"]').click();
  await poll(
    () =>
      state.requests.some(
        (entry) =>
          entry.method === "POST" &&
          entry.path === "/api/strategy/workspaces/import/preview" &&
          entry.body &&
          entry.body.original_handle === HANDLES.gammaOpencodeOriginal
      ),
    { label: "direct resume preview" }
  );
  await poll(async () => (await page.locator('[data-testid="strategy-continue-modal"]').count()) === 0, {
    label: "modal closed after direct resume",
  });
  await poll(() => state.projects["domain-gamma"].setups.opencode.mode === "direct_resume", {
    label: "gamma desktop setup resumed",
  });
  assertEqual(
    state.projects["domain-gamma"].setups.opencode.session_handle,
    HANDLES.gammaOpencode,
    "direct resume keeps the original session handle"
  );
  assertEqual(state.projects["domain-gamma"].setups.opencode.handoff_key, "", "direct resume needs no handoff key");
  assertEqual(state.importConfirms, confirmsBefore, "direct resume does not confirm an import");
  assert(
    !state.requests.some((entry) => entry.path === "/api/strategy/workspaces/import/confirm"),
    "no confirm request for direct resume"
  );
  assert(
    !state.requests.some((entry) => entry.method === "POST" && entry.path.endsWith("/prompt")),
    "no prompt sent while resuming"
  );
  await waitForPaneText(page, "strategy-opencode-pane", "Gamma options outlined.");
  assertEqual(await page.locator('[data-testid="strategy-continue-open"]').count(), 0, "gamma desktop pane connected");
  assertEqual(state.messages[HANDLES.gammaOpencode].length, 2, "direct resume did not copy history");
  assertEqual(state.promptCalls.length, 0, "no prompts sent");
  assertEqual(state.unknownCalls.length, 0, "unknown fixture calls");
}

async function scenarioContinueCompanionApp({ context, state }) {
  const page = await openPage(context, "#/w/strategy");
  await waitForProjectsReady(page);
  await waitForPaneText(page, "strategy-agy-transcript", "Tradeoffs summarized for review.");
  const narrow = await isNarrow(page);
  const previewKey = opaque("hk1", HANDLES.alphaAgyOriginal + "/handoff");
  await page.locator('[data-testid="strategy-import-open"]').click();
  await page.waitForSelector('[data-testid="strategy-continue-modal"]', { state: "visible", timeout: 15000 });
  const rowSelector = `[data-original-handle="${HANDLES.alphaAgyOriginal}"]`;
  await page.waitForSelector(rowSelector, { timeout: 15000 });
  const row = page.locator(rowSelector);
  const archiveRow = page.locator(`[data-original-handle="${HANDLES.alphaAgyArchiveOriginal}"]`);
  await archiveRow.waitFor({ state: "visible", timeout: 15000 });
  const archiveText = await archiveRow.innerText();
  assert(archiveText.includes("Alpha companion original"), "same-title original listed: " + archiveText);
  assertEqual(
    (await row.locator('[data-testid="strategy-original-updated"]').innerText()).trim(),
    "2026-12-30 11:05",
    "original picker timestamp"
  );
  assertEqual(
    (await archiveRow.locator('[data-testid="strategy-original-updated"]').innerText()).trim(),
    "2026-12-30 11:20",
    "same-title original timestamp differs"
  );
  await row.locator('[data-testid="strategy-original-import"]').click();
  await page.waitForSelector('[data-testid="strategy-import-preview"]', { state: "visible", timeout: 15000 });
  const previewText = await textOf(page, "strategy-import-preview");
  assert(previewText.includes("Source: app: Companion App · host: fixture-host"), "preview source: " + previewText);
  assert(previewText.includes("Coverage: messages: 3 · artifacts: 1"), "preview coverage: " + previewText);
  assert(previewText.includes("tool_calls"), "preview omissions: " + previewText);
  assert(previewText.includes("Summary only for older turns."), "preview no-sync notice: " + previewText);
  const transferNote = await textOf(page, "strategy-import-transfer-note");
  assert(transferNote.includes("One-time transfer"), "transfer copy: " + transferNote);
  assert(transferNote.includes("Nothing is saved until you confirm."), "transfer confirmation copy: " + transferNote);
  assertEqual(state.importConfirms, 0, "preview does not import");
  assert(
    !state.requests.some((entry) => entry.path === "/api/strategy/workspaces/import/confirm"),
    "no confirm before confirmation"
  );
  await page.locator('[data-testid="strategy-import-cancel"]').click();
  await poll(async () => (await page.locator('[data-testid="strategy-import-preview"]').count()) === 0, {
    label: "preview cleared after cancel",
  });
  await poll(
    () =>
      state.requests.some(
        (entry) =>
          entry.method === "POST" &&
          entry.path === "/api/strategy/workspaces/import/cancel" &&
          entry.body &&
          entry.body.handoff_key === previewKey
      ),
    { label: "cancel request" }
  );
  assertEqual(state.importConfirms, 0, "cancel does not confirm");
  assert(!state.handoffs[previewKey], "cancel discards the pending handoff");
  assertEqual(
    state.projects["domain-alpha"].setups.agy.handoff_key,
    HANDLES.alphaAgyHandoff,
    "existing setup unchanged after cancel"
  );
  await row.locator('[data-testid="strategy-original-import"]').click();
  await page.waitForSelector('[data-testid="strategy-import-preview"]', { state: "visible", timeout: 15000 });
  await page.locator('[data-testid="strategy-import-confirm"]').click();
  await poll(() => state.importConfirms === 1, { label: "import confirmed once" });
  await poll(async () => (await page.locator('[data-testid="strategy-import-preview"]').count()) === 0, {
    label: "preview cleared after confirm",
  });
  const confirmReq = state.requests.find(
    (entry) => entry.method === "POST" && entry.path === "/api/strategy/workspaces/import/confirm"
  );
  assert(
    confirmReq && confirmReq.body && confirmReq.body.handoff_key === previewKey,
    "confirm uses the preview handoff key"
  );
  assertEqual(state.handoffs[previewKey].imported, true, "handoff marked imported");
  assertEqual(
    state.projects["domain-alpha"].setups.agy.handoff_key,
    previewKey,
    "setup bound to confirmed handoff"
  );
  assertEqual(state.projects["domain-alpha"].setups.agy.mode, "handoff_complete", "confirmed setup mode");
  const connected = page.locator('[data-testid="strategy-connected-setup"][data-client="agy"]');
  await connected.waitFor({ state: "visible", timeout: 15000 });
  const connectedText = await connected.innerText();
  assert(connectedText.includes("handoff_complete"), "connected setup shows handoff_complete: " + connectedText);
  await page.locator('[data-testid="strategy-continue-close"]').click();
  await poll(async () => (await page.locator('[data-testid="strategy-continue-modal"]').count()) === 0, {
    label: "modal closed",
  });
  if (narrow) await selectPane(page, "agy");
  await waitForPaneText(page, "strategy-agy-attribution", "Responding: agy · fixture-model");
  await openAgyProvenance(page);
  const attribution = await textOf(page, "strategy-agy-attribution");
  assert(attribution.includes("Imported: Yes"), "imported attribution: " + attribution);
  assert(
    attribution.includes("Source: app: Companion App · host: fixture-host"),
    "source attribution: " + attribution
  );
  await waitForPaneText(page, "strategy-agy-transcript", "Imported prior prompt.");
  assertEqual(state.promptCalls.length, 0, "no prompts sent");
  assertEqual(state.unknownCalls.length, 0, "unknown fixture calls");
}

async function scenarioAgyScanGuidance({ context, state, viewport }) {
  delete state.projects["domain-alpha"].setups.agy;
  const page = await openPage(context, "#/w/strategy");
  await waitForProjectsReady(page);
  await waitForProject(page, "domain-alpha");
  const modal = page.locator('[data-testid="strategy-continue-modal"]');
  const unfilteredOpen = page.locator('[data-testid="strategy-import-open"]');
  await unfilteredOpen.waitFor({ state: "visible", timeout: 15000 });
  await unfilteredOpen.click();
  await modal.waitFor({ state: "visible", timeout: 15000 });
  assertEqual(
    await page.locator('[data-testid="strategy-agy-scan-guidance"]').count(),
    0,
    "AGY scan guidance absent for non-AGY filter"
  );
  await page.locator('[data-testid="strategy-continue-close"]').click();
  await poll(async () => (await modal.count()) === 0, { label: "unfiltered import modal closed" });
  if (await isNarrow(page)) await selectPane(page, "agy");
  const agyPane = page.locator('[data-testid="strategy-agy-pane"]');
  await agyPane.waitFor({ state: "visible", timeout: 15000 });
  const openButton = agyPane.locator('[data-testid="strategy-continue-open"]');
  await openButton.waitFor({ state: "visible", timeout: 15000 });
  await openButton.click();
  await page.waitForSelector('[data-testid="strategy-continue-modal"]', { state: "visible", timeout: 15000 });
  const guidance = page.locator('[data-testid="strategy-agy-scan-guidance"]');
  await guidance.waitFor({ state: "visible", timeout: 15000 });
  const guidanceText = (await guidance.innerText()).replace(/\s+/g, " ").trim();
  assert(
    guidanceText.includes("Desktop App chats are separate from the CLI/ACP"),
    "guidance states Desktop App store separation: " + guidanceText
  );
  assert(guidanceText.includes("agy 1.5.20+"), "guidance names the CLI/ACP version boundary: " + guidanceText);
  assert(guidanceText.includes("open agy on that host"), "guidance official import step 1: " + guidanceText);
  assert(guidanceText.includes("/resume"), "guidance official import step 2: " + guidanceText);
  assert(guidanceText.includes("switch to the Other tab"), "guidance official import step 3: " + guidanceText);
  assert(guidanceText.includes("press Enter"), "guidance official import step 4: " + guidanceText);
  assert(guidanceText.includes("then click Scan"), "guidance official import step 5: " + guidanceText);
  const scanButton = page.locator('[data-testid="strategy-originals-scan"]');
  await scanButton.waitFor({ state: "visible", timeout: 15000 });
  assertEqual((await scanButton.innerText()).trim(), "Scan", "scan button label");
  const overflow = await page.evaluate(() => ({
    documentScrollWidth: document.documentElement.scrollWidth,
    viewportWidth: window.innerWidth,
  }));
  assert(
    overflow.documentScrollWidth <= overflow.viewportWidth + 1,
    `horizontal overflow at ${viewport.width}px: ${JSON.stringify(overflow)}`
  );
  const dialogBox = await page.locator('[data-testid="strategy-continue-modal"]').boundingBox();
  assert(Boolean(dialogBox), "continue modal has a bounding box");
  assert(
    dialogBox.x >= -1 && dialogBox.x + dialogBox.width <= viewport.width + 1,
    `modal clips horizontally at ${viewport.width}px: ${JSON.stringify(dialogBox)}`
  );
  assertEqual(state.importConfirms, 0, "guidance never creates an import");
  assert(
    !state.requests.some((entry) => entry.method !== "GET"),
    "opening guidance modal does not mutate: " + JSON.stringify(state.requests.filter((entry) => entry.method !== "GET"))
  );
  assertEqual(state.unknownCalls.length, 0, "unknown fixture calls");
}

async function scenarioHandoffMethod({ context, state }) {
  const page = await openPage(context, "#/w/strategy");
  await waitForProjectsReady(page);
  await waitForPaneText(page, "strategy-agy-transcript", "Tradeoffs summarized for review.");
  const narrow = await isNarrow(page);
  if (narrow) await selectPane(page, "agy");
  await waitForPaneText(page, "strategy-agy-attribution", "Responding: agy · fixture-model");
  await openAgyProvenance(page);
  const attribution = await textOf(page, "strategy-agy-attribution");
  assert(attribution.includes("Imported: Yes"), "handoff imported attribution: " + attribution);
  assert(
    attribution.includes("Source: app: Companion App · host: fixture-host"),
    "handoff source attribution: " + attribution
  );
  assert(
    attribution.includes("Coverage: messages: 3 · artifacts: 1"),
    "handoff coverage attribution: " + attribution
  );
  assert(attribution.includes("tool_calls"), "handoff omissions attribution: " + attribution);
  assert(attribution.includes("Summary only for older turns."), "handoff no-sync notice: " + attribution);
  const snapshotGets = state.requests.filter(
    (entry) => entry.method === "GET" && entry.path === `/api/strategy/handoffs/${HANDLES.alphaAgyHandoff}/snapshot`
  );
  assert(snapshotGets.length >= 1, "handoff snapshot read through /handoffs/<key>/snapshot");
  const composer = page.locator('[data-testid="strategy-agy-composer"]');
  await composer.fill("Handoff route check");
  await page.locator('[data-testid="strategy-agy-send"]').click();
  await poll(() => state.promptCalls.length === 1, { label: "handoff prompt recorded" });
  const call = state.promptCalls[0];
  assertEqual(call.handoff_key, HANDLES.alphaAgyHandoff, "prompt recorded against handoff key");
  assertEqual(call.handle, HANDLES.alphaAgyHandoff, "prompt handle is handoff key");
  assertEqual(call.client, "agy", "prompt client");
  assertEqual(call.prompt, "Handoff route check", "prompt text");
  assert(Boolean(call.idempotency_key), "prompt idempotency key recorded");
  const promptRequests = state.requests.filter((entry) => entry.method === "POST" && entry.path.endsWith("/prompt"));
  assertEqual(promptRequests.length, 1, "one prompt request");
  assertEqual(
    promptRequests[0].path,
    `/api/strategy/handoffs/${HANDLES.alphaAgyHandoff}/prompt`,
    "handoff prompt route"
  );
  assert(
    !state.requests.some((entry) => entry.path === `/api/strategy/sessions/${HANDLES.alphaAgy}/prompt`),
    "handoff conversation never posts to session prompt route"
  );
  await waitForPaneText(page, "strategy-agy-transcript", "Acknowledged: Handoff route check");
  const transcript = await textOf(page, "strategy-agy-transcript");
  assert(transcript.includes("Handoff route check"), "transcript shows sent prompt");
  assert(!transcript.includes("[source: strategy]"), "source prefix stripped from handoff transcript");
  assertEqual(
    (transcript.match(/Acknowledged: Handoff route check/g) || []).length,
    1,
    "reply appears once"
  );
  const handoffUserBubbles = await page
    .locator('[data-testid="strategy-agy-transcript"] article[data-role="user"]')
    .allInnerTexts();
  assert(
    handoffUserBubbles.some((text) => text.includes("Handoff route check") && !text.includes("[source: strategy]")),
    "user bubble shows stripped prompt: " + handoffUserBubbles.join(" | ")
  );
  assertEqual(state.unknownCalls.length, 0, "unknown fixture calls");
}

async function scenarioAgyLiveReply({ context, state }) {
  state.agySseExtra[HANDLES.alphaAgyHandoff] = [
    { id: "m1000", role: "assistant", text: "Live SSE reply: checkpoint ready." },
  ];
  const page = await openPage(context, "#/w/strategy");
  await waitForProjectsReady(page);
  const narrow = await isNarrow(page);
  if (narrow) await selectPane(page, "agy");
  await waitForPaneText(page, "strategy-agy-transcript", "Tradeoffs summarized for review.");
  await poll(
    () =>
      state.requests.some(
        (entry) =>
          entry.method === "GET" &&
          entry.path === `/api/strategy/handoffs/${HANDLES.alphaAgyHandoff}/events`
      ),
    { label: "handoff events stream requested" }
  );
  await waitForPaneText(page, "strategy-agy-transcript", "Live SSE reply: checkpoint ready.");
  const transcriptBefore = await textOf(page, "strategy-agy-transcript");
  assert(
    transcriptBefore.includes("Live SSE reply: checkpoint ready."),
    "SSE snapshot frame applied without reload"
  );
  assert(!transcriptBefore.includes("[source: strategy]"), "SSE snapshot strips source prefix");
  const snapshotGetsBeforeSend = state.requests.filter(
    (entry) =>
      entry.method === "GET" &&
      entry.path === `/api/strategy/handoffs/${HANDLES.alphaAgyHandoff}/snapshot`
  ).length;
  state.agyDelayedReply = true;
  const composer = page.locator('[data-testid="strategy-agy-composer"]');
  await composer.fill("Live prompt after SSE");
  await page.locator('[data-testid="strategy-agy-send"]').click();
  await poll(() => state.promptCalls.length === 1, { label: "live prompt recorded" });
  assertEqual(state.promptCalls[0].prompt, "Live prompt after SSE", "live prompt text");
  await waitForPaneText(page, "strategy-agy-transcript", "Acknowledged: Live prompt after SSE");
  const transcript = await textOf(page, "strategy-agy-transcript");
  assert(transcript.includes("Live prompt after SSE"), "transcript shows sent prompt");
  assert(!transcript.includes("[source: strategy]"), "source prefix stripped from live transcript");
  assertEqual(
    (transcript.match(/Acknowledged: Live prompt after SSE/g) || []).length,
    1,
    "delayed reply appears once"
  );
  const userBubbles = await page
    .locator('[data-testid="strategy-agy-transcript"] article[data-role="user"]')
    .allInnerTexts();
  assert(
    userBubbles.some((text) => text.includes("Live prompt after SSE") && !text.includes("[source: strategy]")),
    "live user bubble shows stripped prompt: " + userBubbles.join(" | ")
  );
  await poll(
    () =>
      state.requests.filter(
        (entry) =>
          entry.method === "GET" &&
          entry.path === `/api/strategy/handoffs/${HANDLES.alphaAgyHandoff}/snapshot`
      ).length > snapshotGetsBeforeSend,
    { label: "snapshot refresh after live prompt" }
  );
  assertEqual(state.unknownCalls.length, 0, "unknown fixture calls");
}

async function scenarioAgyHistoryPagination({ context, state }) {
  const page = await openPage(context, "#/w/strategy");
  await waitForProjectsReady(page);
  await waitForPaneText(page, "strategy-agy-transcript", "Tradeoffs summarized for review.");
  const narrow = await isNarrow(page);
  if (narrow) await selectPane(page, "agy");
  const rowSelector = `[data-original-handle="${HANDLES.alphaAgyLongOriginal}"]`;
  await page.locator('[data-testid="strategy-import-open"]').click();
  await page.waitForSelector('[data-testid="strategy-continue-modal"]', { state: "visible", timeout: 15000 });
  await page.waitForSelector(rowSelector, { timeout: 15000 });
  const row = page.locator(rowSelector);
  await row.locator('[data-testid="strategy-original-import"]').click();
  await page.waitForSelector('[data-testid="strategy-import-preview"]', { state: "visible", timeout: 15000 });
  const previewText = await textOf(page, "strategy-import-preview");
  assert(previewText.includes("total_messages: unknown"), "unknown total coverage in preview: " + previewText);
  assert(previewText.includes("covered_messages: unknown"), "unknown covered coverage in preview: " + previewText);
  assert(previewText.includes("complete: unknown"), "unknown complete coverage in preview: " + previewText);
  const transferNote = await textOf(page, "strategy-import-transfer-note");
  assert(transferNote.includes("One-time transfer"), "import transfer copy: " + transferNote);
  await page.locator('[data-testid="strategy-import-confirm"]').click();
  await poll(() => state.importConfirms === 1, { label: "long history import confirmed" });
  await poll(async () => (await page.locator('[data-testid="strategy-import-preview"]').count()) === 0, {
    label: "preview cleared after long history import",
  });
  await page.locator('[data-testid="strategy-continue-close"]').click();
  await poll(async () => (await page.locator('[data-testid="strategy-continue-modal"]').count()) === 0, {
    label: "modal closed after long history import",
  });
  if (narrow) await selectPane(page, "agy");
  await waitForPaneText(page, "strategy-agy-transcript", "Long history reply 40");
  await page.waitForSelector('[data-testid="strategy-agy-load-earlier"]', { state: "visible", timeout: 15000 });
  const transcript = page.locator('[data-testid="strategy-agy-transcript"]');
  const initialText = await transcript.innerText();
  assert(initialText.includes("Long history reply 40"), "latest history window shown");
  assert(!initialText.includes("Long history question 01"), "earliest message not in initial window");
  assert(!initialText.includes("[source: strategy]"), "source prefix stripped in initial window");
  const scrollBefore = await transcript.evaluate((el) => el.scrollTop);
  await page.locator('[data-testid="strategy-agy-load-earlier"]').click();
  await waitForPaneText(page, "strategy-agy-transcript", "Long history question 01");
  await poll(async () => (await page.locator('[data-testid="strategy-agy-load-earlier"]').count()) === 0, {
    label: "load earlier control hidden after earliest page",
  });
  await page.waitForTimeout(150);
  const mergedText = await transcript.innerText();
  assert(mergedText.includes("Long history reply 40"), "latest message kept after loading earlier");
  assert(!mergedText.includes("[source: strategy]"), "source prefix stripped after loading earlier");
  const articles = await transcript.locator("article").allInnerTexts();
  assert(articles.length >= 40, "all history messages loaded: " + articles.length);
  assert(articles[0].includes("Long history question 01"), "earliest message first: " + articles[0]);
  assert(
    articles[articles.length - 1].includes("Long history reply 40"),
    "latest message last: " + articles[articles.length - 1]
  );
  const scrollAfter = await transcript.evaluate((el) => el.scrollTop);
  assert(scrollAfter > scrollBefore, "scroll position kept after loading earlier: " + scrollBefore + " -> " + scrollAfter);
  await openAgyProvenance(page);
  const attribution = await textOf(page, "strategy-agy-attribution");
  assert(attribution.includes("total_messages: 40"), "known coverage after live load: " + attribution);
  assert(attribution.includes("covered_messages: 40"), "covered coverage after live load: " + attribution);
  assert(attribution.includes("complete: true"), "complete coverage after live load: " + attribution);
  assertEqual(state.unknownCalls.length, 0, "unknown fixture calls");
}
async function scenarioCancelRetry({ context, state }) {
  const page = await openPage(context, "#/w/strategy");
  await waitForProjectsReady(page);
  await waitForPaneText(page, "strategy-agy-transcript", "Tradeoffs summarized for review.");
  const narrow = await isNarrow(page);
  if (narrow) await selectPane(page, "agy");
  const snapshotPath = `/api/strategy/handoffs/${HANDLES.alphaAgyHandoff}/snapshot`;
  const snapshotBefore = state.requests.filter(
    (entry) => entry.method === "GET" && entry.path === snapshotPath
  ).length;
  queueFault(state, { method: "POST", pathEndsWith: "/prompt", status: 500, detail: "host disconnected" });
  const composer = page.locator('[data-testid="strategy-agy-composer"]');
  await composer.fill("Retry after host disconnect");
  await page.locator('[data-testid="strategy-agy-send"]').click();
  await page.waitForSelector('[data-testid="strategy-agy-uncertain"]', { state: "visible", timeout: 15000 });
  const uncertainText = await textOf(page, "strategy-agy-uncertain");
  assert(uncertainText.includes("Delivery could not be confirmed."), "uncertain notice shown: " + uncertainText);
  const sendError = await textOf(page, "strategy-agy-send-error");
  assert(sendError.includes("host disconnected"), "send failure surfaced: " + sendError);
  assertEqual(state.promptCalls.length, 0, "failed prompt was not delivered");
  const failedPromptReqs = state.requests.filter(
    (entry) => entry.method === "POST" && entry.path.endsWith("/prompt")
  );
  assertEqual(failedPromptReqs.length, 1, "one failed prompt request");
  const idemKey = failedPromptReqs[0].body && failedPromptReqs[0].body.idempotency_key;
  assert(Boolean(idemKey), "failed request carried an idempotency key");
  await poll(
    () =>
      state.requests.filter((entry) => entry.method === "GET" && entry.path === snapshotPath).length > snapshotBefore,
    { label: "snapshot reconciliation after failure" }
  );
  await selectProject(page, "domain-beta");
  await waitForProject(page, "domain-beta");
  await waitForPaneText(page, "strategy-opencode-pane", "Beta notes captured.");
  assertEqual(state.promptCalls.length, 0, "switching to Beta delivered nothing");
  await selectProject(page, "domain-alpha");
  await waitForProject(page, "domain-alpha");
  if (narrow) await selectPane(page, "agy");
  await page.waitForSelector('[data-testid="strategy-agy-uncertain"]', { state: "visible", timeout: 15000 });
  assertEqual(
    await composer.inputValue(),
    "Retry after host disconnect",
    "draft restored after switching away and back"
  );
  await page.locator('[data-testid="strategy-agy-retry"]').click();
  await poll(() => state.promptCalls.length === 1, { label: "retry delivered once" });
  const retryCall = state.promptCalls[0];
  assertEqual(retryCall.idempotency_key, idemKey, "retry reuses the same idempotency key");
  assertEqual(retryCall.prompt, "Retry after host disconnect", "retry prompt text");
  assertEqual(retryCall.handoff_key, HANDLES.alphaAgyHandoff, "retry uses the same handoff");
  assertEqual(retryCall.project, "domain-alpha", "retry stays on Alpha");
  await waitForPaneText(page, "strategy-agy-transcript", "Acknowledged: Retry after host disconnect");
  await poll(async () => (await page.locator('[data-testid="strategy-agy-uncertain"]').count()) === 0, {
    label: "uncertain banner cleared",
  });
  await page.waitForTimeout(300);
  assertEqual(state.promptCalls.length, 1, "no duplicate prompt delivered");
  const transcriptText = await textOf(page, "strategy-agy-transcript");
  const userBubbles = await page
    .locator('[data-testid="strategy-agy-transcript"] article[data-role="user"]')
    .allInnerTexts();
  assertEqual(
    userBubbles.filter((text) => text.includes("Retry after host disconnect")).length,
    1,
    "retry prompt appears once in transcript"
  );
  assertEqual(
    (transcriptText.match(/Acknowledged: Retry after host disconnect/g) || []).length,
    1,
    "retry reply appears once in transcript"
  );
  const promptReqs = state.requests.filter(
    (entry) => entry.method === "POST" && entry.path.endsWith("/prompt")
  );
  assertEqual(promptReqs.length, 2, "one failed and one successful prompt request");
  assertEqual(promptReqs[1].body.idempotency_key, idemKey, "retry request reused the idempotency key");
  const previewKey = opaque("hk1", HANDLES.alphaAgyOriginal + "/handoff");
  await page.locator('[data-testid="strategy-import-open"]').click();
  await page.waitForSelector('[data-testid="strategy-continue-modal"]', { state: "visible", timeout: 15000 });
  const rowSelector = `[data-original-handle="${HANDLES.alphaAgyOriginal}"]`;
  await page.waitForSelector(rowSelector, { timeout: 15000 });
  const row = page.locator(rowSelector);
  await row.locator('[data-testid="strategy-original-import"]').click();
  await page.waitForSelector('[data-testid="strategy-import-preview"]', { state: "visible", timeout: 15000 });
  await page.locator('[data-testid="strategy-import-cancel"]').click();
  await poll(async () => (await page.locator('[data-testid="strategy-import-preview"]').count()) === 0, {
    label: "preview cleared after cancel",
  });
  assertEqual(state.importConfirms, 0, "cancel does not import");
  assert(!state.handoffs[previewKey], "cancel removes the pending handoff");
  await row.locator('[data-testid="strategy-original-import"]').click();
  await page.waitForSelector('[data-testid="strategy-import-preview"]', { state: "visible", timeout: 15000 });
  await page.locator('[data-testid="strategy-import-confirm"]').click();
  await poll(() => state.importConfirms === 1, { label: "retry confirms the import once" });
  await poll(async () => (await page.locator('[data-testid="strategy-import-preview"]').count()) === 0, {
    label: "preview cleared after confirm",
  });
  assertEqual(
    state.projects["domain-alpha"].setups.agy.handoff_key,
    previewKey,
    "setup bound after retry"
  );
  await page.locator('[data-testid="strategy-continue-close"]').click();
  await poll(async () => (await page.locator('[data-testid="strategy-continue-modal"]').count()) === 0, {
    label: "modal closed",
  });
  if (narrow) await selectPane(page, "agy");
  await waitForPaneText(page, "strategy-agy-attribution", "Responding: agy · fixture-model");
  assertEqual(state.unknownCalls.length, 0, "unknown fixture calls");
}

async function scenarioNativeOnlyShortcut({ context, state }) {
  const page = await openPage(context, "#/w/strategy");
  await waitForProjectsReady(page);
  await selectProject(page, "domain-beta");
  await waitForProject(page, "domain-beta");
  await waitForPaneText(page, "strategy-opencode-pane", "Beta notes captured.");
  const narrow = await isNarrow(page);
  if (narrow) await selectPane(page, "agy");
  await page.waitForSelector('[data-testid="strategy-agy-fallback"]', { state: "visible", timeout: 15000 });
  const fallback = await textOf(page, "strategy-agy-fallback");
  assert(
    fallback.includes("This conversation can only be opened in Analyst Two · Companion Client."),
    "native-only heading: " + fallback
  );
  assert(fallback.includes("Native-only conversation"), "native-only reason: " + fallback);
  assert(fallback.includes("Save a private shortcut"), "shortcut action copy: " + fallback);
  assertEqual(await page.locator('[data-testid="strategy-agy-composer"]').count(), 0, "native-only thread has no composer");
  assertEqual(
    await page.locator('[data-testid="strategy-agy-transcript"]').count(),
    0,
    "native-only thread has no transcript"
  );
  assert(
    !(await page.locator("body").innerText()).includes("No messages in this conversation yet."),
    "native-only thread does not fake empty history"
  );
  assertEqual(state.promptCalls.length, 0, "no prompts sent");
  assert(
    !state.requests.some((entry) => entry.method === "POST" && entry.path.endsWith("/prompt")),
    "no prompt requests"
  );
  assert(
    !state.requests.some((entry) => entry.path.startsWith("/api/strategy/workspaces/import")),
    "native-only original is not imported"
  );
  const saveButton = page.locator('[data-testid="strategy-agy-save-shortcut"]');
  await saveButton.click();
  await poll(
    () =>
      state.requests.some(
        (entry) => entry.method === "POST" && entry.path === "/api/strategy/workspaces/shortcuts"
      ),
    { label: "shortcut save request" }
  );
  await poll(() => state.projects["domain-beta"].shortcuts.length === 1, { label: "shortcut stored" });
  const shortcut = state.projects["domain-beta"].shortcuts[0];
  assertEqual(shortcut.client, "agy", "shortcut client");
  assertEqual(shortcut.original_handle, HANDLES.betaAgyOriginal, "shortcut points at the native original");
  assertEqual(shortcut.title, "Beta native thread", "shortcut title");
  await waitForPaneText(page, "strategy-agy-fallback", "Private shortcut saved.");
  if (!narrow) {
    const sidebarText = await page.locator('[data-testid="strategy-view"] aside').first().innerText();
    assert(sidebarText.includes("PRIVATE SHORTCUTS"), "private shortcuts section shown: " + sidebarText);
    assert(sidebarText.includes("Beta native thread"), "saved shortcut listed in sidebar: " + sidebarText);
  }
  await saveButton.click();
  await poll(
    async () => (await page.locator('[data-testid="strategy-agy-fallback"]').innerText()).includes("shortcut already exists"),
    { label: "duplicate shortcut refused" }
  );
  assertEqual(state.projects["domain-beta"].shortcuts.length, 1, "duplicate shortcut not stored");
  assertEqual(state.importConfirms, 0, "no import confirmed");
  assertEqual(state.unknownCalls.length, 0, "unknown fixture calls");
}

async function scenarioAdHocThread({ context, state }) {
  const page = await openPage(context, "#/w/strategy");
  await waitForProjectsReady(page);
  await waitForPaneText(page, "strategy-agy-transcript", "Tradeoffs summarized for review.");
  const narrow = await isNarrow(page);
  const project = state.projects["domain-alpha"];
  const previewKey = opaque("hk1", HANDLES.alphaAgyOriginal + "/handoff");
  const agyBefore = JSON.parse(JSON.stringify(project.setups.agy));
  const originalsBefore = JSON.parse(JSON.stringify(state.originals));
  const messagesBefore = JSON.parse(JSON.stringify(state.messages));
  const agyRowSelector = `[data-original-handle="${HANDLES.alphaAgyOriginal}"]`;

  // (a) cancelling an import changes nothing.
  await page.locator('[data-testid="strategy-import-open"]').click();
  await page.waitForSelector('[data-testid="strategy-continue-modal"]', { state: "visible", timeout: 15000 });
  await page.waitForSelector(agyRowSelector, { timeout: 15000 });
  await page.locator(agyRowSelector).locator('[data-testid="strategy-original-import"]').click();
  await page.waitForSelector('[data-testid="strategy-import-preview"]', { state: "visible", timeout: 15000 });
  await page.locator('[data-testid="strategy-import-cancel"]').click();
  await poll(async () => (await page.locator('[data-testid="strategy-import-preview"]').count()) === 0, {
    label: "preview cleared after cancel",
  });
  assertEqual(state.importConfirms, 0, "cancel never confirms an import");
  assertEqual(
    state.requests.filter((entry) => entry.path === "/api/strategy/workspaces/import/confirm").length,
    0,
    "cancel sends no import confirm request"
  );
  assert(
    state.requests.some((entry) => entry.method === "POST" && entry.path === "/api/strategy/workspaces/import/cancel"),
    "cancel request sent"
  );
  assert(!state.handoffs[previewKey], "cancel removed the pending handoff");
  assertEqual(JSON.stringify(project.setups.agy), JSON.stringify(agyBefore), "cancel left the setup unchanged");

  // (b) importing the same original twice does not duplicate history.
  const authorshipBefore = project.authorship.length;
  await page.locator(agyRowSelector).locator('[data-testid="strategy-original-import"]').click();
  await page.waitForSelector('[data-testid="strategy-import-preview"]', { state: "visible", timeout: 15000 });
  await page.locator('[data-testid="strategy-import-confirm"]').click();
  await poll(() => state.importConfirms === 1, { label: "first import confirmed" });
  await poll(async () => (await page.locator('[data-testid="strategy-import-preview"]').count()) === 0, {
    label: "preview cleared after first confirm",
  });
  await poll(async () => (await textOf(page, "strategy-continue-notice")).includes("Import confirmed."), {
    label: "import confirmation notice",
  });
  assertEqual(project.setups.agy.handoff_key, previewKey, "imported handoff bound to agy");
  assertEqual(project.authorship.length, authorshipBefore + 1, "first import adds one authorship entry");
  assertEqual(
    project.authorship.filter((entry) => entry.session_handle === previewKey).length,
    1,
    "one authorship entry for the imported handoff"
  );
  await page.locator(agyRowSelector).locator('[data-testid="strategy-original-import"]').click();
  await page.waitForSelector('[data-testid="strategy-import-preview"]', { state: "visible", timeout: 15000 });
  await page.locator('[data-testid="strategy-import-confirm"]').click();
  await poll(() => state.importConfirms === 2, { label: "duplicate import handled" });
  await poll(async () => (await page.locator('[data-testid="strategy-import-preview"]').count()) === 0, {
    label: "preview cleared after duplicate confirm",
  });
  assertEqual(project.authorship.length, authorshipBefore + 1, "duplicate import adds no history");
  assertEqual(
    project.authorship.filter((entry) => entry.session_handle === previewKey).length,
    1,
    "duplicate import keeps a single authorship entry"
  );
  assertEqual(project.setups.agy.handoff_key, previewKey, "duplicate import keeps the same setup");
  assertEqual(state.handoffs[previewKey].imported, true, "handoff remains imported");
  await page.locator('[data-testid="strategy-continue-close"]').click();
  await poll(async () => (await page.locator('[data-testid="strategy-continue-modal"]').count()) === 0, {
    label: "modal closed after imports",
  });

  // (c) starting a new private conversation changes nothing server-side.
  const preferredBefore = JSON.parse(JSON.stringify(project.preferred));
  const shareBefore = JSON.parse(JSON.stringify(state.share));
  const nonGetBefore = state.requests.filter((entry) => entry.method !== "GET").length;
  if (!narrow) {
    await page.locator('[data-testid="strategy-new-opencode"]').click();
    await page.waitForSelector('[data-testid="strategy-continue-modal"]', { state: "visible", timeout: 15000 });
    const modalText = await textOf(page, "strategy-continue-modal");
    assert(
      modalText.includes("Start a new conversation in Desktop Client, then use Scan to find it here. Nothing is created for you."),
      "new conversation copy: " + modalText
    );
    await page.waitForSelector(`[data-original-handle="${HANDLES.alphaOpencodeOriginal}"]`, { timeout: 15000 });
    assertEqual(
      await page.locator(agyRowSelector).count(),
      0,
      "new opencode conversation filters originals to the client"
    );
    await page.locator('[data-testid="strategy-continue-close"]').click();
    await poll(async () => (await page.locator('[data-testid="strategy-continue-modal"]').count()) === 0, {
      label: "new conversation modal closed",
    });
  } else {
    assertEqual(await page.locator('[data-testid="strategy-new-opencode"]').count(), 0, "narrow layout hides sidebar actions");
  }
  assertEqual(JSON.stringify(project.preferred), JSON.stringify(preferredBefore), "new conversation leaves preferred unchanged");
  assertEqual(JSON.stringify(state.share), JSON.stringify(shareBefore), "new conversation creates no share");
  assertEqual(
    state.requests.filter((entry) => entry.method !== "GET").length,
    nonGetBefore,
    "new conversation sends no mutating request"
  );

  // (d) unlinking removes the setup without touching native data.
  await page.locator('[data-testid="strategy-import-open"]').click();
  await page.waitForSelector('[data-testid="strategy-continue-modal"]', { state: "visible", timeout: 15000 });
  const opencodeSetupSelector = '[data-testid="strategy-connected-setup"][data-client="opencode"]';
  await page.waitForSelector(opencodeSetupSelector, { timeout: 15000 });
  const originalsBeforeUnlink = JSON.parse(JSON.stringify(state.originals));
  const messagesBeforeUnlink = JSON.parse(JSON.stringify(state.messages));
  await page.locator(opencodeSetupSelector).locator('[data-testid="strategy-unlink"]').click();
  await page.waitForSelector(
    `${opencodeSetupSelector} [data-testid="strategy-unlink-confirm"]`,
    { state: "visible", timeout: 15000 }
  );
  await page.locator(opencodeSetupSelector).locator('[data-testid="strategy-unlink-confirm"]').click();
  await poll(() => !project.setups.opencode, { label: "opencode setup unlinked" });
  await poll(async () => (await textOf(page, "strategy-continue-notice")).includes("Desktop Client unlinked."), {
    label: "unlink notice shown",
  });
  assertEqual(project.setups.agy.handoff_key, previewKey, "unlink leaves the other client connected");
  assertEqual(JSON.stringify(state.originals), JSON.stringify(originalsBeforeUnlink), "unlink leaves originals untouched");
  assertEqual(JSON.stringify(state.messages), JSON.stringify(messagesBeforeUnlink), "unlink leaves native messages untouched");
  await page.locator('[data-testid="strategy-continue-close"]').click();
  await poll(async () => (await page.locator('[data-testid="strategy-continue-modal"]').count()) === 0, {
    label: "modal closed after unlink",
  });
  if (narrow) await selectPane(page, "opencode");
  const opencodePaneText = await textOf(page, "strategy-opencode-pane");
  assert(
    opencodePaneText.includes("No Analyst One · Desktop Client conversation connected"),
    "unlinked pane shows connect prompt: " + opencodePaneText
  );
  assert(!opencodePaneText.includes("Outline the Alpha architecture."), "unlinked pane drops old transcript");
  assertEqual(
    await page.locator(`[data-testid="opencode-native-pane"][data-session-id="${HANDLES.alphaOpencode}"]`).count(),
    0,
    "old opencode session pane removed"
  );
  assertEqual(state.unknownCalls.length, 0, "unknown fixture calls");
}

async function scenarioReplaceOneConversation({ context, state }) {
  const page = await openPage(context, "#/w/strategy");
  await waitForProjectsReady(page);
  await waitForPaneText(page, "strategy-agy-transcript", "Tradeoffs summarized for review.");
  const narrow = await isNarrow(page);
  if (narrow) await selectPane(page, "agy");
  const composer = page.locator('[data-testid="strategy-agy-composer"]');
  await composer.fill("draft survives replace");

  const project = state.projects["domain-alpha"];
  const beforeOpencode = JSON.parse(JSON.stringify(project.setups.opencode));
  const beforeAgy = JSON.parse(JSON.stringify(project.setups.agy));
  const beforePreferred = JSON.parse(JSON.stringify(project.preferred));
  const beforeAuthorshipLen = project.authorship.length;

  await page.locator('[data-testid="strategy-import-open"]').click();
  await page.waitForSelector('[data-testid="strategy-continue-modal"]', { state: "visible", timeout: 15000 });
  const rowSelector = `[data-original-handle="${HANDLES.alphaOpencodeOriginal}"]`;
  await page.waitForSelector(rowSelector, { timeout: 15000 });
  const row = page.locator(rowSelector);
  assertEqual(await row.locator('[data-testid="strategy-original-replace"]').count(), 1, "replace action offered for connected client");

  state.revision += 1;
  await row.locator('[data-testid="strategy-original-replace"]').click();
  await page.waitForSelector('[data-testid="strategy-continue-error"]', { state: "visible", timeout: 15000 });
  const staleError = await textOf(page, "strategy-continue-error");
  assert(staleError.includes("stale revision"), "stale revision refused: " + staleError);
  assertEqual(project.setups.opencode.session_handle, beforeOpencode.session_handle, "stale replace left setup unchanged");
  assertEqual(project.authorship.length, beforeAuthorshipLen, "stale replace added no authorship");
  assertEqual(
    project.authorship.find((entry) => entry.session_handle === beforeOpencode.session_handle).replaced_at,
    "",
    "stale replace marked nothing replaced"
  );

  const workspaceGetsBefore = state.requests.filter(
    (entry) => entry.method === "GET" && entry.path === "/api/strategy/workspaces"
  ).length;
  await page.locator('[data-testid="strategy-originals-scan"]').click();
  await poll(
    () =>
      state.requests.filter((entry) => entry.method === "GET" && entry.path === "/api/strategy/workspaces").length >
      workspaceGetsBefore,
    { label: "workspace refreshed after scan" }
  );
  await poll(
    async () => (await page.locator('[data-testid="strategy-originals-scan"]').innerText()).trim() === "Scan",
    { label: "scan completed" }
  );
  await page.waitForSelector(rowSelector, { timeout: 15000 });
  const getsBeforeReplace = state.requests.filter(
    (entry) => entry.method === "GET" && entry.path === "/api/strategy/workspaces"
  ).length;
  await page.locator(rowSelector).locator('[data-testid="strategy-original-replace"]').click();
  await poll(
    () => project.setups.opencode.session_handle !== beforeOpencode.session_handle,
    { label: "opencode conversation replaced" }
  );
  await poll(
    () =>
      state.requests.filter((entry) => entry.method === "GET" && entry.path === "/api/strategy/workspaces").length >
      getsBeforeReplace,
    { label: "workspace refreshed after replace" }
  );
  await poll(
    async () => (await page.locator('[data-testid="strategy-continue-notice"]').count()) > 0 &&
      (await textOf(page, "strategy-continue-notice")).includes("Conversation replaced."),
    { label: "replace notice shown" }
  );
  const afterOpencode = project.setups.opencode;
  const newHandle = afterOpencode.session_handle;
  assert(newHandle !== beforeOpencode.session_handle, "replace produced a new session handle");
  assertEqual(afterOpencode.mode, "direct_resume", "replacement stays direct resume");
  assertEqual(afterOpencode.title, "Alpha desktop original", "replacement uses the chosen original");
  const previousAuthorship = project.authorship.find((entry) => entry.session_handle === beforeOpencode.session_handle);
  assert(Boolean(previousAuthorship), "previous authorship entry retained");
  assert(Boolean(previousAuthorship.replaced_at), "previous authorship entry marked replaced_at");
  assertEqual(previousAuthorship.replaced_by, newHandle, "previous authorship points at replacement");
  assertEqual(project.authorship.length, beforeAuthorshipLen + 1, "new authorship entry added");
  const newAuthorship = project.authorship.find((entry) => entry.session_handle === newHandle);
  assert(Boolean(newAuthorship), "new authorship entry recorded");
  assertEqual(newAuthorship.client, "opencode", "new authorship client");
  assertEqual(newAuthorship.replaced_at, "", "new authorship not marked replaced");
  assertEqual(JSON.stringify(project.setups.agy), JSON.stringify(beforeAgy), "other client setup unchanged");
  assertEqual(JSON.stringify(project.preferred), JSON.stringify(beforePreferred), "preferred clients unchanged");

  const staleSessionHandle = newHandle;
  const nextRevision = state.revision;
  project.setups.opencode.session_handle = beforeOpencode.session_handle;
  await page.locator(rowSelector).locator('[data-testid="strategy-original-replace"]').click();
  await page.waitForSelector('[data-testid="strategy-continue-error"]', { state: "visible", timeout: 15000 });
  const staleSessionError = await textOf(page, "strategy-continue-error");
  assert(staleSessionError.includes("stale session"), "stale session handle refused: " + staleSessionError);
  assertEqual(project.setups.opencode.session_handle, beforeOpencode.session_handle, "stale session replace changed nothing");
  assertEqual(project.authorship.length, beforeAuthorshipLen + 1, "stale session replace added no authorship");
  assertEqual(state.revision, nextRevision, "stale session replace did not bump revision");
  project.setups.opencode.session_handle = staleSessionHandle;

  await page.locator('[data-testid="strategy-continue-close"]').click();
  await poll(async () => (await page.locator('[data-testid="strategy-continue-modal"]').count()) === 0, {
    label: "modal closed",
  });
  if (narrow) await selectPane(page, "agy");
  assertEqual(await composer.inputValue(), "draft survives replace", "typed draft survives replacement");
  assertEqual(state.unknownCalls.length, 0, "unknown fixture calls");
}

async function scenarioIndependentAnswers({ context, state }) {
  const page = await openPage(context, "#/w/strategy");
  await waitForProjectsReady(page);
  await waitForPaneText(page, "strategy-agy-transcript", "Tradeoffs summarized for review.");
  await page.locator('[data-testid="strategy-import-open"]').click();
  await page.waitForSelector('[data-testid="strategy-continue-modal"]', { state: "visible", timeout: 15000 });
  const modal = page.locator('[data-testid="strategy-continue-modal"]');
  const stanceSelect = modal.locator('[data-testid="strategy-share-position"]');
  assertEqual(await stanceSelect.inputValue(), "", "share stance defaults to none");
  const defaultStanceLabel = await stanceSelect.locator("option:checked").innerText();
  assert(
    defaultStanceLabel.includes("None") && defaultStanceLabel.includes("non-voting"),
    "default stance is none/non-voting: " + defaultStanceLabel
  );
  state.share.disconnectedRecipients = ["analyst-two"];
  const finding = "Alpha finding: latency baseline revised";
  await modal.locator('[data-testid="strategy-share-finding"]').fill(finding);
  const alphaRecipients = modal.locator('label').filter({ hasText: "analyst-one" }).locator('input[type="checkbox"]');
  const secondRecipient = modal.locator('label').filter({ hasText: "analyst-two" }).locator('input[type="checkbox"]');
  assertEqual(await alphaRecipients.count(), 1, "analyst-one recipient option shown");
  assertEqual(await secondRecipient.count(), 1, "analyst-two recipient option shown");
  await alphaRecipients.check();
  await secondRecipient.check();
  await stanceSelect.selectOption("amend");
  await modal.locator('[data-testid="strategy-share-preview"]').click();
  await page.waitForSelector('[data-testid="strategy-share-consent"]', { state: "visible", timeout: 15000 });
  const consent = await textOf(page, "strategy-share-consent");
  assert(consent.includes("Recipients: analyst-one, analyst-two"), "consent shows recipients: " + consent);
  assert(consent.includes("Finding: " + finding), "consent shows finding: " + consent);
  assert(consent.includes("Stance: amend"), "consent shows stance: " + consent);
  assert(consent.includes("Consent required: yes"), "consent requires explicit consent: " + consent);
  assert(consent.includes("One-time share only; no standing subscription is created."), "consent one-time copy: " + consent);
  assertEqual(state.share.previews, 1, "one share preview requested");
  const alphaPreviewRequest = state.requests
    .filter((entry) => entry.path === "/api/strategy/workspaces/share/preview")
    .pop();
  assertEqual(alphaPreviewRequest.body.position, "amend", "preview sends selected stance");
  await modal.locator('[data-testid="strategy-share-confirm"]').click();
  await page.waitForSelector('[data-testid="strategy-share-notice"]', { state: "visible", timeout: 15000 });
  const notice = await textOf(page, "strategy-share-notice");
  assertEqual(notice, "Finding shared once. No standing subscription was created.", "share notice copy");
  assertEqual(state.share.deliveries.length, 1, "one delivery created");
  assertEqual(state.share.notifications.length, 1, "one notification created");
  const firstDelivery = state.share.deliveries[0];
  assertEqual(firstDelivery.project, "domain-alpha", "delivery belongs to Alpha");
  assertEqual(firstDelivery.finding, finding, "delivery carries finding");
  assertEqual(firstDelivery.one_time, true, "delivery is one-time");
  assertEqual(firstDelivery.standing_subscription, false, "delivery creates no standing subscription");
  assertEqual(firstDelivery.consent, true, "delivery recorded consent");
  assertEqual(firstDelivery.recipients.join(","), "analyst-one,analyst-two", "delivery recipients");
  assertEqual(state.share.notifications[0].recipients.join(","), "analyst-one,analyst-two", "notification recipients");
  assertEqual(state.share.confirms, 1, "one confirm request");
  await page.waitForSelector('[data-testid="strategy-share-statuses"]', { state: "visible", timeout: 15000 });
  const statusText = await textOf(page, "strategy-share-statuses");
  assert(statusText.includes("Published"), "status shows Published: " + statusText);
  assert(statusText.includes("Delivered"), "status shows Delivered: " + statusText);
  assert(statusText.includes("Invited"), "status shows Invited: " + statusText);
  const alphaRows = await modal
    .locator('[data-testid="strategy-share-status-row"]')
    .evaluateAll((rows) =>
      rows.map((row) => ({
        recipient: row.getAttribute("data-recipient"),
        status: row.getAttribute("data-status"),
      }))
    );
  assertEqual(
    alphaRows.map((row) => `${row.recipient}:${row.status}`).join(","),
    "analyst-one:delivered,analyst-two:invited",
    "confirmed recipient statuses"
  );
  assert(
    !statusText.includes("sh1_") && !statusText.includes("hk1_"),
    "status panel shows no session handles: " + statusText
  );
  await modal.locator('[data-testid="strategy-share-refresh"]').click();
  await poll(
    async () => {
      const rows = await modal
        .locator('[data-testid="strategy-share-status-row"]')
        .evaluateAll((items) =>
          items.map((row) => ({
            recipient: row.getAttribute("data-recipient"),
            status: row.getAttribute("data-status"),
          }))
        );
      return rows.some((row) => row.recipient === "analyst-one" && row.status === "answered");
    },
    { label: "share readback marks recipient answered" }
  );
  const readbackText = await textOf(page, "strategy-share-statuses");
  assert(readbackText.includes("Answered"), "readback shows Answered: " + readbackText);
  assert(
    readbackText.includes("Independent reply from analyst-one."),
    "readback shows reply summary: " + readbackText
  );
  assertEqual(state.share.readbacks, 1, "one share readback requested");
  const sharePayloads = state.requests
    .filter((entry) => entry.path.includes("/workspaces/share"))
    .map((entry) => JSON.stringify(entry.body || {}));
  assert(sharePayloads.length >= 3, "share preview/confirm/readback requests captured: " + sharePayloads.length);
  const domNow = await page.content();
  for (const canary of RAW_CANARIES) {
    assert(!sharePayloads.some((payload) => payload.includes(canary)), "raw session id in share payload: " + canary);
    assert(!domNow.includes(canary), "raw session id in share UI: " + canary);
  }
  assert(
    !sharePayloads.some((payload) => payload.includes("session_handle") || payload.includes("handoff_key")),
    "share payloads carry no session handles"
  );

  const page2 = await openPage(context, "#/w/strategy");
  await waitForProjectsReady(page2);
  await waitForPaneText(page2, "strategy-agy-transcript", "Tradeoffs summarized for review.");
  await page2.locator('[data-testid="strategy-import-open"]').click();
  await page2.waitForSelector('[data-testid="strategy-continue-modal"]', { state: "visible", timeout: 15000 });
  const modal2 = page2.locator('[data-testid="strategy-continue-modal"]');
  await modal2.locator('[data-testid="strategy-share-finding"]').fill(finding);
  await modal2.locator('label').filter({ hasText: "analyst-one" }).locator('input[type="checkbox"]').check();
  await modal2.locator('label').filter({ hasText: "analyst-two" }).locator('input[type="checkbox"]').check();
  await modal2.locator('[data-testid="strategy-share-preview"]').click();
  await page2.waitForSelector('[data-testid="strategy-share-consent"]', { state: "visible", timeout: 15000 });
  await modal2.locator('[data-testid="strategy-share-confirm"]').click();
  await page2.waitForSelector('[data-testid="strategy-share-notice"]', { state: "visible", timeout: 15000 });
  await poll(() => state.share.duplicateConfirms >= 1, { label: "duplicate share confirm detected" });
  assertEqual(state.share.deliveries.length, 1, "duplicate share creates no second delivery");
  assertEqual(state.share.notifications.length, 1, "duplicate share creates no second notification");
  assertEqual(state.share.confirms, 2, "second confirm request recorded");
  assertEqual(state.share.deliveries[0].one_time, true, "existing delivery stays one-time");
  assertEqual(state.share.deliveries[0].standing_subscription, false, "existing delivery has no standing subscription");

  await modal2.locator('[data-testid="strategy-continue-close"]').click();
  await poll(async () => (await page2.locator('[data-testid="strategy-continue-modal"]').count()) === 0, {
    label: "second page modal closed",
  });
  await selectProject(page2, "domain-beta");
  await waitForProject(page2, "domain-beta");
  await page2.locator('[data-testid="strategy-import-open"]').click();
  await page2.waitForSelector('[data-testid="strategy-continue-modal"]', { state: "visible", timeout: 15000 });
  const modal3 = page2.locator('[data-testid="strategy-continue-modal"]');
  state.share.failRecipients = ["analyst-one"];
  const betaFinding = "Beta finding: independent share";
  await modal3.locator('[data-testid="strategy-share-finding"]').fill(betaFinding);
  await modal3.locator('label').filter({ hasText: "analyst-one" }).locator('input[type="checkbox"]').check();
  await modal3.locator('[data-testid="strategy-share-preview"]').click();
  await page2.waitForSelector('[data-testid="strategy-share-consent"]', { state: "visible", timeout: 15000 });
  const betaConsent = await textOf(page2, "strategy-share-consent");
  assert(betaConsent.includes("Recipients: analyst-one"), "Beta consent shows selected recipient: " + betaConsent);
  assert(!betaConsent.includes("analyst-two"), "Beta consent excludes unselected recipient: " + betaConsent);
  await modal3.locator('[data-testid="strategy-share-confirm"]').click();
  await page2.waitForSelector('[data-testid="strategy-share-notice"]', { state: "visible", timeout: 15000 });
  await page2.waitForSelector('[data-testid="strategy-share-statuses"]', { state: "visible", timeout: 15000 });
  const betaStatusText = await textOf(page2, "strategy-share-statuses");
  assert(betaStatusText.includes("Published"), "Beta status shows Published: " + betaStatusText);
  assert(betaStatusText.includes("Failed"), "Beta status shows Failed: " + betaStatusText);
  assert(betaStatusText.includes("dispatch_failed"), "Beta status shows failure reason: " + betaStatusText);
  assertEqual(state.share.deliveries.length, 2, "Beta share creates an independent delivery");
  assertEqual(state.share.notifications.length, 2, "Beta share creates an independent notification");
  const betaDelivery = state.share.deliveries[1];
  assertEqual(betaDelivery.project, "domain-beta", "Beta delivery belongs to Beta");
  assertEqual(betaDelivery.finding, betaFinding, "Beta delivery carries Beta finding");
  assertEqual(betaDelivery.recipients.join(","), "analyst-one", "Beta delivery recipients");
  assertEqual(betaDelivery.one_time, true, "Beta delivery is one-time");
  assertEqual(betaDelivery.standing_subscription, false, "Beta delivery has no standing subscription");
  assertEqual(state.share.deliveries[0].finding, finding, "Alpha delivery unchanged");
  assertEqual(state.share.deliveries[0].project, "domain-alpha", "Alpha delivery still on Alpha");
  assertEqual(state.unknownCalls.length, 0, "unknown fixture calls");
}

async function scenarioLaterCorrection({ context, state }) {
  const page = await openPage(context, "#/w/strategy/discussions");
  await page.waitForSelector('[data-testid="strategy-companion-rail"]', { timeout: 15000 });
  assertEqual(
    await page.locator('[data-testid="strategy-companion-rail"]').getAttribute("data-collapsed"),
    "false",
    "discussions deep link reveals the companion rail"
  );
  const topicEntrySelector = `[data-testid="strategy-companion-discussion"][data-topic-id="${HANDLES.alphaTopic}"]`;
  await page.waitForSelector(topicEntrySelector, { timeout: 15000 });
  const listText = await page.locator('[data-testid="strategy-companion-discussion-list"]').innerText();
  assert(!listText.includes("trial-disposable"), "disposable discussion hidden from list: " + listText);
  assert(listText.includes("Alpha architecture discussion"), "Alpha topic listed");
  const hashBeforeTopic = await page.evaluate(() => window.location.hash);
  await page.locator(topicEntrySelector).locator('[data-testid="strategy-companion-open-topic"]').click();
  await page.waitForSelector('[data-testid="strategy-topic-reader"]', { timeout: 15000 });
  assertEqual(
    await page.evaluate(() => window.location.hash),
    hashBeforeTopic,
    "opening a topic in the rail does not navigate away"
  );
  await waitForPaneText(page, "strategy-topic-title", "Alpha architecture discussion");
  await page.waitForSelector('[data-testid="strategy-topic-forum-late-correction"]', { state: "visible", timeout: 15000 });
  const lateText = await page.locator('[data-testid="strategy-topic-forum-late-correction"]').first().innerText();
  assert(lateText.includes("Late correction"), "late correction labeled: " + lateText);
  assert(lateText.includes("Analyst Two"), "late correction attribution: " + lateText);
  assert(lateText.includes("Correction: latency baseline revised after synthesis."), "late correction text: " + lateText);
  assert(lateText.includes("Measured after synthesis"), "late correction reason: " + lateText);
  assert(!lateText.includes("Covered reply: baseline confirmed in the first take."), "late correction not mixed with covered reply");
  const readerText = await textOf(page, "strategy-topic-reader");
  assert(readerText.includes("Covered reply: baseline confirmed in the first take."), "covered reply retained separately");
  assert(readerText.includes("Synthesis v2 current baseline for Alpha."), "current synthesis shown");
  const checkpointBefore = await textOf(page, "strategy-topic-checkpoint");
  assert(checkpointBefore.includes("No checkpoint pinned"), "checkpoint state shown: " + checkpointBefore);
  await page.locator('[data-testid="strategy-topic-set-checkpoint"]').click();
  await poll(
    () => state.requests.some((entry) => entry.path === `/api/strategy/topics/${HANDLES.alphaTopic}` && entry.query && entry.query.get("since_revision") === "6"),
    { label: "topic reloaded at checkpoint revision 6" }
  );
  await poll(async () => (await textOf(page, "strategy-topic-checkpoint")).includes("Checkpoint revision 6"), {
    label: "checkpoint revision retained",
  });
  assert(
    (await page.locator('[data-testid="strategy-topic-forum-late-correction"]').count()) >= 1,
    "late correction retained at checkpoint"
  );
  await page.locator('[data-testid="strategy-reader-tab-history"]').click();
  await page.waitForSelector('[data-testid="strategy-topic-history"]', { state: "visible", timeout: 15000 });
  const historyText = await page.locator('[data-testid="strategy-topic-history"]').innerText();
  assert(historyText.includes("Synthesis v1 prior baseline for Alpha."), "prior synthesis version retained: " + historyText);
  assert(historyText.includes("Synthesis v2 current baseline for Alpha."), "current synthesis version retained: " + historyText);
  await page.locator('[data-testid="strategy-reader-tab-evidence"]').click();
  await page.waitForSelector('[data-testid="strategy-topic-evidence"]', { state: "visible", timeout: 15000 });
  const evidenceText = await textOf(page, "strategy-topic-evidence");
  assert(evidenceText.includes("Alpha latency benchmark"), "evidence retained: " + evidenceText);
  assert(evidenceText.includes("Alpha architecture map v2"), "synthesis evidence retained: " + evidenceText);
  await page.locator('[data-testid="strategy-reader-tab-decisions"]').click();
  await page.waitForSelector('[data-testid="strategy-topic-decisions"]', { state: "visible", timeout: 15000 });
  const topicAccepted = await textOf(page, "strategy-topic-decisions");
  const topicProposals = await textOf(page, "strategy-topic-proposals");
  assert(topicAccepted.includes("Accept Alpha architecture"), "topic accepted decision shown: " + topicAccepted);
  assert(!topicAccepted.includes("Propose Alpha fallback"), "proposal not listed as accepted in topic reader");
  assert(topicProposals.includes("Propose Alpha fallback"), "topic proposal shown separately: " + topicProposals);

  const paired = await openPage(context, "#/w/strategy");
  await waitForProjectsReady(paired);
  const narrow = await isNarrow(paired);
  if (narrow) {
    await paired.locator('[data-testid="strategy-pane-shared"]').click();
  } else if ((await paired.locator('[data-testid="strategy-companion-rail"]').getAttribute("data-collapsed")) === "true") {
    await paired.locator('[data-testid="strategy-companion-collapse"]').click();
  }
  await paired.locator('[data-testid="strategy-companion-tab-decisions"]').click();
  await paired.waitForSelector('[data-testid="strategy-companion-decisions-accepted"]', { state: "visible", timeout: 15000 });
  const acceptedText = await textOf(paired, "strategy-companion-decisions-accepted");
  assert(acceptedText.includes("Accept Alpha architecture"), "accepted decision shown: " + acceptedText);
  assert(!acceptedText.includes("Propose Alpha fallback"), "proposal not in accepted section: " + acceptedText);
  assert(!acceptedText.includes("Open Alpha question"), "unknown status not in accepted section: " + acceptedText);
  const proposalsText = await textOf(paired, "strategy-companion-decisions-proposals");
  assert(proposalsText.includes("Propose Alpha fallback"), "proposal shown in proposals section: " + proposalsText);
  assert(!proposalsText.includes("Accept Alpha architecture"), "accepted decision not in proposals section");
  const unknownText = await textOf(paired, "strategy-companion-decisions-unknown");
  assert(unknownText.includes("Open Alpha question"), "unknown decision shown: " + unknownText);
  assert(unknownText.includes("Status not recorded; not inferred from agreement or silence."), "unknown status not inferred: " + unknownText);
  assert(!unknownText.includes("Accept Alpha architecture"), "accepted decision not in unknown section");
  const railText = await textOf(paired, "strategy-companion-rail");
  assert(!railText.includes("trial-disposable"), "disposable decision hidden from rail");
  assert(!railText.includes("Disposable decision must stay hidden"), "disposable decision body hidden from rail");
  assertEqual(state.unknownCalls.length, 0, "unknown fixture calls");
}

async function scenarioMismatchedRevokedTarget({ context, state }) {
  const page = await openPage(context, "#/w/strategy");
  await waitForProjectsReady(page);
  await waitForPaneText(page, "strategy-agy-transcript", "Tradeoffs summarized for review.");
  const narrow = await isNarrow(page);
  if (narrow) await selectPane(page, "agy");
  const composer = page.locator('[data-testid="strategy-agy-composer"]');
  await composer.fill("Alpha private draft stays Alpha");

  const betaMessagesBefore = JSON.parse(JSON.stringify(state.messages[HANDLES.betaOpencode]));
  state.deniedTargets = [HANDLES.betaOpencode];
  const requestsBeforeSwitch = state.requests.length;
  await selectProject(page, "domain-beta");
  await waitForProject(page, "domain-beta");
  if (narrow) await selectPane(page, "opencode");
  await poll(
    () =>
      state.requests.some(
        (entry) => entry.method === "GET" && entry.path === `/api/strategy/sessions/${HANDLES.betaOpencode}`
      ),
    { label: "denied Beta session read attempted" }
  );
  await page.waitForSelector('[data-testid="session-error-banner"]', { state: "visible", timeout: 15000 });
  const deniedRead = await textOf(page, "session-error-banner");
  assert(
    deniedRead.includes("Target is mismatched or revoked for this project."),
    "denied read surfaced in UI: " + deniedRead
  );
  const switchRequests = state.requests.slice(requestsBeforeSwitch);
  const foreignTargets = [
    HANDLES.alphaOpencode,
    HANDLES.alphaAgy,
    HANDLES.alphaAgyHandoff,
    HANDLES.alphaOpencodeHandoff,
    HANDLES.gammaOpencode,
    HANDLES.gammaAgy,
    HANDLES.gammaOpencodeHandoff,
    HANDLES.gammaAgyHandoff,
  ];
  for (const entry of switchRequests) {
    for (const handle of foreignTargets) {
      assert(!entry.path.includes(handle), "no fallback request to another project: " + entry.path);
    }
  }
  const betaRequests = switchRequests.filter((entry) => entry.path.startsWith("/api/strategy/sessions/"));
  assert(betaRequests.length >= 1, "denied session request recorded");
  for (const entry of betaRequests) {
    assert(
      entry.path === `/api/strategy/sessions/${HANDLES.betaOpencode}` ||
        entry.path.startsWith(`/api/strategy/sessions/${HANDLES.betaOpencode}/`),
      "session traffic stays on the denied Beta handle: " + entry.path
    );
  }
  assertEqual(state.promptCalls.length, 0, "denied project sent no prompt");
  const betaDom = await page.content();
  assert(!betaDom.includes("Alpha private draft stays Alpha"), "Alpha draft not shown on Beta DOM");
  assert(!betaDom.includes("Outline the Alpha architecture."), "Alpha transcript not shown on Beta DOM");
  assertEqual(JSON.stringify(state.messages[HANDLES.betaOpencode]), JSON.stringify(betaMessagesBefore), "Beta native messages unchanged");
  const betaStored = await page.evaluate(() => JSON.stringify(window.localStorage));
  const betaUrls = state.allRequests.map((entry) => entry.url).join(" ");
  for (const canary of RAW_CANARIES) {
    assert(!betaDom.includes(canary), "raw native canary in Beta DOM: " + canary);
    assert(!betaStored.includes(canary), "raw native canary in localStorage: " + canary);
    assert(!betaUrls.includes(canary), "raw native canary in request URL: " + canary);
  }

  await selectProject(page, "domain-alpha");
  await waitForProject(page, "domain-alpha");
  if (narrow) await selectPane(page, "agy");
  await waitForPaneText(page, "strategy-agy-transcript", "Tradeoffs summarized for review.");
  const pendingDraft = "Pending note for revoked target";
  await composer.fill(pendingDraft);
  state.deniedTargets = [HANDLES.alphaAgyHandoff];
  const requestsBeforeSend = state.requests.length;
  await page.locator('[data-testid="strategy-agy-send"]').click();
  await page.waitForSelector('[data-testid="strategy-agy-send-error"]', { state: "visible", timeout: 15000 });
  const sendError = await textOf(page, "strategy-agy-send-error");
  assert(
    sendError.includes("Target is mismatched or revoked for this project."),
    "denied send surfaced in UI: " + sendError
  );
  await page.waitForSelector('[data-testid="strategy-agy-uncertain"]', { state: "visible", timeout: 15000 });
  assertEqual(state.promptCalls.length, 0, "revoked target delivered nothing");
  assertEqual(await composer.inputValue(), pendingDraft, "pending draft stays local after denial");
  const sendRequests = state.requests.slice(requestsBeforeSend);
  const promptRequests = sendRequests.filter((entry) => entry.method === "POST" && entry.path.endsWith("/prompt"));
  assert(promptRequests.length >= 1, "denied prompt attempt recorded");
  for (const entry of promptRequests) {
    assertEqual(
      entry.path,
      `/api/strategy/handoffs/${HANDLES.alphaAgyHandoff}/prompt`,
      "prompt only targets the revoked handoff"
    );
  }
  const foreignSendHandles = [
    HANDLES.betaOpencode,
    HANDLES.betaAgy,
    HANDLES.betaOpencodeHandoff,
    HANDLES.gammaOpencode,
    HANDLES.gammaAgy,
    HANDLES.gammaOpencodeHandoff,
    HANDLES.gammaAgyHandoff,
  ];
  for (const entry of sendRequests) {
    for (const handle of foreignSendHandles) {
      assert(!entry.path.includes(handle), "no fallback request to another project after denial: " + entry.path);
    }
    if (entry.method !== "GET") {
      assert(
        !entry.path.includes("/workspaces/share") &&
          !entry.path.includes("/workspaces/preferred") &&
          !entry.path.includes("/workspaces/import/confirm") &&
          !entry.path.includes("/handoffs/confirm"),
        "denied send triggers no unrelated mutation: " + entry.path
      );
    }
  }
  assertEqual(state.share.deliveries.length, 0, "denied send created no share delivery");
  assertEqual(state.share.notifications.length, 0, "denied send created no share notification");

  await selectProject(page, "domain-beta");
  await waitForProject(page, "domain-beta");
  if (narrow) await selectPane(page, "opencode");
  const betaAfterDom = await page.content();
  assert(!betaAfterDom.includes(pendingDraft), "pending draft never appears in another project DOM");
  assert(!betaAfterDom.includes("Alpha private draft stays Alpha"), "Alpha draft never appears in another project DOM");
  assertEqual(JSON.stringify(state.messages[HANDLES.betaOpencode]), JSON.stringify(betaMessagesBefore), "Beta native messages untouched by denied send");
  const storedAfter = await page.evaluate(() => JSON.stringify(window.localStorage));
  const urlsAfter = state.allRequests.map((entry) => entry.url).join(" ");
  for (const canary of RAW_CANARIES) {
    assert(!betaAfterDom.includes(canary), "raw native canary in DOM after denial: " + canary);
    assert(!storedAfter.includes(canary), "raw native canary in localStorage after denial: " + canary);
    assert(!urlsAfter.includes(canary), "raw native canary in request URL after denial: " + canary);
  }
  assertEqual(state.unknownCalls.length, 0, "unknown fixture calls");
}

async function scenarioSendPrivately({ context, state }) {
  const errors = [];
  const page = await openPage(context, "#/w/strategy");
  page.on("pageerror", (err) => errors.push(err.message));
  await waitForProjectsReady(page);
  await waitForPaneText(page, "strategy-agy-transcript", "Tradeoffs summarized for review.");
  const narrow = await isNarrow(page);
  if (narrow) await selectPane(page, "agy");
  const composer = page.locator('[data-testid="strategy-agy-composer"]');
  await composer.fill("Private Alpha note");
  await page.locator('[data-testid="strategy-agy-send"]').click();
  await poll(() => state.promptCalls.length === 1, { label: "private prompt recorded" });
  const call = state.promptCalls[0];
  assertEqual(call.project, "domain-alpha", "prompt stays on selected Alpha project");
  assertEqual(call.client, "agy", "prompt targets agy client");
  assertEqual(call.prompt, "Private Alpha note", "prompt text");
  assertEqual(call.handle, HANDLES.alphaAgyHandoff, "prompt targets the handoff conversation");
  await waitForPaneText(page, "strategy-agy-transcript", "Acknowledged: Private Alpha note");
  const transcript = await textOf(page, "strategy-agy-transcript");
  assertEqual(
    (transcript.match(/Acknowledged: Private Alpha note/g) || []).length,
    1,
    "private reply appears once"
  );
  const expectedPromptPath = `/api/strategy/handoffs/${HANDLES.alphaAgyHandoff}/prompt`;
  const strategyNonGet = state.requests.filter((entry) => entry.method !== "GET");
  assertEqual(strategyNonGet.length, 1, "only one strategy non-GET request");
  assertEqual(strategyNonGet[0].method, "POST", "strategy non-GET is a POST");
  assertEqual(strategyNonGet[0].path, expectedPromptPath, "strategy non-GET is the private prompt");
  const allNonGet = state.allRequests.filter((entry) => entry.method !== "GET");
  for (const entry of allNonGet) {
    const pathname = new URL(entry.url).pathname;
    if (pathname === "/api/auth/challenge") continue;
    assertEqual(pathname, expectedPromptPath, "all non-GET traffic is the private prompt");
  }
  const forbidden = [
    "/workspaces/share",
    "/workspaces/preferred",
    "/workspaces/select",
    "/workspaces/unlink",
    "/workspaces/replace",
    "/workspaces/shortcuts",
    "/workspaces/import/confirm",
    "/handoffs/confirm",
    "/execution",
    "/worker",
    "/schedule",
  ];
  for (const entry of state.allRequests) {
    if (entry.method === "GET") continue;
    const pathname = new URL(entry.url).pathname;
    for (const marker of forbidden) {
      assert(!pathname.includes(marker), "unexpected non-GET request: " + pathname);
    }
  }
  assertEqual(state.share.deliveries.length, 0, "private prompt created no share delivery");
  assertEqual(state.share.notifications.length, 0, "private prompt created no share notification");
  assertEqual(state.share.confirms, 0, "private prompt never confirmed a share");
  assertEqual(state.unknownCalls.length, 0, "unknown fixture calls");
  assertEqual(errors.length, 0, "browser errors: " + errors.join(" | "));
  const dom = await page.content();
  const stored = await page.evaluate(() => JSON.stringify(window.localStorage));
  const urls = state.allRequests.map((entry) => entry.url).join(" ");
  for (const canary of RAW_CANARIES) {
    assert(!dom.includes(canary), "canary in DOM: " + canary);
    assert(!stored.includes(canary), "canary in localStorage: " + canary);
    assert(!urls.includes(canary), "canary in request URL: " + canary);
  }
}

async function scenarioSlowDiscussion({ context, state }) {
  const initialFaults = 2;
  for (let attempt = 0; attempt < initialFaults; attempt += 1) {
    queueFault(state, {
      method: "GET",
      pathIncludes: `/topics/${HANDLES.alphaSecondTopic}`,
      status: 500,
      detail: "topic helper unavailable",
    });
  }
  const page = await openPage(context, "#/w/strategy");
  await waitForProjectsReady(page);
  const narrow = await isNarrow(page);
  if (narrow) {
    await page.locator('[data-testid="strategy-pane-shared"]').click();
  } else if ((await page.locator('[data-testid="strategy-companion-rail"]').getAttribute("data-collapsed")) === "true") {
    await page.locator('[data-testid="strategy-companion-collapse"]').click();
  }
  const availableSelector = `[data-testid="strategy-companion-discussion"][data-topic-id="${HANDLES.alphaTopic}"]`;
  const slowSelector = `[data-testid="strategy-companion-discussion"][data-topic-id="${HANDLES.alphaSecondTopic}"]`;
  await page.waitForSelector(availableSelector, { timeout: 15000 });
  await page.waitForSelector(`${availableSelector} [data-testid="strategy-companion-discussion-takeaway"]`, {
    state: "visible",
    timeout: 15000,
  });
  const availableText = await page.locator(availableSelector).innerText();
  assert(
    availableText.includes("Synthesis v2 current baseline for Alpha."),
    "available discussion renders its takeaway: " + availableText
  );
  await page.waitForSelector(slowSelector, { timeout: 15000 });
  await poll(
    async () => (await page.locator(slowSelector).getAttribute("data-state")) === "error",
    { label: "slow discussion marked failed" }
  );
  const slowText = await page.locator(slowSelector).innerText();
  assert(slowText.includes("Replies unavailable"), "slow discussion shows unavailable copy: " + slowText);
  assert(slowText.includes("Topic could not be loaded"), "slow discussion shows error state: " + slowText);
  assertEqual(
    await page.locator(`${slowSelector} [data-testid="strategy-companion-retry-topic"]`).count(),
    1,
    "slow discussion offers retry"
  );
  assert(!/\b0 replies?\b/i.test(slowText), "slow discussion never invents a zero reply count: " + slowText);
  assert(!slowText.includes("No synthesis yet"), "failed discussion invents no synthesis: " + slowText);
  const railText = await textOf(page, "strategy-companion-rail");
  assert(!railText.includes("trial-disposable"), "disposable discussion hidden from rail: " + railText);
  assert(!railText.includes("trial-disposable scratch discussion"), "disposable discussion title hidden from rail");
  assertEqual(
    await page.locator(`[data-testid="strategy-companion-discussion"][data-topic-id="${HANDLES.alphaDisposableTopic}"]`).count(),
    0,
    "disposable discussion has no rail entry"
  );
  assert(
    !state.requests.some((entry) => entry.path.includes(HANDLES.alphaDisposableTopic)),
    "disposable discussion is never fetched"
  );
  assert(state.faults.length < initialFaults, "seeded topic fault triggered the failure state");
  state.faults.splice(0, state.faults.length);
  await page.locator(`${slowSelector} [data-testid="strategy-companion-retry-topic"]`).click();
  await poll(
    async () => (await page.locator(slowSelector).getAttribute("data-state")) === "ready",
    { label: "slow discussion recovered after retry" }
  );
  await page.waitForSelector(`${slowSelector} [data-testid="strategy-companion-discussion-takeaway"]`, {
    state: "visible",
    timeout: 15000,
  });
  const recoveredText = await page.locator(slowSelector).innerText();
  assert(
    recoveredText.includes("Older synthesis: Alpha follow-up notes."),
    "retried discussion renders its takeaway: " + recoveredText
  );
  assert(!recoveredText.includes("Replies unavailable"), "recovered discussion clears unavailable copy");
  assertEqual(
    await page.locator(`${slowSelector} [data-testid="strategy-companion-retry-topic"]`).count(),
    0,
    "recovered discussion removes retry action"
  );
  const slowGets = state.requests.filter(
    (entry) => entry.method === "GET" && entry.path === `/api/strategy/topics/${HANDLES.alphaSecondTopic}`
  );
  assert(slowGets.length >= 2, "slow topic retried: " + slowGets.length);
  assertEqual(state.faults.length, 0, "seeded topic faults consumed");
  assertEqual(state.unknownCalls.length, 0, "unknown fixture calls");
}

main().catch((error) => {
  stopFixtureServer();
  console.error("FAIL", error && error.stack ? error.stack : error);
  process.exit(1);
});
