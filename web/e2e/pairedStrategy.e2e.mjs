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

async function openPage(context, hash = "#/w/strategy") {
  const page = await context.newPage();
  await page.goto(`${FIXTURE_URL}/${hash}`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector('[data-testid="strategy-view"]', { timeout: 15000 });
  return page;
}

async function selectProject(page, projectId) {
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
    ["return-to-active-setup", scenarioReturnToActiveSetup],
    ["artifact-beside-pair", scenarioArtifactBesidePair],
    ["continue-desktop", scenarioContinueDesktop],
    ["continue-companion-app", scenarioContinueCompanionApp],
    ["handoff-method", scenarioHandoffMethod],
    ["cancel-retry", scenarioCancelRetry],
    ["native-only-shortcut", scenarioNativeOnlyShortcut],
    ["ad-hoc-thread", scenarioAdHocThread],
    ["replace-one-conversation", scenarioReplaceOneConversation],
    ["independent-answers", scenarioIndependentAnswers],
    ["later-correction", scenarioLaterCorrection],
    ["mismatched-revoked-target", scenarioMismatchedRevokedTarget],
    ["send-privately", scenarioSendPrivately],
  ];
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

async function scenarioReturnToActiveSetup() {
  throw new Error("not implemented yet");
}

async function scenarioArtifactBesidePair() {
  throw new Error("not implemented yet");
}

async function scenarioContinueDesktop() {
  throw new Error("not implemented yet");
}

async function scenarioContinueCompanionApp() {
  throw new Error("not implemented yet");
}

async function scenarioHandoffMethod() {
  throw new Error("not implemented yet");
}

async function scenarioCancelRetry() {
  throw new Error("not implemented yet");
}

async function scenarioNativeOnlyShortcut() {
  throw new Error("not implemented yet");
}

async function scenarioAdHocThread() {
  throw new Error("not implemented yet");
}

async function scenarioReplaceOneConversation() {
  throw new Error("not implemented yet");
}

async function scenarioIndependentAnswers() {
  throw new Error("not implemented yet");
}

async function scenarioLaterCorrection() {
  throw new Error("not implemented yet");
}

async function scenarioMismatchedRevokedTarget() {
  throw new Error("not implemented yet");
}

async function scenarioSendPrivately() {
  throw new Error("not implemented yet");
}

main().catch((error) => {
  stopFixtureServer();
  console.error("FAIL", error && error.stack ? error.stack : error);
  process.exit(1);
});
