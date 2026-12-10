// Generates a VAPID key pair for Web Push. The private key is saved to .vapid.json (gitignored)
// and must be uploaded as a Worker secret; the public key goes in wrangler.toml.
import { writeFileSync, existsSync } from 'node:fs';

const out = new URL('../.vapid.json', import.meta.url);
if (existsSync(out)) {
  console.error('.vapid.json already exists; delete it first if you really want new keys.');
  process.exit(1);
}
const kp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
const jwk = await crypto.subtle.exportKey('jwk', kp.privateKey);
const raw = new Uint8Array(await crypto.subtle.exportKey('raw', kp.publicKey));
const publicKey = Buffer.from(raw).toString('base64url');
writeFileSync(out, JSON.stringify({ publicKey, privateKey: jwk.d }, null, 2));
console.log(publicKey);
