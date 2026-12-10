/**
 * Pinned payload signing keys.
 *
 * The public key(s) this client will accept a payload signature from. They are PINNED here,
 * inside the local application, and never fetched: a key that arrived with the payload would be
 * trusted by definition and would prove nothing.
 *
 * The value below is the public half of `server/keys/signing-key.public.json`. If the server
 * operator rotates the signing key, this file must be updated; until then the local server
 * refuses every payload, which is the intended failure mode.
 */

export default [
  {
    id: 'ify',
    jwk: {
      crv: 'Ed25519',
      kty: 'OKP',
      x: 'PGwk2JNwKgF2Fsk-8iKoDadKsE24fFerg_p5tViuw9Y'
    }
  }
];
