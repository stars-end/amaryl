/**
 * Pure builder for the offline HTML artifact srcDoc.
 *
 * The artifact HTML is untrusted agent output. We always assemble a fresh
 * document whose head starts with the strict CSP meta and then the theme
 * variables style; the artifact's own head/body content can only appear after
 * those, so a hostile `<meta>`/`<base>` can never precede the policy.
 */

export const ARTIFACT_CSP =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; connect-src 'none'; frame-src 'none'; base-uri 'none'; form-action 'none'"

/**
 * Parent-owned shim injected first into the srcDoc (after the CSP meta, before
 * any artifact markup). Two jobs, one script:
 *
 * 1. Errors (always on). A prototype that throws, logs `console.error`, rejects
 *    a promise nobody catches, or trips the Content Security Policy used to fail
 *    in silence: the host cannot see into an opaque frame. The shim listens for
 *    all four and posts each to the parent on the one artifact-to-parent channel,
 *    `{type: "amaryl-artifact-message", sha, kind, text}`. `sha` is baked in by
 *    `buildArtifactShim` (only ever the store's own 64-hex shape reaches the
 *    document), so the parent can tell this frame's reports from anyone else's.
 *    It keeps at most 20 unique errors and 2,000 characters each, and stops past
 *    that: the parent enforces the same bounds, and a frame in an error loop
 *    must not turn into a message flood.
 *
 * 2. Drafts (always exposed, frozen). `window.amaryl.sendDraft(payload)` takes
 *    text only (a string, or `{text, title?}`), validates the same bounds the
 *    parent enforces (8,000 characters of text, 120 of title, 32 KiB of JSON,
 *    nesting depth 16, a burst of 5 per 10 s), and posts one message on the same
 *    channel with `kind: "draft"`. It is the artifact's only way to hand text to
 *    the host, and it never sends anything: the parent queues an unsent draft.
 *
 * 3. Annotate (inert until asked). The parent posts
 *    `{type: "amaryl-annotate", on: true}`; while on it outlines the hovered
 *    element, swallows the click, and posts one strict pick to the parent.
 *
 * The script is static and covered by the existing `script-src 'unsafe-inline'`
 * policy; no nonce or broader directive is added. Error text is sent as a string
 * and never parsed here or by the parent.
 *
 * `ARTIFACT_ANNOTATE_SHIM` is the shim with no sha (its reports name no
 * artifact, so the parent drops them); `buildArtifactShim` binds one.
 */
const ARTIFACT_SHIM_SOURCE = String.raw`(function () {
  'use strict';
  var on = false;
  var overlay = null;
  var hovered = null;
  var cursorStyle = null;
  var TAG_RE = /^[a-z][a-z0-9-]*$/;
  var IDENT_RE = /^[A-Za-z_][A-Za-z0-9_-]*$/;
  var GRID = 10000;

  // ---- Errors: what the frame could not tell the host before -----------------
  var ARTIFACT_SHA = __AMARYL_ARTIFACT_SHA__;
  var MAX_ERRORS = 20;
  var MAX_TEXT = 2000;
  var seen = Object.create(null);
  var sent = [];

  // The text is data. It is clipped (not rejected) here so one long message
  // cannot push the real ones past the cap; the parent enforces the cap again.
  function clip(text) {
    var flat = String(text == null ? '' : text).replace(/\s+/g, ' ').trim();
    return flat.length > MAX_TEXT ? flat.slice(0, MAX_TEXT - 1) + '…' : flat;
  }

  // A thrown or logged value belongs to the artifact, so every property read on
  // it can be a trap: reporting must never throw back into the page.
  function valueText(value) {
    if (typeof value === 'string') return value;
    var out = '';
    try {
      if (value instanceof Error) out = (value.name ? value.name + ': ' : '') + value.message;
      else if (value && typeof value === 'object' && value.message) out = String(value.message);
      else out = String(value);
    } catch (err) {
      out = '[unprintable]';
    }
    return out;
  }

  // The parent is a different (opaque) origin: the target can only be '*', and
  // the message is validated there by source window, sha and shape.
  function post(message) {
    try {
      window.parent.postMessage(message, '*');
    } catch (err) {
      /* a frame with no parent has nobody to tell */
    }
  }

  function report(kind, text) {
    if (sent.length >= MAX_ERRORS) return;
    var flat = clip(text);
    if (!flat) return;
    var key = kind + '\u0000' + flat;
    if (seen[key]) return;
    seen[key] = true;
    var message = { type: 'amaryl-artifact-message', sha: ARTIFACT_SHA, kind: kind, text: flat };
    sent.push(message);
    post(message);
  }

  function guard(fn) {
    return function (event) {
      try {
        fn(event);
      } catch (err) {
        /* a second error raised while reporting must not loop */
      }
    };
  }

  window.addEventListener(
    'error',
    guard(function (event) {
      // An uncaught script error or a syntax error in the artifact's own script.
      report('runtime', valueText(event && event.error ? event.error : event && event.message) || 'Script error');
    }),
    false
  );

  window.addEventListener(
    'unhandledrejection',
    guard(function (event) {
      report('rejection', valueText(event ? event.reason : null) || 'Unhandled promise rejection');
    }),
    false
  );

  // A blocked fetch, image, script or inline handler. Not cancelable, so
  // nothing else needs doing; the artifact still sees its own console warning.
  window.addEventListener(
    'securitypolicyviolation',
    guard(function (event) {
      var directive = event && event.effectiveDirective ? String(event.effectiveDirective) : 'directive';
      var uri = event && event.blockedURI ? String(event.blockedURI) : '';
      var where = !uri || uri === 'inline' ? ' (inline)' : uri === 'eval' ? ' (eval)' : ' (to ' + uri + ')';
      report('csp', 'Blocked by ' + directive + where);
    }),
    false
  );

  // console.error is the one console level a prototype fails with. It is
  // wrapped, not replaced: the artifact keeps its console, and only this one
  // call is copied to the parent.
  if (window.console && typeof window.console.error === 'function') {
    var nativeError = window.console.error;
    window.console.error = function () {
      try {
        var parts = [];
        for (var i = 0; i < arguments.length; i += 1) parts.push(valueText(arguments[i]));
        report('console', parts.join(' '));
      } catch (err) {
        /* reporting must never break the artifact's own console */
      }
      return nativeError.apply(this, arguments);
    };
  }

  // ---- Drafts: window.amaryl.sendDraft(payload) -----------------------------
  var MAX_DRAFT_TEXT = 8000;
  var MAX_DRAFT_TITLE = 120;
  var MAX_DRAFT_BYTES = 32768;
  var MAX_DRAFT_DEPTH = 16;
  var DRAFT_BURST_LIMIT = 5;
  var DRAFT_BURST_WINDOW_MS = 10000;
  var draftTimes = [];

  function utf8Bytes(text) {
    var n = 0;
    for (var i = 0; i < text.length; i += 1) {
      var c = text.charCodeAt(i);
      if (c < 0x80) n += 1;
      else if (c < 0x800) n += 2;
      else if (c >= 0xd800 && c <= 0xdbff && i + 1 < text.length) {
        var d = text.charCodeAt(i + 1);
        if (d >= 0xdc00 && d <= 0xdfff) {
          n += 4;
          i += 1;
        } else {
          n += 3;
        }
      } else n += 3;
    }
    return n;
  }

  function draftTooDeep(value, depth) {
    if (depth > MAX_DRAFT_DEPTH) return true;
    if (!value || typeof value !== 'object') return false;
    var keys;
    try {
      keys = Object.getOwnPropertyNames(value);
    } catch (err) {
      return true;
    }
    for (var i = 0; i < keys.length; i += 1) {
      var child;
      try {
        child = value[keys[i]];
      } catch (err) {
        return true;
      }
      if (child && typeof child === 'object' && draftTooDeep(child, depth + 1)) return true;
    }
    return false;
  }

  // Returns canonical JSON for a valid draft payload, or null. Text is the only
  // content: a non-blank string, or a plain object with text and an optional
  // short title. Extra keys, symbols, an exotic prototype, blank or over-long
  // text and deep structures are refused, never repaired.
  function draftJson(payload) {
    var text;
    var title = '';
    if (typeof payload === 'string') {
      text = payload;
    } else if (payload && typeof payload === 'object' && !Array.isArray(payload)) {
      var proto;
      try {
        proto = Object.getPrototypeOf(payload);
      } catch (err) {
        return null;
      }
      if (proto !== Object.prototype && proto !== null) return null;
      var names;
      try {
        names = Object.getOwnPropertyNames(payload);
      } catch (err) {
        return null;
      }
      var symbols = Object.getOwnPropertySymbols ? Object.getOwnPropertySymbols(payload) : [];
      if (symbols.length > 0) return null;
      for (var i = 0; i < names.length; i += 1) {
        if (names[i] !== 'text' && names[i] !== 'title') return null;
      }
      if (Object.prototype.hasOwnProperty.call(payload, '__proto__')) return null;
      if (!Object.prototype.hasOwnProperty.call(payload, 'text')) return null;
      var hasTitle = Object.prototype.hasOwnProperty.call(payload, 'title');
      var rawText;
      var rawTitle;
      try {
        rawText = payload.text;
        if (hasTitle) rawTitle = payload.title;
      } catch (err) {
        return null;
      }
      if (typeof rawText !== 'string') return null;
      text = rawText;
      if (hasTitle) {
        if (typeof rawTitle !== 'string') return null;
        title = rawTitle.replace(/\s+/g, ' ').replace(/^\s+|\s+$/g, '');
        if (title.length > MAX_DRAFT_TITLE) return null;
      }
      if (draftTooDeep(payload, 1)) return null;
    } else {
      return null;
    }
    text = text.replace(/^\s+|\s+$/g, '');
    if (!text || text.length > MAX_DRAFT_TEXT) return null;
    var normalized = title ? { text: text, title: title } : { text: text };
    var json;
    try {
      json = JSON.stringify(normalized);
    } catch (err) {
      return null;
    }
    if (typeof json !== 'string' || utf8Bytes(json) > MAX_DRAFT_BYTES) return null;
    return json;
  }

  function sendDraft(payload) {
    try {
      var json = draftJson(payload);
      if (!json) return false;
      var now = Date.now();
      var kept = [];
      for (var i = 0; i < draftTimes.length; i += 1) {
        if (now - draftTimes[i] < DRAFT_BURST_WINDOW_MS) kept.push(draftTimes[i]);
      }
      draftTimes = kept;
      if (draftTimes.length >= DRAFT_BURST_LIMIT) return false;
      draftTimes.push(now);
      post({ type: 'amaryl-artifact-message', sha: ARTIFACT_SHA, kind: 'draft', text: json });
      return true;
    } catch (err) {
      return false;
    }
  }

  window.amaryl = Object.freeze({ sendDraft: sendDraft });

  function uniqueId(el) {
    var id = el && el.getAttribute ? el.getAttribute('id') : '';
    if (!id || !IDENT_RE.test(id)) return '';
    try {
      return document.querySelectorAll('#' + id).length === 1 ? id : '';
    } catch (err) {
      return '';
    }
  }

  function cssPath(el) {
    var own = uniqueId(el);
    if (own) {
      var ownPath = '#' + own;
      return ownPath.length > 200 ? '' : ownPath;
    }
    var parts = [];
    var node = el;
    var steps = 0;
    while (node && node.nodeType === 1 && node !== document.documentElement && steps < 32) {
      var tag = String(node.tagName || '').toLowerCase();
      if (!TAG_RE.test(tag)) return '';
      var piece = tag;
      var nid = node.getAttribute ? node.getAttribute('id') : '';
      if (nid && IDENT_RE.test(nid)) {
        piece += '#' + nid;
      } else if (node.classList) {
        for (var i = 0; i < node.classList.length; i += 1) {
          if (IDENT_RE.test(node.classList[i])) {
            piece += '.' + node.classList[i];
            break;
          }
        }
      }
      parts.unshift(piece);
      node = node.parentElement;
      steps += 1;
    }
    while (parts.length > 1 && parts.join(' > ').length > 200) {
      parts.shift();
    }
    var path = parts.join(' > ');
    return path.length > 200 ? '' : path;
  }

  function ensureOverlay() {
    if (overlay) return overlay;
    overlay = document.createElement('div');
    overlay.setAttribute('data-amaryl-annotate-outline', '');
    overlay.setAttribute('aria-hidden', 'true');
    overlay.style.cssText =
      'position:fixed;pointer-events:none;z-index:2147483647;margin:0;padding:0;' +
      'border:2px solid var(--ring, var(--foreground, currentColor));' +
      'background:color-mix(in srgb, var(--ring, var(--foreground, currentColor)) 14%, transparent);' +
      'box-shadow:0 0 0 1px white,0 0 0 3px black;' +
      'border-radius:2px;box-sizing:border-box;display:none;';
    (document.body || document.documentElement).appendChild(overlay);
    return overlay;
  }

  function hideOutline() {
    if (overlay) overlay.style.display = 'none';
  }

  function setCursor(enabled) {
    if (enabled) {
      if (cursorStyle) return;
      cursorStyle = document.createElement('style');
      cursorStyle.setAttribute('data-amaryl-annotate-cursor', '');
      cursorStyle.textContent = 'html, html * { cursor: crosshair !important; }';
      (document.head || document.documentElement).appendChild(cursorStyle);
      return;
    }
    if (cursorStyle && cursorStyle.parentNode) cursorStyle.parentNode.removeChild(cursorStyle);
    cursorStyle = null;
  }

  function drawOutline(el) {
    if (!on || !el || el === overlay) {
      hideOutline();
      return;
    }
    var r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) {
      hideOutline();
      return;
    }
    var o = ensureOverlay();
    o.style.display = 'block';
    o.style.left = r.left + 'px';
    o.style.top = r.top + 'px';
    o.style.width = r.width + 'px';
    o.style.height = r.height + 'px';
  }

  function boxFor(el) {
    var r = el.getBoundingClientRect();
    var vw = window.innerWidth || document.documentElement.clientWidth || 0;
    var vh = window.innerHeight || document.documentElement.clientHeight || 0;
    if (vw <= 0 || vh <= 0 || r.width <= 0 || r.height <= 0) return null;
    if (r.right <= 0 || r.bottom <= 0 || r.left >= vw || r.top >= vh) return null;
    function gx(v) {
      var clamped = v <= 0 ? 0 : v >= vw ? 1 : v / vw;
      return Math.round(clamped * GRID);
    }
    function gy(v) {
      var clamped = v <= 0 ? 0 : v >= vh ? 1 : v / vh;
      return Math.round(clamped * GRID);
    }
    var l = gx(r.left);
    var rr = gx(r.right);
    var t = gy(r.top);
    var b = gy(r.bottom);
    if (rr <= l) rr = Math.min(GRID, l + 1);
    if (rr <= l) l = Math.max(0, rr - 1);
    if (b <= t) b = Math.min(GRID, t + 1);
    if (b <= t) t = Math.max(0, b - 1);
    if (rr <= l || b <= t) return null;
    return { x: l / GRID, y: t / GRID, w: (rr - l) / GRID, h: (b - t) / GRID };
  }

  function pickText(el) {
    var text = '';
    try {
      text = String(el.outerText != null ? el.outerText : el.textContent || '');
    } catch (err) {
      text = String(el.textContent || '');
    }
    return text.length > 200 ? text.slice(0, 200) : text;
  }

  function isToggle(data) {
    if (!data || typeof data !== 'object') return false;
    var keys = Object.keys(data);
    if (keys.length !== 2) return false;
    if (Object.prototype.hasOwnProperty.call(data, 'type') === false) return false;
    if (Object.prototype.hasOwnProperty.call(data, 'on') === false) return false;
    return data.type === 'amaryl-annotate' && typeof data.on === 'boolean';
  }

  function isEditable(target) {
    if (!target || target.nodeType !== 1) return false;
    var tag = String(target.tagName || '').toLowerCase();
    if (tag === 'input' || tag === 'textarea' || tag === 'select' || tag === 'option') return true;
    if (target.isContentEditable) return true;
    var editable = target.getAttribute ? target.getAttribute('contenteditable') : null;
    return editable !== null && editable !== 'false';
  }

  function swallow(event) {
    event.preventDefault();
    if (typeof event.stopPropagation === 'function') event.stopPropagation();
    if (typeof event.stopImmediatePropagation === 'function') event.stopImmediatePropagation();
  }

  // The parent says hello once its listener is up (and again on load). The frame
  // answers by re-posting everything it has reported so far: a report raised by
  // the artifact's first script can run before the parent is listening, and the
  // parent drops the copies it has already seen.
  function isHello(data) {
    if (!data || typeof data !== 'object') return false;
    var keys = Object.keys(data);
    return keys.length === 1 && keys[0] === 'type' && data.type === 'amaryl-artifact-hello';
  }

  window.addEventListener(
    'message',
    function (event) {
      if (event.source !== window.parent) return;
      if (isHello(event.data)) {
        for (var i = 0; i < sent.length; i += 1) post(sent[i]);
        return;
      }
      if (!isToggle(event.data)) return;
      on = event.data.on;
      if (on) {
        setCursor(true);
        if (isEditable(document.activeElement) && typeof document.activeElement.blur === 'function') {
          document.activeElement.blur();
        }
      } else {
        hovered = null;
        hideOutline();
        setCursor(false);
      }
    },
    false
  );

  var SWALLOWED = ['pointerdown', 'mousedown', 'mouseup', 'submit'];
  for (var s = 0; s < SWALLOWED.length; s += 1) {
    window.addEventListener(
      SWALLOWED[s],
      function (event) {
        if (!on) return;
        swallow(event);
      },
      true
    );
  }

  function blockEditableFocus(event) {
    if (!on) return;
    var target = event.target;
    if (!isEditable(target)) return;
    swallow(event);
    if (typeof target.blur === 'function') target.blur();
  }

  window.addEventListener('focus', blockEditableFocus, true);
  window.addEventListener('focusin', blockEditableFocus, true);

  window.addEventListener(
    'mouseover',
    function (event) {
      if (!on) return;
      var target = event.target;
      if (!target || target.nodeType !== 1 || target === overlay) return;
      hovered = target;
      drawOutline(hovered);
    },
    true
  );

  window.addEventListener(
    'mouseout',
    function (event) {
      if (!on) return;
      if (event.relatedTarget === null || event.relatedTarget === undefined) {
        hovered = null;
        hideOutline();
      }
    },
    true
  );

  window.addEventListener(
    'scroll',
    function () {
      if (on && hovered) drawOutline(hovered);
    },
    true
  );

  window.addEventListener(
    'click',
    function (event) {
      if (!on) return;
      swallow(event);
      var target = event.target;
      if (!target || target.nodeType !== 1 || target === overlay) return;
      var selector = cssPath(target);
      if (!selector) return;
      var box = boxFor(target);
      if (!box) return;
      window.parent.postMessage(
        {
          type: 'amaryl-annotate-pick',
          selector: selector,
          outerText: pickText(target),
          box: box,
        },
        '*'
      );
    },
    true
  );
})();`

const SHA256_RE = /^[0-9a-f]{64}$/
const SHA_PLACEHOLDER = '__AMARYL_ARTIFACT_SHA__'

/**
 * The shim bound to one artifact. `artifactSha` is the sha256 of the file the
 * srcDoc was built from, which the frame then names in every message it posts;
 * the parent accepts a message only when that name matches the file it loaded.
 * Anything but the store's exact 64-lowercase-hex shape binds nothing at all
 * rather than a prefix of it, so no other text can reach the document through
 * this door.
 */
export function buildArtifactShim(artifactSha?: string): string {
  const sha = typeof artifactSha === 'string' && SHA256_RE.test(artifactSha) ? artifactSha : ''
  return ARTIFACT_SHIM_SOURCE.replace(SHA_PLACEHOLDER, JSON.stringify(sha))
}

/** The shim with no artifact bound: its reports name no artifact, so the parent drops them. */
export const ARTIFACT_ANNOTATE_SHIM = buildArtifactShim()

export const ARTIFACT_THEME_VAR_NAMES = [
  '--foreground',
  '--muted-foreground',
  '--border',
  '--ring',
  '--chart-1',
  '--chart-2',
  '--chart-3',
  '--chart-4',
  '--chart-5',
  '--font-sans',
] as const

export type ArtifactThemeVarName = (typeof ARTIFACT_THEME_VAR_NAMES)[number]
export type ArtifactThemeVars = Partial<Record<ArtifactThemeVarName, string>>

const CSP_META = `<meta http-equiv="Content-Security-Policy" content="${ARTIFACT_CSP}">`
const shimTag = (artifactSha?: string): string =>
  `<script data-amaryl-annotate-shim>${buildArtifactShim(artifactSha)}</script>`

const HEAD_OPEN_RE = /<head(?:\s[^>]*)?>/i
const HEAD_CLOSE_RE = /<\/head\s*>/i
const BODY_OPEN_RE = /<body(?:\s[^>]*)?>/i
const BODY_CLOSE_RE = /<\/body\s*>/i
const DOCUMENT_WRAPPER_RE = /<!doctype[^>]*>|<\/?html(?:\s[^>]*)?>/gi

function sanitizeThemeValue(raw: string): string {
  return raw
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ')
    .replace(/</g, '\\3c ')
    .replace(/>/g, '\\3e ')
    .replace(/[;{}]/g, '')
    .trim()
}

function buildThemeStyle(themeVars: ArtifactThemeVars): string {
  const declarations = ARTIFACT_THEME_VAR_NAMES.flatMap((name) => {
    const raw = themeVars[name]
    if (typeof raw !== 'string') return []
    const value = sanitizeThemeValue(raw)
    return value ? [`${name}:${value}`] : []
  })
  return `<style>:root{${declarations.join(';')}}</style>`
}

interface ArtifactDocumentParts {
  head: string
  body: string
}

function splitArtifactDocument(input: string): ArtifactDocumentParts {
  let rest = input
  let head = ''
  const headOpen = HEAD_OPEN_RE.exec(rest)
  if (headOpen) {
    const afterOpen = rest.slice(headOpen.index + headOpen[0].length)
    const headClose = HEAD_CLOSE_RE.exec(afterOpen)
    if (headClose) {
      head = afterOpen.slice(0, headClose.index)
      rest = rest.slice(0, headOpen.index) + afterOpen.slice(headClose.index + headClose[0].length)
    }
  }

  const bodyOpen = BODY_OPEN_RE.exec(rest)
  if (bodyOpen) {
    rest = rest.slice(0, bodyOpen.index) + rest.slice(bodyOpen.index + bodyOpen[0].length)
    const bodyClose = BODY_CLOSE_RE.exec(rest)
    if (bodyClose) {
      rest = rest.slice(0, bodyClose.index) + rest.slice(bodyClose.index + bodyClose[0].length)
    }
  }

  rest = rest.replace(DOCUMENT_WRAPPER_RE, '').trim()
  return { head, body: rest }
}

/**
 * Build the sandboxed `srcdoc` document for one HTML artifact.
 *
 * Only `html`, the allowlisted theme variables and (when given) the file's own
 * `artifactSha` are embedded; no host document chrome, URLs, or sibling
 * artifact content crosses the boundary. The sha is what lets the parent trust
 * an error report from this frame and no other.
 */
export function buildArtifactSrcDoc(html: string, themeVars: ArtifactThemeVars = {}, artifactSha?: string): string {
  const { head, body } = splitArtifactDocument(String(html ?? ''))
  const themeStyle = buildThemeStyle(themeVars)
  return `<!DOCTYPE html><html><head>${CSP_META}${shimTag(artifactSha)}${themeStyle}${head}</head><body>${body}</body></html>`
}
