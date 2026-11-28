/** Constant-time comparison for credential headers via fixed-length SHA-256
 * digests so neither byte content nor key length leaks through timing. */
export async function keysMatch(a: string, b: string): Promise<boolean> {
  // Fail closed on an absent or empty key before hashing.
  if (!a || !b) return false;
  const enc = new TextEncoder();
  const [ah, bh] = await Promise.all([
    crypto.subtle.digest("SHA-256", enc.encode(a)),
    crypto.subtle.digest("SHA-256", enc.encode(b)),
  ]);
  const ab = new Uint8Array(ah);
  const bb = new Uint8Array(bh);
  let diff = 0;
  for (let i = 0; i < ab.length; i++) {
    diff |= (ab[i] ?? 0) ^ (bb[i] ?? 0);
  }
  return diff === 0;
}
