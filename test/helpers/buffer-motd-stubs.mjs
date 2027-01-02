// Stand-in for @/lib/db in test/buffer-motd.test.js, so importing the cron
// route needs no AWS credentials or DynamoDB table. The test sets the meme to
// return on globalThis.__bufferMotd and can read back how often it was asked.
const state = (globalThis.__bufferMotd ??= { meme: null, calls: 0, claims: new Set() });

export async function getMemeOfDay() {
  state.calls += 1;
  return state.meme;
}

// In-memory stand-ins for the marker writes. The check and the add have no
// await between them, so they are atomic like the real conditional put.
export async function claimBufferPost(channelId, memeId) {
  const key = `${channelId}|${memeId}`;
  if (state.claims.has(key)) return false;
  state.claims.add(key);
  return true;
}

export async function releaseBufferPost(channelId, memeId) {
  state.claims.delete(`${channelId}|${memeId}`);
}
