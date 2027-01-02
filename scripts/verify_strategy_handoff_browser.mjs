#!/usr/bin/env node
// Live browser consumer check for Strategy handoff continuity (ADR 0002).
//
// Drives a real Playwright browser against a local Amaryl server:
//   - bootstraps the local-only session cookie from AMARYL_LIVE_TOKEN (never argv)
//   - opens the paired Strategy view and selects the requested project
//   - sends one prompt through the AGY composer and waits for the live reply
//   - asserts the reply arrives in the DOM with zero reloads, project/pane
//     switches, or external (non-Amaryl) requests
//   - scans the rendered DOM for raw native ids and private paths
//
// Prints one JSON object on stdout. Exits 0 only when ok is true.

import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");

const RAW_PATTERNS = [
  ["raw-session-id", /\bses_[A-Za-z0-9_-]{1,100}\b/g],
  ["raw-permission-id", /\bperm_[A-Za-z0-9._-]{1,120}\b/g],
  ["private-path", /(?<![A-Za-z0-9._-])(?:\/?)(?:home|Users)\/[^\s"'<>]+/g],
];

const USAGE = `Usage: node scripts/verify_strategy_handoff_browser.mjs \\
  --base-url <url> --project <id> --prompt <text> \\
  [--reply-marker <text>] [--route '#/strategy'] \\
  [--timeout-ms <ms>] [--raw-value <secret> ...]

The local bearer token is read from AMARYL_LIVE_TOKEN (never from argv).`;

function parseArgs(argv) {
  const opts = {
    baseUrl: "http://127.0.0.1:8787",
    project: "",
    prompt: "",
    replyMarker: "",
    route: "#/strategy",
    timeoutMs: 180000,
    rawValues: [],
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const next = () => {
      index += 1;
      if (index >= argv.length) throw new Error(`missing value for ${arg}`);
      return argv[index];
    };
    if (arg === "--base-url") opts.baseUrl = next();
    else if (arg === "--project") opts.project = next();
    else if (arg === "--prompt") opts.prompt = next();
    else if (arg === "--reply-marker") opts.replyMarker = next();
    else if (arg === "--route") opts.route = next();
    else if (arg === "--timeout-ms") {
      const parsed = Number(next());
      if (!Number.isFinite(parsed) || parsed <= 0) throw new Error("--timeout-ms must be a positive number");
      opts.timeoutMs = parsed;
    } else if (arg === "--raw-value") opts.rawValues.push(next());
    else if (arg === "--help" || arg === "-h") {
      process.stdout.write(`${USAGE}\n`);
      process.exit(0);
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  return opts;
}

function sanitize(text, token) {
  let out = String(text || "");
  if (token) {
    out = out.split(token).join("<redacted>");
    const encoded = encodeURIComponent(token);
    if (encoded !== token) out = out.split(encoded).join("<redacted>");
  }
  return out;
}

function scanDom(text, rawValues) {
  const value = String(text || "");
  const findings = new Set();
  for (const [label, pattern] of RAW_PATTERNS) {
    pattern.lastIndex = 0;
    if (pattern.test(value)) findings.add(label);
  }
  for (const raw of rawValues) {
    if (raw && value.includes(raw)) {
      findings.add("raw-value");
      break;
    }
  }
  return [...findings];
}

async function waitForProjectSelected(page, projectId, timeout) {
  await page.waitForFunction(
    (id) => {
      const select = document.querySelector('select[aria-label="Project"]');
      if (select) return select.value === id && !select.disabled;
      const pill = document.querySelector('[data-testid="strategy-project-' + id + '"]');
      return Boolean(pill && pill.getAttribute("aria-pressed") === "true" && !pill.disabled);
    },
    projectId,
    { timeout },
  );
}

async function selectProject(page, projectId, timeout) {
  await page.waitForFunction(
    () => {
      const select = document.querySelector('select[aria-label="Project"]');
      if (select && select.options.length > 0 && !select.disabled) return true;
      return document.querySelectorAll('[data-testid^="strategy-project-"]').length > 0;
    },
    null,
    { timeout },
  );
  const select = page.locator('select[aria-label="Project"]');
  if (await select.count()) {
    const hasOption = await select
      .first()
      .evaluate((el, id) => Array.from(el.options).some((option) => option.value === id), projectId);
    if (hasOption) {
      await select.first().selectOption(projectId);
      await waitForProjectSelected(page, projectId, timeout);
      return;
    }
  }
  const pill = page.locator(`[data-testid="strategy-project-${projectId}"]`);
  if (await pill.count()) {
    await pill.first().click();
    await waitForProjectSelected(page, projectId, timeout);
    return;
  }
  throw new Error(`project option not found in Strategy view: ${projectId}`);
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const token = process.env.AMARYL_LIVE_TOKEN || "";
  const result = {
    ok: false,
    replySeen: false,
    replyMarkerSeen: false,
    promptSeen: false,
    navigations: 0,
    externalRequests: [],
    externalPolling: false,
    eventStreamRequested: false,
    assistantCountBefore: 0,
    assistantCountAfter: 0,
    projectStillSelected: false,
    paneStillAgy: false,
    bootSentinelStable: false,
    rawIdFindings: [],
    error: "",
  };
  let browser = null;
  try {
    if (!opts.project) throw new Error("--project is required");
    if (!opts.prompt) throw new Error("--prompt is required");
    const requireFromWeb = createRequire(path.join(ROOT, "web", "package.json"));
    const { chromium } = requireFromWeb("playwright");
    const base = opts.baseUrl.replace(/\/+$/, "");
    const baseOrigin = new URL(base).origin;
    browser = await chromium.launch({ headless: true });
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();
    const requests = [];
    page.on("request", (request) => {
      try {
        const url = new URL(request.url());
        if (url.protocol === "http:" || url.protocol === "https:") {
          requests.push({ method: request.method(), origin: url.origin, path: url.pathname });
        }
      } catch {
        // ignore unparseable request urls
      }
    });
    if (token) {
      const boot = await page.goto(`${base}/?token=${encodeURIComponent(token)}`, {
        waitUntil: "domcontentloaded",
        timeout: opts.timeoutMs,
      });
      if (boot && boot.status() >= 400) {
        throw new Error(`token bootstrap failed with status ${boot.status()}`);
      }
    } else {
      await page.goto(`${base}/`, { waitUntil: "domcontentloaded", timeout: opts.timeoutMs });
    }
    const route = opts.route.startsWith("#") ? opts.route : `#${opts.route}`;
    await page.goto(`${base}/${route}`, { waitUntil: "domcontentloaded", timeout: opts.timeoutMs });
    await page.waitForSelector('[data-testid="strategy-view"]', { timeout: opts.timeoutMs });
    await selectProject(page, opts.project, opts.timeoutMs);

    const narrow = await page.evaluate(() => window.innerWidth < 1024);
    if (narrow) {
      const paneButton = page.locator('[data-testid="strategy-pane-agy"]');
      if (await paneButton.count()) await paneButton.first().click();
    }
    await page.waitForSelector('[data-testid="strategy-agy-transcript"]', {
      state: "visible",
      timeout: opts.timeoutMs,
    });
    await page.waitForSelector('[data-testid="strategy-agy-composer"]', {
      state: "visible",
      timeout: opts.timeoutMs,
    });
    await page.waitForFunction(
      () => {
        const el = document.querySelector('[data-testid="strategy-agy-composer"]');
        return Boolean(el && !el.disabled);
      },
      null,
      { timeout: opts.timeoutMs },
    );

    const countAssistant = () =>
      page.evaluate(() => {
        const el = document.querySelector('[data-testid="strategy-agy-transcript"]');
        return el ? el.querySelectorAll('article[data-role="assistant"]').length : 0;
      });
    const readTranscript = () =>
      page.evaluate(() => {
        const el = document.querySelector('[data-testid="strategy-agy-transcript"]');
        return el ? el.innerText : "";
      });

    const transcriptBefore = await readTranscript();
    result.assistantCountBefore = await countAssistant();
    const markerPresentBefore = Boolean(opts.replyMarker) && transcriptBefore.includes(opts.replyMarker);

    await page.locator('[data-testid="strategy-agy-composer"]').fill(opts.prompt);
    await page.waitForFunction(
      () => {
        const btn = document.querySelector('[data-testid="strategy-agy-send"]');
        return Boolean(btn && !btn.disabled);
      },
      null,
      { timeout: 15000 },
    );
    await page.evaluate(() => {
      window.__amarylVerifyBootId = `${Date.now()}-${Math.random()}`;
    });
    const bootId = await page.evaluate(() => window.__amarylVerifyBootId);
    let navigations = 0;
    const onFrameNavigated = (frame) => {
      if (frame === page.mainFrame()) navigations += 1;
    };
    page.on("framenavigated", onFrameNavigated);
    await page.locator('[data-testid="strategy-agy-send"]').click();

    const deadline = Date.now() + opts.timeoutMs;
    let waited = false;
    while (Date.now() < deadline) {
      const snapshot = await page.evaluate(() => {
        const transcript = document.querySelector('[data-testid="strategy-agy-transcript"]');
        const sendError = document.querySelector('[data-testid="strategy-agy-send-error"]');
        return {
          text: transcript ? transcript.innerText : "",
          assistantCount: transcript
            ? transcript.querySelectorAll('article[data-role="assistant"]').length
            : 0,
          sendError: sendError ? sendError.innerText.trim() : "",
        };
      });
      if (snapshot.sendError) throw new Error(`composer send error: ${snapshot.sendError}`);
      if (opts.replyMarker) {
        const hasMarker = snapshot.text.includes(opts.replyMarker);
        if (hasMarker && (snapshot.assistantCount > result.assistantCountBefore || !markerPresentBefore)) {
          waited = true;
          break;
        }
      } else if (snapshot.assistantCount > result.assistantCountBefore) {
        waited = true;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    page.off("framenavigated", onFrameNavigated);
    if (!waited) {
      const detail = opts.replyMarker ? `reply marker ${opts.replyMarker}` : "assistant reply";
      throw new Error(`timed out waiting for ${detail} in the AGY transcript`);
    }

    result.assistantCountAfter = await countAssistant();
    const transcriptAfter = await readTranscript();
    result.replySeen = waited;
    result.promptSeen = transcriptAfter.includes(opts.prompt);
    result.replyMarkerSeen = opts.replyMarker ? transcriptAfter.includes(opts.replyMarker) : true;
    result.navigations = navigations;
    result.bootSentinelStable = await page.evaluate(
      (expected) => window.__amarylVerifyBootId === expected,
      bootId,
    );
    result.projectStillSelected = await page.evaluate((id) => {
      const select = document.querySelector('select[aria-label="Project"]');
      if (select) return select.value === id && !select.disabled;
      const pill = document.querySelector('[data-testid="strategy-project-' + id + '"]');
      return Boolean(pill && pill.getAttribute("aria-pressed") === "true");
    }, opts.project);
    result.paneStillAgy = await page.evaluate(() => {
      const visible = (el) => {
        if (!el) return false;
        const rect = el.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0;
      };
      return (
        visible(document.querySelector('[data-testid="strategy-agy-pane"]')) &&
        visible(document.querySelector('[data-testid="strategy-agy-transcript"]')) &&
        visible(document.querySelector('[data-testid="strategy-agy-composer"]'))
      );
    });

    const externalOrigins = new Set();
    for (const req of requests) {
      if (req.origin !== baseOrigin) externalOrigins.add(req.origin);
    }
    result.externalRequests = [...externalOrigins];
    result.externalPolling = result.externalRequests.length > 0;
    result.eventStreamRequested = requests.some(
      (req) =>
        req.method === "GET" && /\/api\/strategy\/handoffs\/[^/]+\/events$/.test(req.path),
    );
    const dom = await page.evaluate(() => ({
      html: document.documentElement ? document.documentElement.outerHTML : "",
      text: document.body ? document.body.innerText : "",
    }));
    result.rawIdFindings = scanDom(`${dom.html}\n${dom.text}`, opts.rawValues);
    result.ok = Boolean(
      result.replySeen &&
        result.promptSeen &&
        result.replyMarkerSeen &&
        result.navigations === 0 &&
        result.bootSentinelStable &&
        result.projectStillSelected &&
        result.paneStillAgy &&
        !result.externalPolling &&
        result.rawIdFindings.length === 0,
    );
    if (!result.ok) result.error = "browser assertions failed";
  } catch (error) {
    result.ok = false;
    result.error = sanitize(error && error.message ? error.message : String(error), token);
  } finally {
    if (browser) {
      try {
        await browser.close();
      } catch {
        // ignore close errors
      }
    }
  }
  process.stdout.write(`${JSON.stringify(result)}\n`);
  if (!result.ok) {
    process.stderr.write(`browser verification failed: ${result.error || "unknown error"}\n`);
    process.exit(1);
  }
}

main().catch((error) => {
  const token = process.env.AMARYL_LIVE_TOKEN || "";
  process.stderr.write(`browser verification crashed: ${sanitize(error && error.message ? error.message : String(error), token)}\n`);
  process.exit(2);
});