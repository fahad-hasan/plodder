import { describe, expect, test } from "bun:test";
import { createECDH, createPublicKey, verify } from "node:crypto";
import { encryptPayload, newVapidKeys, vapidAuth } from "../../dashboard/webpush";

// Plan 2026-12-14-plodder-notifications: Web Push with node:crypto only.
const b64u = (s: string) => Buffer.from(s, "base64url");

describe("web push", () => {
  test("encryption matches the RFC 8291 appendix A example", () => {
    const body = encryptPayload(
      Buffer.from("When I grow up, I want to be a watermelon"),
      { p256dh: "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4", auth: "BTBZMqHH6r4Tts7J_aSIgg" },
      { asPrivate: b64u("yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw"), salt: b64u("DGv6ra1nlYgDCS1FRnbzlw"), rs: 4096 },
    );
    expect(body.toString("base64url")).toBe(
      "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN",
    );
  });

  test("fresh keys and salt each time decrypt-shape: header carries the salt, record size and sender key", () => {
    const ua = createECDH("prime256v1"); ua.generateKeys();
    const sub = { p256dh: ua.getPublicKey().toString("base64url"), auth: Buffer.alloc(16, 7).toString("base64url") };
    const a = encryptPayload(Buffer.from("hi"), sub), b = encryptPayload(Buffer.from("hi"), sub);
    expect(a.equals(b)).toBe(false);
    expect(a.readUInt32BE(16)).toBe(4096);
    expect(a[20]).toBe(65);
    expect(a.length).toBe(16 + 4 + 1 + 65 + 2 + 1 + 16);   // header, "hi", the 0x02 delimiter, GCM tag
  });

  test("the VAPID header is an ES256 JWT for the push service's origin, signed by the public key it names", () => {
    const keys = newVapidKeys();
    expect(b64u(keys.publicKey).length).toBe(65);
    const h = vapidAuth("https://fcm.googleapis.com/fcm/send/abc", keys, 1_800_000_000_000);
    const m = /^vapid t=([\w-]+)\.([\w-]+)\.([\w-]+), k=([\w-]+)$/.exec(h)!;
    expect(m).not.toBeNull();
    expect(JSON.parse(b64u(m[1]).toString())).toEqual({ typ: "JWT", alg: "ES256" });
    const claims = JSON.parse(b64u(m[2]).toString());
    expect(claims.aud).toBe("https://fcm.googleapis.com");
    expect(claims.exp).toBe(1_800_000_000 + 12 * 3600);
    expect(claims.sub).toMatch(/^mailto:/);
    expect(m[4]).toBe(keys.publicKey);
    const pub = createPublicKey({ key: { kty: "EC", crv: "P-256", x: keys.jwk.x, y: keys.jwk.y }, format: "jwk" });
    expect(verify("sha256", Buffer.from(`${m[1]}.${m[2]}`), { key: pub, dsaEncoding: "ieee-p1363" }, b64u(m[3]))).toBe(true);
  });
});
