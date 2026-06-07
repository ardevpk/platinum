// Read-only verifier: for every webhook row, report whether the secret is
// encrypted (secret_enc set, plaintext null) and whether secret_enc actually
// decrypts back to a usable signing secret. Proves the encrypt→DB→decrypt path
// the emitter relies on. Run on the CP with DATABASE_URL + PT_SECRETS_KEY.
import { db } from '../src/db/client';
import { webhooks } from '../src/db/schema';
import { decrypt } from '../src/secrets';

const rows = await db.select().from(webhooks);
let plaintextRemaining = 0;
for (const w of rows) {
  let decOk = false, decLen = 0;
  try { const s = w.secretEnc ? decrypt(w.secretEnc) : ''; decOk = !!s; decLen = s.length; } catch { decOk = false; }
  if (w.secret) plaintextRemaining++;
  console.log(JSON.stringify({ id: w.id, encSet: !!w.secretEnc, plaintextNull: w.secret == null, decryptOk: decOk, secretLen: decLen }));
}
console.log(`SUMMARY: ${rows.length} webhook(s), plaintext-remaining=${plaintextRemaining} (must be 0)`);
process.exit(0);
