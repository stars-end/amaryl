import type { PushSubscriptionRecord } from "./types.js";

export type WebPushUrgency = "very-low" | "low" | "normal" | "high";

export interface WebPushPayload {
  title: string;
  body: string;
  url?: string;
  tag?: string;
  topic?: string;
  severity?: "info" | "warning" | "critical";
  urgency?: WebPushUrgency;
  ttl?: number;
  meta?: Record<string, unknown>;
}

export interface VapidConfig {
  publicKey: string;
  privateKey: string;
  subject: string;
}

export interface WebPushSendOutcome {
  endpoint: string;
  ok: boolean;
  status: number;
  expired: boolean;
  error?: string;
}

export interface WebPushBatchResult {
  configured: boolean;
  attempted: number;
  delivered: number;
  expired_endpoints: string[];
  failures: WebPushSendOutcome[];
  outcomes: WebPushSendOutcome[];
}

export function base64UrlEncode(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i++) {
    bin += String.fromCharCode(bytes[i]!);
  }
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

export function base64UrlDecode(input: string): Uint8Array {
  const clean = input.trim().replace(/-/g, "+").replace(/_/g, "/");
  const pad = clean.length % 4 === 0 ? "" : "=".repeat(4 - (clean.length % 4));
  const bin = atob(clean + pad);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    out[i] = bin.charCodeAt(i);
  }
  return out;
}

function concatBytes(...chunks: Uint8Array[]): Uint8Array {
  const total = chunks.reduce((acc, c) => acc + c.byteLength, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  return bytes.buffer.slice(
    bytes.byteOffset,
    bytes.byteOffset + bytes.byteLength,
  ) as ArrayBuffer;
}

async function hmacSha256(
  keyBytes: Uint8Array,
  data: Uint8Array,
): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey(
    "raw",
    toArrayBuffer(keyBytes),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, toArrayBuffer(data));
  return new Uint8Array(sig);
}

async function hkdfExpandSingle(
  prk: Uint8Array,
  info: Uint8Array,
  length: number,
): Promise<Uint8Array> {
  const block = await hmacSha256(
    prk,
    concatBytes(info, new Uint8Array([0x01])),
  );
  return block.slice(0, length);
}

async function importVapidPrivateKey(
  publicKeyB64: string,
  privateKeyB64: string,
): Promise<CryptoKey> {
  const pubRaw = base64UrlDecode(publicKeyB64);
  if (pubRaw.length !== 65 || pubRaw[0] !== 0x04) {
    throw new Error("VAPID_PUBLIC_KEY must be an uncompressed 65-byte P-256 key");
  }
  const privRaw = base64UrlDecode(privateKeyB64);
  if (privRaw.length === 32) {
    const x = base64UrlEncode(pubRaw.slice(1, 33));
    const y = base64UrlEncode(pubRaw.slice(33, 65));
    const d = base64UrlEncode(privRaw);
    return crypto.subtle.importKey(
      "jwk",
      { kty: "EC", crv: "P-256", x, y, d },
      { name: "ECDSA", namedCurve: "P-256" },
      false,
      ["sign"],
    );
  }
  return crypto.subtle.importKey(
    "pkcs8",
    toArrayBuffer(privRaw),
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["sign"],
  );
}

/**
 * Create RFC 8292 VAPID ES256 authorization JWT using pure WebCrypto.
 */
export async function createVapidAuthorizationHeader(
  endpoint: string,
  config: VapidConfig,
  nowSec = Math.floor(Date.now() / 1000),
): Promise<string> {
  const origin = new URL(endpoint).origin;
  const enc = new TextEncoder();
  const headerB64 = base64UrlEncode(
    enc.encode(JSON.stringify({ typ: "JWT", alg: "ES256" })),
  );
  const payloadB64 = base64UrlEncode(
    enc.encode(
      JSON.stringify({
        aud: origin,
        exp: nowSec + 12 * 3600,
        sub: config.subject,
      }),
    ),
  );
  const signingInput = `${headerB64}.${payloadB64}`;
  const key = await importVapidPrivateKey(config.publicKey, config.privateKey);
  const sigBytes = await crypto.subtle.sign(
    { name: "ECDSA", hash: "SHA-256" },
    key,
    toArrayBuffer(enc.encode(signingInput)),
  );
  const jwt = `${signingInput}.${base64UrlEncode(new Uint8Array(sigBytes))}`;
  return `vapid t=${jwt}, k=${config.publicKey}`;
}

/**
 * Encrypt Web Push payload per RFC 8291 (`aes128gcm` content encoding)
 * using WebCrypto P-256 ECDH + HKDF-SHA256 + AES-128-GCM.
 */
export async function encryptWebPushPayload(
  payload: WebPushPayload,
  subscription: Pick<PushSubscriptionRecord, "p256dh" | "auth">,
  options?: {
    salt?: Uint8Array;
    ephemeralKeyPair?: CryptoKeyPair;
  },
): Promise<Uint8Array> {
  const uaPublic = base64UrlDecode(subscription.p256dh);
  if (uaPublic.length !== 65 || uaPublic[0] !== 0x04) {
    throw new Error("Invalid subscriber p256dh public key");
  }
  const authSecret = base64UrlDecode(subscription.auth);
  if (authSecret.length < 8) {
    throw new Error("Invalid subscriber auth secret");
  }

  const keyPair =
    options?.ephemeralKeyPair ??
    ((await crypto.subtle.generateKey(
      { name: "ECDH", namedCurve: "P-256" },
      true,
      ["deriveBits"],
    )) as CryptoKeyPair);

  const asPublic = new Uint8Array(
    (await crypto.subtle.exportKey("raw", keyPair.publicKey)) as ArrayBuffer,
  );
  const uaKey = await crypto.subtle.importKey(
    "raw",
    toArrayBuffer(uaPublic),
    { name: "ECDH", namedCurve: "P-256" },
    false,
    [],
  );
  const ecdhSecret = new Uint8Array(
    await crypto.subtle.deriveBits(
      { name: "ECDH", public: uaKey } as unknown as SubtleCryptoDeriveKeyAlgorithm,
      keyPair.privateKey,
      256,
    ),
  );

  const enc = new TextEncoder();
  const prkKey = await hmacSha256(authSecret, ecdhSecret);
  const keyInfo = concatBytes(
    enc.encode("WebPush: info\0"),
    uaPublic,
    asPublic,
  );
  const ikm = await hkdfExpandSingle(prkKey, keyInfo, 32);

  const salt = options?.salt ?? crypto.getRandomValues(new Uint8Array(16));
  const prk = await hmacSha256(salt, ikm);
  const cek = await hkdfExpandSingle(
    prk,
    enc.encode("Content-Encoding: aes128gcm\0"),
    16,
  );
  const nonce = await hkdfExpandSingle(
    prk,
    enc.encode("Content-Encoding: nonce\0"),
    12,
  );

  const plaintext = concatBytes(
    enc.encode(JSON.stringify(payload)),
    new Uint8Array([0x02]),
  );
  const aesKey = await crypto.subtle.importKey(
    "raw",
    toArrayBuffer(cek),
    { name: "AES-GCM" },
    false,
    ["encrypt"],
  );
  const ciphertext = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: "AES-GCM", iv: toArrayBuffer(nonce), tagLength: 128 },
      aesKey,
      toArrayBuffer(plaintext),
    ),
  );

  const header = new Uint8Array(16 + 4 + 1 + asPublic.length);
  header.set(salt, 0);
  new DataView(header.buffer).setUint32(16, 4096, false);
  header[20] = asPublic.length;
  header.set(asPublic, 21);

  return concatBytes(header, ciphertext);
}

export function resolveVapidConfig(env: {
  VAPID_PUBLIC_KEY?: string;
  VAPID_PRIVATE_KEY?: string;
  VAPID_SUBJECT?: string;
}): VapidConfig | null {
  const publicKey = env.VAPID_PUBLIC_KEY?.trim();
  const privateKey = env.VAPID_PRIVATE_KEY?.trim();
  if (!publicKey || !privateKey) {
    return null;
  }
  return {
    publicKey,
    privateKey,
    subject: env.VAPID_SUBJECT?.trim() || "mailto:ops@example.com",
  };
}

const VALID_TOPIC_RE = /^[A-Za-z0-9_-]{1,32}$/;

/**
 * Derive an RFC 8030 / Apple APNs-safe `Topic` header (<= 32 chars of `[A-Za-z0-9_-]`)
 * from an explicit topic or notification tag, or null when absent.
 */
export async function resolvePushTopic(
  topic?: string,
  tag?: string,
): Promise<string | null> {
  const cleanTopic = topic?.trim();
  if (cleanTopic && VALID_TOPIC_RE.test(cleanTopic)) {
    return cleanTopic;
  }
  const cleanTag = tag?.trim();
  if (!cleanTag) {
    return null;
  }
  if (VALID_TOPIC_RE.test(cleanTag)) {
    return cleanTag;
  }
  const digest = new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(cleanTag)),
  );
  return `t_${base64UrlEncode(digest).slice(0, 22)}`;
}

export async function sendWebPushNotification(
  subscription: PushSubscriptionRecord,
  payload: WebPushPayload,
  config: VapidConfig,
  fetchImpl: typeof fetch = (...args) => globalThis.fetch(...args),
): Promise<WebPushSendOutcome> {
  try {
    const [authorization, body, topic] = await Promise.all([
      createVapidAuthorizationHeader(subscription.endpoint, config),
      encryptWebPushPayload(payload, subscription),
      resolvePushTopic(payload.topic, payload.tag),
    ]);

    const ttlSeconds =
      typeof payload.ttl === "number" &&
      Number.isFinite(payload.ttl) &&
      payload.ttl >= 0 &&
      payload.ttl <= 2_419_200
        ? Math.floor(payload.ttl)
        : 86_400;
    const urgency: WebPushUrgency =
      payload.urgency ?? (payload.severity === "info" ? "normal" : "high");

    const headers: Record<string, string> = {
      Authorization: authorization,
      "Content-Type": "application/octet-stream",
      "Content-Encoding": "aes128gcm",
      TTL: String(ttlSeconds),
      Urgency: urgency,
    };
    if (topic) {
      headers.Topic = topic;
    }

    const response = await fetchImpl(subscription.endpoint, {
      method: "POST",
      headers,
      body: toArrayBuffer(body),
    });

    const expired = response.status === 404 || response.status === 410;
    if (response.ok) {
      return {
        endpoint: subscription.endpoint,
        ok: true,
        status: response.status,
        expired: false,
      };
    }

    let detail = "";
    try {
      detail = (await response.text()).slice(0, 200);
    } catch {
      detail = "";
    }
    return {
      endpoint: subscription.endpoint,
      ok: false,
      status: response.status,
      expired,
      error: `HTTP ${response.status}${detail ? `: ${detail}` : ""}`,
    };
  } catch (err) {
    return {
      endpoint: subscription.endpoint,
      ok: false,
      status: 0,
      expired: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export async function dispatchWebPushBatch(
  subscriptions: PushSubscriptionRecord[],
  payload: WebPushPayload,
  config: VapidConfig | null,
  fetchImpl: typeof fetch = (...args) => globalThis.fetch(...args),
): Promise<WebPushBatchResult> {
  if (!config) {
    return {
      configured: false,
      attempted: 0,
      delivered: 0,
      expired_endpoints: [],
      failures: [],
      outcomes: [],
    };
  }

  const outcomes = await Promise.all(
    subscriptions.map((sub) =>
      sendWebPushNotification(sub, payload, config, fetchImpl),
    ),
  );

  const expired_endpoints = outcomes
    .filter((o) => o.expired)
    .map((o) => o.endpoint);
  const failures = outcomes.filter((o) => !o.ok && !o.expired);
  const delivered = outcomes.filter((o) => o.ok).length;

  return {
    configured: true,
    attempted: subscriptions.length,
    delivered,
    expired_endpoints,
    failures,
    outcomes,
  };
}
