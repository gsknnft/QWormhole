/**
 * QWormhole legacy signing scheme (`sigilnet-raw-json-v0`).
 *
 * This is a third copy of the same raw-JSON scheme that also lives in
 * `src/sigilnet/src/main/crypto.ts` and `shared-tools/src/crypto/index.ts`.
 * All three sign `JSON.stringify(evt)` directly, which makes a signature a
 * function of *key insertion order* rather than of the event's meaning:
 *
 * ```ts
 * signEventLegacy({ a: 1, b: 2 }, sk) !== signEventLegacy({ b: 2, a: 1 }, sk)
 * ```
 *
 * Both objects are the same event. Any hop that reserializes — a proxy, a
 * structured clone, a JSON round-trip through a store that normalises key
 * order — can therefore invalidate a signature that was never tampered with.
 *
 * The canonical scheme lives in `@sigilnet/core/protocol`. It sorts keys
 * recursively before signing, so it signs the event rather than one particular
 * serialization of it. New code must use that one.
 *
 * This module is retained only for wire compatibility with QWormhole peers
 * already running the legacy scheme (see `../tunnel`). The two schemes are
 * **not** interoperable: a legacy signature does not verify under the protocol
 * verifier and vice versa, except by coincidence when the object's keys already
 * happen to be in sorted order. `src/sigilnet/src/protocol/signer.test.ts` is
 * the executable statement of that boundary.
 *
 * @deprecated Prefer `@sigilnet/core/protocol`.
 */

import nacl from "tweetnacl";
import util from "tweetnacl-util";

const { decodeUTF8, encodeBase64, decodeBase64 } = util;

/**
 * Identifier for the serialization rule these signatures are bound to.
 *
 * Legacy signatures are bare base64 with nothing on the wire saying which
 * scheme produced them, so this constant exists to let call sites and logs
 * name the scheme even though the signature itself cannot.
 */
export const LEGACY_SIGNING_SCHEME = "sigilnet-raw-json-v0" as const;

/**
 * Generate an Ed25519 key pair.
 *
 * Key generation is scheme-neutral — the same key pair works with both the
 * legacy and canonical signers. Only the serialization rule differs.
 */
export function generateKeyPair() {
  const kp = nacl.sign.keyPair();
  return {
    publicKey: encodeBase64(kp.publicKey),
    secretKey: encodeBase64(kp.secretKey)
  };
}

/**
 * Sign an event under the legacy raw-JSON scheme.
 *
 * @deprecated Use `signEvent` from `@sigilnet/core/protocol`, which
 * canonicalizes keys first. Only use this to talk to peers already speaking
 * {@link LEGACY_SIGNING_SCHEME}.
 */
export function signEventLegacy(evt: object, secretKey: string) {
  const msg = decodeUTF8(JSON.stringify(evt));
  const sig = nacl.sign.detached(msg, decodeBase64(secretKey));
  return encodeBase64(sig);
}

/**
 * Verify an event signed under the legacy raw-JSON scheme.
 *
 * @deprecated Use `verifySignature` from `@sigilnet/core/protocol`. Only use
 * this to talk to peers already speaking {@link LEGACY_SIGNING_SCHEME}.
 */
export function verifyEventLegacy(evt: object, sig: string, publicKey: string) {
  try {
    const msg = decodeUTF8(JSON.stringify(evt));
    return nacl.sign.detached.verify(msg, decodeBase64(sig), decodeBase64(publicKey));
  } catch (_) {
    return false;
  }
}

// Deliberately no unqualified `signEvent` / `verifyEvent` aliases here. Those
// names belong to the canonical scheme in `@sigilnet/core/protocol`; exporting
// them from both places is what let two incompatible schemes share one
// vocabulary. Reaching for the legacy scheme should require saying so.
