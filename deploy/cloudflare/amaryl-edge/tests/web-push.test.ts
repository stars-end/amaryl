import { importJWK, jwtVerify } from "jose";
import { describe, expect, it, vi } from "vitest";
import {
  base64UrlDecode,
  base64UrlEncode,
  createVapidAuthorizationHeader,
  dispatchWebPushBatch,
  encryptWebPushPayload,
} from "../src/web-push.js";

function toBuf(bytes: Uint8Array): ArrayBuffer {
  return bytes.buffer.slice(
    bytes.byteOffset,
    bytes.byteOffset + bytes.byteLength,
  ) as ArrayBuffer;
}

function concat(...chunks: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(chunks.reduce((n, c) => n + c.byteLength, 0));
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out;
}

async function hmacSha256(key: Uint8Array, data: Uint8Array): Promise<Uint8Array> {
  const k = await crypto.subtle.importKey(
    "raw",
    toBuf(key),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  return new Uint8Array(await crypto.subtle.sign("HMAC", k, toBuf(data)));
}

describe("Web Push RFC 8291/8292 pure WebCrypto implementation", () => {
  it("signs valid ES256 VAPID JWTs and encrypts aes128gcm payloads decryptable by the subscriber", async () => {
    const vapidKeys = (await crypto.subtle.generateKey(
      { name: "ECDSA", namedCurve: "P-256" },
      true,
      ["sign", "verify"],
    )) as CryptoKeyPair;
    const vapidJwk = (await crypto.subtle.exportKey(
      "jwk",
      vapidKeys.privateKey,
    )) as JsonWebKey;
    const vapidPubRaw = new Uint8Array(
      (await crypto.subtle.exportKey("raw", vapidKeys.publicKey)) as ArrayBuffer,
    );
    const vapidPubB64 = base64UrlEncode(vapidPubRaw);
    const vapidPrivB64 = vapidJwk.d!;

    const endpoint = "https://web.push.apple.com/QTestApplePush123";
    const authHeader = await createVapidAuthorizationHeader(endpoint, {
      publicKey: vapidPubB64,
      privateKey: vapidPrivB64,
      subject: "mailto:ops@example.com",
    });
    expect(authHeader.startsWith("vapid t=")).toBe(true);
    const jwt = authHeader.slice("vapid t=".length).split(",")[0]!;

    // Note: WebCrypto ECDSA produces IEEE P1363 raw (r||s), which matches ES256 JWS.
    const verifyKey = await importJWK(
      { kty: "EC", crv: "P-256", x: vapidJwk.x, y: vapidJwk.y },
      "ES256",
    );
    const verified = await jwtVerify(jwt, verifyKey, {
      audience: "https://web.push.apple.com",
    });
    expect(verified.payload.sub).toBe("mailto:ops@example.com");

    // Subscriber ECDH keypair + auth secret
    const uaKeys = (await crypto.subtle.generateKey(
      { name: "ECDH", namedCurve: "P-256" },
      true,
      ["deriveBits"],
    )) as CryptoKeyPair;
    const uaPubRaw = new Uint8Array(
      (await crypto.subtle.exportKey("raw", uaKeys.publicKey)) as ArrayBuffer,
    );
    const authSecret = crypto.getRandomValues(new Uint8Array(16));

    const payload = {
      title: "build-host freeze alert",
      body: "Heartbeat missing >3m",
      url: "/work",
      severity: "critical" as const,
    };

    const encrypted = await encryptWebPushPayload(payload, {
      p256dh: base64UrlEncode(uaPubRaw),
      auth: base64UrlEncode(authSecret),
    });

    // Decrypt using subscriber private key per RFC 8291
    const salt = encrypted.slice(0, 16);
    const rs = new DataView(encrypted.buffer, encrypted.byteOffset).getUint32(
      16,
      false,
    );
    expect(rs).toBe(4096);
    const idLen = encrypted[20]!;
    expect(idLen).toBe(65);
    const asPublic = encrypted.slice(21, 21 + idLen);
    const ciphertext = encrypted.slice(21 + idLen);

    const asKey = await crypto.subtle.importKey(
      "raw",
      toBuf(asPublic),
      { name: "ECDH", namedCurve: "P-256" },
      false,
      [],
    );
    const shared = new Uint8Array(
      await crypto.subtle.deriveBits(
        { name: "ECDH", public: asKey } as unknown as SubtleCryptoDeriveKeyAlgorithm,
        uaKeys.privateKey,
        256,
      ),
    );
    const enc = new TextEncoder();
    const prkKey = await hmacSha256(authSecret, shared);
    const keyInfo = concat(enc.encode("WebPush: info\0"), uaPubRaw, asPublic);
    const ikm = (await hmacSha256(prkKey, concat(keyInfo, new Uint8Array([0x01])))).slice(0, 32);
    const prk = await hmacSha256(salt, ikm);
    const cek = (
      await hmacSha256(
        prk,
        concat(enc.encode("Content-Encoding: aes128gcm\0"), new Uint8Array([0x01])),
      )
    ).slice(0, 16);
    const nonce = (
      await hmacSha256(
        prk,
        concat(enc.encode("Content-Encoding: nonce\0"), new Uint8Array([0x01])),
      )
    ).slice(0, 12);

    const aesKey = await crypto.subtle.importKey(
      "raw",
      toBuf(cek),
      { name: "AES-GCM" },
      false,
      ["decrypt"],
    );
    const decrypted = new Uint8Array(
      await crypto.subtle.decrypt(
        { name: "AES-GCM", iv: toBuf(nonce), tagLength: 128 },
        aesKey,
        toBuf(ciphertext),
      ),
    );
    expect(decrypted[decrypted.length - 1]).toBe(0x02);
    const decodedJson = JSON.parse(
      new TextDecoder().decode(decrypted.slice(0, -1)),
    );
    expect(decodedJson).toEqual(payload);
  });

  it("classifies 201 delivered, 410 expired, and 503 transient failure cleanly", async () => {
    const vapidKeys = (await crypto.subtle.generateKey(
      { name: "ECDSA", namedCurve: "P-256" },
      true,
      ["sign", "verify"],
    )) as CryptoKeyPair;
    const vapidJwk = (await crypto.subtle.exportKey(
      "jwk",
      vapidKeys.privateKey,
    )) as JsonWebKey;
    const vapidPubRaw = new Uint8Array(
      (await crypto.subtle.exportKey("raw", vapidKeys.publicKey)) as ArrayBuffer,
    );

    const uaKeys = (await crypto.subtle.generateKey(
      { name: "ECDH", namedCurve: "P-256" },
      true,
      ["deriveBits"],
    )) as CryptoKeyPair;
    const p256dh = base64UrlEncode(
      new Uint8Array(
        (await crypto.subtle.exportKey("raw", uaKeys.publicKey)) as ArrayBuffer,
      ),
    );
    const auth = base64UrlEncode(crypto.getRandomValues(new Uint8Array(16)));

    const mockFetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("ok")) return new Response(null, { status: 201 });
      if (url.includes("gone")) return new Response("gone", { status: 410 });
      return new Response("upstream down", { status: 503 });
    });

    const res = await dispatchWebPushBatch(
      [
        {
          endpoint: "https://web.push.apple.com/ok",
          p256dh,
          auth,
          user_agent: "iPhone",
          principal: "owner",
          created_at: "2026-12-07T00:00:00Z",
          updated_at: "2026-12-07T00:00:00Z",
        },
        {
          endpoint: "https://web.push.apple.com/gone",
          p256dh,
          auth,
          user_agent: "Old iPhone",
          principal: "owner",
          created_at: "2026-12-07T00:00:00Z",
          updated_at: "2026-12-07T00:00:00Z",
        },
        {
          endpoint: "https://fcm.googleapis.com/retry",
          p256dh,
          auth,
          user_agent: "Chrome",
          principal: "owner",
          created_at: "2026-12-07T00:00:00Z",
          updated_at: "2026-12-07T00:00:00Z",
        },
      ],
      { title: "Test", body: "Hello" },
      {
        publicKey: base64UrlEncode(vapidPubRaw),
        privateKey: base64UrlDecode(vapidJwk.d!).length === 32 ? vapidJwk.d! : "",
        subject: "mailto:ops@example.com",
      },
      mockFetch as unknown as typeof fetch,
    );

    expect(res.configured).toBe(true);
    expect(res.delivered).toBe(1);
    expect(res.expired_endpoints).toEqual(["https://web.push.apple.com/gone"]);
    expect(res.failures).toHaveLength(1);
    expect(res.failures[0]?.endpoint).toBe("https://fcm.googleapis.com/retry");
  });

  it("sends APNs Urgency, TTL, and safe <=32 char Topic headers when urgency/tag are set", async () => {
    const vapidKeys = (await crypto.subtle.generateKey(
      { name: "ECDSA", namedCurve: "P-256" },
      true,
      ["sign", "verify"],
    )) as CryptoKeyPair;
    const vapidJwk = (await crypto.subtle.exportKey(
      "jwk",
      vapidKeys.privateKey,
    )) as JsonWebKey;
    const vapidPubRaw = new Uint8Array(
      (await crypto.subtle.exportKey("raw", vapidKeys.publicKey)) as ArrayBuffer,
    );
    const uaKeys = (await crypto.subtle.generateKey(
      { name: "ECDH", namedCurve: "P-256" },
      true,
      ["deriveBits"],
    )) as CryptoKeyPair;
    const p256dh = base64UrlEncode(
      new Uint8Array(
        (await crypto.subtle.exportKey("raw", uaKeys.publicKey)) as ArrayBuffer,
      ),
    );
    const auth = base64UrlEncode(crypto.getRandomValues(new Uint8Array(16)));

    const capturedHeaders: Array<Record<string, string>> = [];
    const mockFetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const hdrs: Record<string, string> = {};
      if (init?.headers && typeof init.headers === "object") {
        for (const [k, v] of Object.entries(init.headers as Record<string, string>)) {
          hdrs[k] = v;
        }
      }
      capturedHeaders.push(hdrs);
      return new Response(null, { status: 201 });
    });

    const res = await dispatchWebPushBatch(
      [
        {
          endpoint: "https://web.push.apple.com/QTestAppleEndpoint",
          p256dh,
          auth,
          user_agent: "iPhone Safari PWA",
          principal: "founder",
          created_at: "2026-12-10T00:00:00Z",
          updated_at: "2026-12-10T00:00:00Z",
        },
      ],
      {
        title: "Needs you: example",
        body: "Approve action (bd-123)",
        url: "/#/needs/bd-123",
        tag: "amaryl:needs-you:bd-very-long-bead-identifier-12345",
        urgency: "high",
      },
      {
        publicKey: base64UrlEncode(vapidPubRaw),
        privateKey: vapidJwk.d!,
        subject: "mailto:ops@example.com",
      },
      mockFetch as unknown as typeof fetch,
    );

    expect(res.delivered).toBe(1);
    expect(capturedHeaders).toHaveLength(1);
    expect(capturedHeaders[0]?.Urgency).toBe("high");
    expect(capturedHeaders[0]?.TTL).toBe("86400");
    expect(capturedHeaders[0]?.["Content-Encoding"]).toBe("aes128gcm");
    expect(capturedHeaders[0]?.Topic).toMatch(/^[A-Za-z0-9_-]{1,32}$/);
  });
});
