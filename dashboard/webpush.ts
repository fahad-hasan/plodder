// Web Push for Plodder's notifications (plan 2026-12-14-plodder-notifications), with node:crypto only: payload
// encryption per RFC 8291 (aes128gcm, RFC 8188) and VAPID (RFC 8292) signing. No package is needed.

import { createCipheriv, createECDH, createHmac, createPrivateKey, generateKeyPairSync, randomBytes, sign } from "node:crypto";

export interface PushSub { endpoint: string; keys: { p256dh: string; auth: string } }
export interface VapidKeys { publicKey: string; jwk: { kty: string; crv: string; x: string; y: string; d: string } }

const hmac = (key: Buffer, data: Buffer) => createHmac("sha256", key).update(data).digest();

/** A new VAPID key pair: the public key as the 65-byte uncompressed point (base64url) the browser asks for. */
export function newVapidKeys(): VapidKeys {
  const { privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const jwk = privateKey.export({ format: "jwk" }) as VapidKeys["jwk"];
  const publicKey = Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x, "base64url"), Buffer.from(jwk.y, "base64url")]).toString("base64url");
  return { publicKey, jwk };
}

/** The Authorization header for one push: a JWT for the push service's origin, valid 12 hours. The subject is a
 *  placeholder address on purpose: it goes to the push service, and nothing personal belongs there. */
export function vapidAuth(endpoint: string, keys: VapidKeys, now = Date.now()): string {
  const enc = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const unsigned = `${enc({ typ: "JWT", alg: "ES256" })}.${enc({ aud: new URL(endpoint).origin, exp: Math.floor(now / 1000) + 12 * 3600, sub: "mailto:plodder@example.com" })}`;
  const sig = sign("sha256", Buffer.from(unsigned), { key: createPrivateKey({ key: keys.jwk, format: "jwk" }), dsaEncoding: "ieee-p1363" });
  return `vapid t=${unsigned}.${sig.toString("base64url")}, k=${keys.publicKey}`;
}

/** Encrypts one payload for a subscription (a single aes128gcm record). `fixed` is for the RFC's test vector only. */
export function encryptPayload(plain: Buffer, sub: { p256dh: string; auth: string }, fixed?: { asPrivate: Buffer; salt: Buffer; rs: number }): Buffer {
  const uaPublic = Buffer.from(sub.p256dh, "base64url"), authSecret = Buffer.from(sub.auth, "base64url");
  const as = createECDH("prime256v1");
  if (fixed) as.setPrivateKey(fixed.asPrivate); else as.generateKeys();
  const asPublic = as.getPublicKey();
  const ecdh = as.computeSecret(uaPublic);
  const ikm = hmac(hmac(authSecret, ecdh), Buffer.concat([Buffer.from("WebPush: info\0"), uaPublic, asPublic, Buffer.from([1])]));
  const salt = fixed?.salt ?? randomBytes(16), rs = fixed?.rs ?? 4096;
  const prk = hmac(salt, ikm);
  const cek = hmac(prk, Buffer.from("Content-Encoding: aes128gcm\0\x01", "binary")).subarray(0, 16);
  const nonce = hmac(prk, Buffer.from("Content-Encoding: nonce\0\x01", "binary")).subarray(0, 12);
  const c = createCipheriv("aes-128-gcm", cek, nonce);
  const body = Buffer.concat([c.update(Buffer.concat([plain, Buffer.from([2])])), c.final(), c.getAuthTag()]);
  const head = Buffer.alloc(21); salt.copy(head, 0); head.writeUInt32BE(rs, 16); head[20] = asPublic.length;
  return Buffer.concat([head, asPublic, body]);
}

/** Sends one notification. `gone` means the browser dropped the subscription (404/410): forget it. */
export async function sendPush(sub: PushSub, payload: unknown, keys: VapidKeys): Promise<{ ok: boolean; gone: boolean; status: number }> {
  try {
    const r = await fetch(sub.endpoint, {
      method: "POST",
      headers: { Authorization: vapidAuth(sub.endpoint, keys), TTL: "86400", Urgency: "high", "Content-Encoding": "aes128gcm", "Content-Type": "application/octet-stream" },
      body: encryptPayload(Buffer.from(JSON.stringify(payload)), sub.keys),
      signal: AbortSignal.timeout(15_000),
    });
    return { ok: r.ok, gone: r.status === 404 || r.status === 410, status: r.status };
  } catch { return { ok: false, gone: false, status: 0 }; }
}

/** Only real push services: https, and never this machine or a private address (the endpoint comes from a page). */
export function validSub(s: any): s is PushSub {
  try {
    const u = new URL(String(s?.endpoint));
    if (u.protocol !== "https:" || /^(localhost|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|\[|0\.|169\.254\.)/i.test(u.hostname) || /\.ts\.net$/i.test(u.hostname)) return false;
    return Buffer.from(String(s?.keys?.p256dh), "base64url").length === 65 && Buffer.from(String(s?.keys?.auth), "base64url").length === 16;
  } catch { return false; }
}
