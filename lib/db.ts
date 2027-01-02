import { unstable_noStore as noStore } from "next/cache";
import {
  BatchGetCommand,
  DeleteCommand,
  GetCommand,
  PutCommand,
  QueryCommand,
  ScanCommand,
  UpdateCommand,
} from "@aws-sdk/lib-dynamodb";
import { randomUUID } from "crypto";
import { dynamo, TABLE } from "./dynamo";
import type {
  DbBagsToken,
  DbComment,
  DbMeme,
  DbMintRequest,
  DbPendingUpload,
  DbUser,
  MintStatus,
  OpenReport,
  Tab,
} from "./types";
import { NFT_ORPHANED_UPLOAD_RETENTION_SECONDS } from "./nft-config";
import type { PartnerAttribution } from "./bags-server";
import { REFERRAL_ATTACH_WINDOW_HOURS, utcDateKey, isoWeekKey } from "./points-config";

const PENDING_UPLOAD_TTL_SECONDS = 24 * 60 * 60;

const CLOUDFRONT_DOMAIN = process.env.CLOUDFRONT_DOMAIN ?? "";

function cfUrl(s3Key: string): string {
  return CLOUDFRONT_DOMAIN
    ? `https://${CLOUDFRONT_DOMAIN}/${s3Key}`
    : `/api/image/${s3Key}`;
}

function parseMeme(item: Record<string, unknown>): DbMeme {
  return {
    id: item.memeId as string,
    creatorId: item.creatorId as string,
    ownerId: item.ownerId as string,
    creatorWalletAddr: item.creatorWalletAddr as string | undefined,
    s3Key: item.s3Key as string,
    imageUrl: cfUrl(item.s3Key as string),
    caption: item.caption as string,
    nftMint: item.nftMint as string | undefined,
    status: (item.status as DbMeme["status"]) ?? "active",
    likeCount: (item.likeCount as number) ?? 0,
    commentCount: (item.commentCount as number) ?? 0,
    score: (item.score as number) ?? 0,
    listingPrice: item.listingPrice as number | undefined,
    createdAt: item.createdAt as string,
  };
}

function parsePendingUpload(item: Record<string, unknown>): DbPendingUpload {
  return {
    id: item.pendingId as string,
    creatorId: item.creatorId as string,
    s3Key: item.s3Key as string,
    caption: item.caption as string,
    status: item.status as DbPendingUpload["status"],
    reason: item.reason as string | undefined,
    createdAt: item.createdAt as string,
  };
}

function parseComment(item: Record<string, unknown>): DbComment {
  return {
    id: item.commentId as string,
    memeId: item.memeId as string,
    userId: item.userId as string,
    walletAddr: item.walletAddr as string | undefined,
    body: item.body as string,
    createdAt: item.createdAt as string,
  };
}

function parseBagsToken(item: Record<string, unknown>): DbBagsToken {
  return {
    creatorId: item.creatorId as string,
    // Rows written before per-meme binding have no memeId and a TOKEN#PRIMARY
    // key. They still read back, and still represent the creator, but no meme
    // claims them — so a creator carrying one can still launch from a new meme.
    memeId: (item.memeId as string) ?? "",
    tokenMint: item.tokenMint as string,
    symbol: item.symbol as string,
    name: item.name as string,
    // Legacy rows only have the old boolean: it was the invalid accountKeys
    // check's output, so `true` was at least attributed while `false` proved
    // nothing and maps to "unknown", not "not_attributed".
    partnerAttribution:
      (item.partnerAttribution as PartnerAttribution | undefined) ??
      (item.partnerAttributed ? "attributed" : "unknown"),
    verifiedAt: item.verifiedAt as string,
  };
}

function parseUser(item: Record<string, unknown>): DbUser {
  return {
    userId: item.userId as string,
    email: item.email as string | undefined,
    walletAddr: item.walletAddr as string | undefined,
    walletVerifiedAt: item.walletVerifiedAt as string | undefined,
    displayName: item.displayName as string | undefined,
    authMethods: (item.authMethods as string[]) ?? [],
    bagsProjectId: item.bagsProjectId as string | undefined,
    creatorTokenAddr: item.creatorTokenAddr as string | undefined,
    creatorTokenSymbol: item.creatorTokenSymbol as string | undefined,
    credScore: (item.credScore as number) ?? 0,
    createdAt: item.createdAt as string,
  };
}

// Batch-fetch multiple USER# rows in one round trip, keyed by userId (KAN-75
// follow-up). Lets the meme-serving functions below check every creator's
// current walletVerifiedAt without a read per meme: one extra BatchGet for
// the distinct creators in a page, alongside the BatchGet they already do for
// the meme rows themselves.
// BatchGetItem rejects more than 100 keys per call and, separately, can
// return only some of a request's keys under throttling (UnprocessedKeys),
// so any caller with an unbounded key list needs both chunking and a retry
// loop, not just one or the other. getUsersByIds below predates this and
// keeps its own copy of the same logic; this is for callers added after it
// (hydrateFeedItems, getReportedMemeIds) that need the identical guarantee
// over MEME# and REPORT# keys instead of USER# keys.
async function batchGetAll(
  keys: { PK: string; SK: string }[]
): Promise<Record<string, unknown>[]> {
  const responses: Record<string, unknown>[] = [];
  for (let i = 0; i < keys.length; i += 100) {
    let chunk = keys.slice(i, i + 100);
    while (chunk.length > 0) {
      const result = await dynamo.send(
        new BatchGetCommand({ RequestItems: { [TABLE]: { Keys: chunk } } })
      );
      responses.push(...(result.Responses?.[TABLE] ?? []));
      const unprocessed = result.UnprocessedKeys?.[TABLE]?.Keys as
        | { PK: string; SK: string }[]
        | undefined;
      chunk = unprocessed ?? [];
      if (chunk.length > 0) await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }
  return responses;
}

export async function getUsersByIds(userIds: string[]): Promise<Map<string, DbUser>> {
  const unique = [...new Set(userIds)];
  if (unique.length === 0) return new Map();

  const map = new Map<string, DbUser>();
  // BatchGetItem caps out at 100 keys and can return a partial result under
  // UnprocessedKeys (throttling), so a caller passing more than 100 distinct
  // ids (KAN-101's leaderboard/creator batches) still needs every user back.
  for (let i = 0; i < unique.length; i += 100) {
    let keys: { PK: string; SK: string }[] = unique
      .slice(i, i + 100)
      .map((id) => ({ PK: `USER#${id}`, SK: `USER#${id}` }));
    while (keys.length > 0) {
      const result = await dynamo.send(
        new BatchGetCommand({ RequestItems: { [TABLE]: { Keys: keys } } })
      );
      for (const item of result.Responses?.[TABLE] ?? []) {
        const user = parseUser(item as Record<string, unknown>);
        map.set(user.userId, user);
      }
      const unprocessed = result.UnprocessedKeys?.[TABLE]?.Keys as
        | { PK: string; SK: string }[]
        | undefined;
      keys = unprocessed ?? [];
      if (keys.length > 0) await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }
  return map;
}

// A creatorWalletAddr snapshot is safe to hand to a tip button only if the
// creator's USER# row currently has walletVerifiedAt set (KAN-75 follow-up).
// The snapshot on the meme itself never expires and is never touched when a
// creator later re-links, so this has to be re-checked against live user
// data on every serve, not cached on the meme or decided in a component.
function withVerifiedTipDestination(meme: DbMeme, creators: Map<string, DbUser>): DbMeme {
  if (!meme.creatorWalletAddr) return meme;
  const creator = creators.get(meme.creatorId);
  if (creator?.walletVerifiedAt) return meme;
  return { ...meme, creatorWalletAddr: undefined };
}

// Shared by getMemes and getFeedPage: BatchGet the full Meme items behind a
// GSI3 page's feed-item stubs, then apply the tip-destination gate. Pulled
// out because both callers need the exact same hydration, not because either
// one needed it alone.
async function hydrateFeedItems(
  items: Record<string, unknown>[]
): Promise<DbMeme[]> {
  if (items.length === 0) return [];

  const keys = items.map((item) => ({
    PK: `MEME#${item.memeId as string}`,
    SK: `MEME#${item.memeId as string}`,
  }));
  const responses = await batchGetAll(keys);
  const memes = responses
    .map((item) => parseMeme(item as Record<string, unknown>))
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));

  const creators = await getUsersByIds(
    memes.filter((m) => m.creatorWalletAddr).map((m) => m.creatorId)
  );
  return memes.map((m) => withVerifiedTipDestination(m, creators));
}

// Query FEED#GLOBAL via GSI3 (createdAt desc = newest first), BatchGet full items.
export async function getMemes(): Promise<DbMeme[]> {
  noStore();
  const feedResult = await dynamo.send(
    new QueryCommand({
      TableName: TABLE,
      IndexName: "GSI3",
      KeyConditionExpression: "GSI3PK = :pk",
      ExpressionAttributeValues: { ":pk": "FEED#GLOBAL" },
      ScanIndexForward: false,
    })
  );
  return hydrateFeedItems(feedResult.Items ?? []);
}

const FEED_PAGE_SIZE = 24;

// Base64url JSON of a GSI3 LastEvaluatedKey. It arrives from the URL on the
// next request, so it is untrusted: only a decoded object whose GSI3PK is
// exactly FEED#GLOBAL is honored, anything else (garbage base64, tampered
// PK, non-JSON) falls back to page 1 rather than being sent to DynamoDB.
function encodeFeedCursor(key: Record<string, unknown>): string {
  return Buffer.from(JSON.stringify(key), "utf8").toString("base64url");
}

function decodeFeedCursor(
  cursor: string | undefined
): Record<string, unknown> | undefined {
  if (!cursor) return undefined;
  try {
    const decoded: unknown = JSON.parse(
      Buffer.from(cursor, "base64url").toString("utf8")
    );
    if (
      decoded &&
      typeof decoded === "object" &&
      (decoded as Record<string, unknown>).GSI3PK === "FEED#GLOBAL"
    ) {
      return decoded as Record<string, unknown>;
    }
  } catch {
    // Falls through to page 1.
  }
  return undefined;
}

function feedCutoff(range: Tab): string | undefined {
  if (range === "today") {
    const now = new Date();
    return new Date(
      Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate())
    ).toISOString();
  }
  if (range === "week") {
    return new Date(Date.now() - 7 * 86400000).toISOString();
  }
  return undefined;
}

const FEED_PAGE_MAX_QUERIES = 5;

// Paginated, range-filtered GSI3 read for /browse (KAN-86). Unlike getMemes,
// this filters server-side on GSI3SK (createdAt) rather than pulling the
// whole feed and filtering in the client. Page size is fixed at 24, well
// under BatchGetCommand's 100-key limit.
//
// Same orphan-row problem as KAN-101's points leaderboard: a FEED#GLOBAL row
// on GSI3 can outlive its MEME# item (test data, a race during creation), so
// a flat Limit: FEED_PAGE_SIZE query can hydrate to almost nothing even
// though real memes exist further down the index. This keeps querying GSI3
// until it has FEED_PAGE_SIZE hydrated memes, the index is exhausted, or it
// has made FEED_PAGE_MAX_QUERIES queries. The cap bounds latency if orphan
// rows pile up; beyond it, cleaning up the orphan rows is the real fix, not
// more reads.
export async function getFeedPage(
  range: Tab,
  cursor?: string
): Promise<{ memes: DbMeme[]; nextCursor: string | null }> {
  noStore();
  const cutoff = feedCutoff(range);
  let exclusiveStartKey = decodeFeedCursor(cursor);

  const memes: DbMeme[] = [];
  let nextCursor: string | null = null;
  let exhausted = false;

  for (let queryCount = 0; queryCount < FEED_PAGE_MAX_QUERIES; queryCount++) {
    const values: Record<string, unknown> = { ":pk": "FEED#GLOBAL" };
    if (cutoff !== undefined) values[":cutoff"] = cutoff;

    const feedResult = await dynamo.send(
      new QueryCommand({
        TableName: TABLE,
        IndexName: "GSI3",
        KeyConditionExpression:
          cutoff !== undefined ? "GSI3PK = :pk AND GSI3SK >= :cutoff" : "GSI3PK = :pk",
        ExpressionAttributeValues: values,
        ScanIndexForward: false,
        Limit: FEED_PAGE_SIZE,
        ExclusiveStartKey: exclusiveStartKey,
      })
    );

    const items = feedResult.Items ?? [];
    const hydratedById = new Map(
      (await hydrateFeedItems(items)).map((meme) => [meme.id, meme])
    );

    // Walk the raw feed rows (already newest-first from the query) instead of
    // the hydrated list: if this page fills up mid-batch, the stopping row's
    // own key attributes become the cursor, so a page boundary can land
    // between two feed rows in the same batch without skipping or repeating
    // either one on the next call.
    let stoppedEarly = false;
    for (const item of items) {
      const meme = hydratedById.get(item.memeId as string);
      if (meme) memes.push(meme);
      if (memes.length >= FEED_PAGE_SIZE) {
        nextCursor = encodeFeedCursor({
          PK: item.PK,
          SK: item.SK,
          GSI3PK: item.GSI3PK,
          GSI3SK: item.GSI3SK,
        });
        stoppedEarly = true;
        break;
      }
    }
    if (stoppedEarly) break;

    exclusiveStartKey = feedResult.LastEvaluatedKey as
      | Record<string, unknown>
      | undefined;
    if (!exclusiveStartKey) {
      exhausted = true;
      break;
    }
  }

  if (!exhausted && nextCursor === null && exclusiveStartKey) {
    nextCursor = encodeFeedCursor(exclusiveStartKey);
  }

  return { memes: memes.slice(0, FEED_PAGE_SIZE), nextCursor };
}

// Query FEED#GLOBAL base table (score desc = highest score first), GetItem for full details.
export async function getMemeOfDay(): Promise<DbMeme | null> {
  noStore();
  const feedResult = await dynamo.send(
    new QueryCommand({
      TableName: TABLE,
      KeyConditionExpression: "PK = :pk",
      ExpressionAttributeValues: { ":pk": "FEED#GLOBAL" },
      ScanIndexForward: false,
      Limit: 1,
    })
  );
  const top = feedResult.Items?.[0];
  if (!top) return null;
  return getMemeById(top.memeId as string);
}

// Query LEADERBOARD#GLOBAL for meme counts per creator.
export async function getLeaderboardCounts(): Promise<
  { creatorId: string; memeCount: number }[]
> {
  noStore();
  const result = await dynamo.send(
    new QueryCommand({
      TableName: TABLE,
      KeyConditionExpression: "PK = :pk",
      ExpressionAttributeValues: { ":pk": "LEADERBOARD#GLOBAL" },
    })
  );
  return (result.Items ?? [])
    .map((item) => ({
      creatorId: item.creatorId as string,
      memeCount: (item.memeCount as number) ?? 0,
    }))
    .sort((a, b) => b.memeCount - a.memeCount);
}

// Flagged for review = never reachable by direct URL (KAN-44).
// Removed (admin takedown, KAN-43) reuses the same not-found handling.
export async function getMemeById(id: string): Promise<DbMeme | null> {
  noStore();
  const result = await dynamo.send(
    new GetCommand({
      TableName: TABLE,
      Key: { PK: `MEME#${id}`, SK: `MEME#${id}` },
    })
  );
  if (!result.Item) return null;
  const meme = parseMeme(result.Item as Record<string, unknown>);
  if (meme.status === "pending_review" || meme.status === "removed") return null;
  if (!meme.creatorWalletAddr) return meme;
  // Single meme, so a plain getUserById is enough here (no batching needed).
  const creator = await getUserById(meme.creatorId);
  return withVerifiedTipDestination(meme, creator ? new Map([[creator.userId, creator]]) : new Map());
}

// Query GSI1 to get memes created by a specific user (creatorId = Cognito sub).
// Excludes pending_review: flagged uploads never appear on a creator profile (KAN-44).
export async function getMemesByCreator(userId: string): Promise<DbMeme[]> {
  noStore();
  const result = await dynamo.send(
    new QueryCommand({
      TableName: TABLE,
      IndexName: "GSI1",
      KeyConditionExpression: "GSI1PK = :creator AND begins_with(GSI1SK, :mp)",
      ExpressionAttributeValues: {
        ":creator": `USER#${userId}`,
        ":mp": "MEME#",
      },
    })
  );
  const memes = (result.Items ?? [])
    .map((item) => parseMeme(item as Record<string, unknown>))
    .filter((meme) => meme.status !== "pending_review");

  // Every meme here shares the same creator (the profile owner), so this is
  // one extra read regardless of how many memes are shown, not one per card.
  if (!memes.some((m) => m.creatorWalletAddr)) return memes;
  const creator = await getUserById(userId);
  const creators = creator ? new Map([[creator.userId, creator]]) : new Map();
  return memes.map((m) => withVerifiedTipDestination(m, creators));
}

// Created before the S3 presigned URL is issued so the S3-triggered validation
// Lambda has a record to update (see lambdas/s3-handler). expiresAt is a
// DynamoDB TTL attribute (dev-stack only) that sweeps stale/rejected entries.
export async function createPendingUpload(pending: {
  id: string;
  creatorId: string;
  s3Key: string;
  caption: string;
}): Promise<DbPendingUpload> {
  const now = new Date().toISOString();
  const item: Record<string, unknown> = {
    PK: `PENDING#${pending.id}`,
    SK: `PENDING#${pending.id}`,
    pendingId: pending.id,
    creatorId: pending.creatorId,
    s3Key: pending.s3Key,
    caption: pending.caption,
    status: "pending_upload",
    createdAt: now,
    expiresAt: Math.floor(Date.now() / 1000) + PENDING_UPLOAD_TTL_SECONDS,
  };
  await dynamo.send(new PutCommand({ TableName: TABLE, Item: item }));
  return parsePendingUpload(item);
}

export async function getPendingUpload(id: string): Promise<DbPendingUpload | null> {
  noStore();
  const result = await dynamo.send(
    new GetCommand({
      TableName: TABLE,
      Key: { PK: `PENDING#${id}`, SK: `PENDING#${id}` },
    })
  );
  if (!result.Item) return null;
  return parsePendingUpload(result.Item as Record<string, unknown>);
}

async function deletePendingUpload(id: string): Promise<void> {
  await dynamo.send(
    new DeleteCommand({
      TableName: TABLE,
      Key: { PK: `PENDING#${id}`, SK: `PENDING#${id}` },
    })
  );
}

// Turns a validated (status: "active") pending upload into a real, feed-visible
// Meme item, then removes the pending record. Callers must check
// pending.status === "active" first (see app/api/memes POST).
export async function finalizeMeme(
  pending: DbPendingUpload,
  extra: { nftMint?: string; listingPrice?: number; isNFT: boolean }
): Promise<DbMeme> {
  // Read the creator here, not at presign time. The client upserts its user
  // profile between requesting the upload URL and posting the meme, so an
  // earlier read misses first-time creators and leaves the meme with no
  // creator wallet, which makes it permanently untippable.
  const creator = await getUserById(pending.creatorId);
  // Only snapshot the wallet when it is proven (KAN-75). An unverified
  // walletAddr must never become a tip destination, and creatorWalletAddr is
  // the only field MemeActionBar/MemeCard read for that — leaving it unset
  // reuses the existing "no wallet" UI path instead of adding a new check
  // there.
  const meme = await createMeme({
    creatorId: pending.creatorId,
    creatorWalletAddr: creator?.walletVerifiedAt ? creator.walletAddr : undefined,
    s3Key: pending.s3Key,
    caption: pending.caption,
    nftMint: extra.nftMint,
    listingPrice: extra.listingPrice,
    isNFT: extra.isNFT,
    id: pending.id,
  });
  await deletePendingUpload(pending.id);
  return meme;
}

export async function createMeme(meme: {
  creatorId: string;
  creatorWalletAddr?: string;
  s3Key: string;
  caption: string;
  nftMint?: string;
  listingPrice?: number;
  isNFT: boolean;
  id?: string;
}): Promise<DbMeme> {
  const id = meme.id ?? randomUUID();
  const now = new Date().toISOString();
  const status: DbMeme["status"] = meme.listingPrice ? "listed" : "active";

  const item: Record<string, unknown> = {
    PK: `MEME#${id}`,
    SK: `MEME#${id}`,
    GSI1PK: `USER#${meme.creatorId}`,
    GSI1SK: `MEME#${now}`,
    GSI2PK: `OWNER#${meme.creatorId}`,
    GSI2SK: `MEME#${now}`,
    memeId: id,
    creatorId: meme.creatorId,
    ownerId: meme.creatorId,
    s3Key: meme.s3Key,
    caption: meme.caption,
    status,
    likeCount: 0,
    commentCount: 0,
    score: 0,
    createdAt: now,
  };
  if (meme.creatorWalletAddr) item.creatorWalletAddr = meme.creatorWalletAddr;
  if (meme.nftMint) item.nftMint = meme.nftMint;
  if (meme.listingPrice !== undefined) item.listingPrice = meme.listingPrice;

  await dynamo.send(new PutCommand({ TableName: TABLE, Item: item }));
  return parseMeme(item);
}

export async function getComments(memeId: string): Promise<DbComment[]> {
  noStore();
  const result = await dynamo.send(
    new QueryCommand({
      TableName: TABLE,
      KeyConditionExpression: "PK = :pk AND begins_with(SK, :prefix)",
      ExpressionAttributeValues: {
        ":pk": `MEME#${memeId}`,
        ":prefix": "COMMENT#",
      },
    })
  );
  return (result.Items ?? []).map((item) =>
    parseComment(item as Record<string, unknown>)
  );
}

export async function addComment(comment: {
  memeId: string;
  userId: string;
  walletAddr?: string;
  body: string;
}): Promise<DbComment> {
  const id = randomUUID();
  const now = new Date().toISOString();

  const item: Record<string, unknown> = {
    PK: `MEME#${comment.memeId}`,
    SK: `COMMENT#${now}#${id}`,
    commentId: id,
    memeId: comment.memeId,
    userId: comment.userId,
    body: comment.body,
    createdAt: now,
  };
  if (comment.walletAddr) item.walletAddr = comment.walletAddr;

  await dynamo.send(new PutCommand({ TableName: TABLE, Item: item }));
  await dynamo.send(
    new UpdateCommand({
      TableName: TABLE,
      Key: { PK: `MEME#${comment.memeId}`, SK: `MEME#${comment.memeId}` },
      UpdateExpression: "ADD commentCount :one",
      ExpressionAttributeValues: { ":one": 1 },
    })
  );

  return parseComment(item);
}

// Returns true if vote was recorded, false if the user already voted.
// Uses a conditional PutItem on LIKE#<userId> for server-side dedup.
export async function voteMeme(memeId: string, userId: string): Promise<boolean> {
  try {
    await dynamo.send(
      new PutCommand({
        TableName: TABLE,
        Item: {
          PK: `MEME#${memeId}`,
          SK: `LIKE#${userId}`,
          createdAt: new Date().toISOString(),
        },
        ConditionExpression: "attribute_not_exists(PK)",
      })
    );
  } catch (err) {
    if ((err as { name?: string })?.name === "ConditionalCheckFailedException") {
      return false;
    }
    throw err;
  }

  await dynamo.send(
    new UpdateCommand({
      TableName: TABLE,
      Key: { PK: `MEME#${memeId}`, SK: `MEME#${memeId}` },
      UpdateExpression: "ADD likeCount :one, score :one",
      ExpressionAttributeValues: { ":one": 1 },
    })
  );
  return true;
}

// KAN-111: one marker per channel and meme, written before queueing to Buffer.
// The condition makes the claim atomic, so overlapping cron runs cannot both
// queue. No expiresAt: a meme is posted at most once per channel, ever.
export async function claimBufferPost(channelId: string, memeId: string): Promise<boolean> {
  try {
    await dynamo.send(
      new PutCommand({
        TableName: TABLE,
        Item: {
          PK: `BUFFERPOST#${channelId}`,
          SK: `MEME#${memeId}`,
          createdAt: new Date().toISOString(),
        },
        ConditionExpression: "attribute_not_exists(PK)",
      })
    );
  } catch (err) {
    if ((err as { name?: string })?.name === "ConditionalCheckFailedException") {
      return false;
    }
    throw err;
  }
  return true;
}

// Lets the next run retry a meme whose queueing failed.
export async function releaseBufferPost(channelId: string, memeId: string): Promise<void> {
  await dynamo.send(
    new DeleteCommand({
      TableName: TABLE,
      Key: { PK: `BUFFERPOST#${channelId}`, SK: `MEME#${memeId}` },
    })
  );
}

export async function upsertUser(user: {
  userId: string;
  email?: string;
  walletAddr?: string;
  // True only when the caller already proved ownership of walletAddr, via a
  // real signature check or a Cognito wallet_<addr> token (KAN-75). Callers
  // must never derive this from a client-supplied flag.
  walletVerified?: boolean;
  displayName?: string;
  authMethods?: string[];
  bagsProjectId?: string;
  creatorTokenAddr?: string;
  creatorTokenSymbol?: string;
}): Promise<DbUser> {
  const now = new Date().toISOString();

  let updateExpr =
    "SET #uid = :uid, createdAt = if_not_exists(createdAt, :now), credScore = if_not_exists(credScore, :zero), authMethods = :am";
  const exprNames: Record<string, string> = { "#uid": "userId" };
  const exprVals: Record<string, unknown> = {
    ":uid": user.userId,
    ":now": now,
    ":zero": 0,
    ":am": user.authMethods ?? [],
  };

  if (user.email !== undefined) {
    updateExpr += ", email = :email, GSI1PK = :emailKey, GSI1SK = :userKey";
    exprVals[":email"] = user.email;
    exprVals[":emailKey"] = `EMAIL#${user.email}`;
    exprVals[":userKey"] = `USER#${user.userId}`;
  }
  if (user.walletAddr !== undefined) {
    updateExpr += ", walletAddr = :walletAddr, GSI2PK = :walletKey, GSI2SK = :userKey2";
    exprVals[":walletAddr"] = user.walletAddr;
    exprVals[":walletKey"] = `WALLET#${user.walletAddr}`;
    exprVals[":userKey2"] = `USER#${user.userId}`;
    // Only ever stamped, never cleared here: a caller that omits walletAddr
    // entirely takes the branch above this one and never reaches this block,
    // so an existing verified stamp is untouched by unrelated profile writes.
    if (user.walletVerified) {
      updateExpr += ", walletVerifiedAt = :walletVerifiedAt";
      exprVals[":walletVerifiedAt"] = now;
    }
  }
  if (user.displayName !== undefined) {
    updateExpr += ", displayName = :displayName";
    exprVals[":displayName"] = user.displayName;
  }
  if (user.bagsProjectId !== undefined) {
    updateExpr += ", bagsProjectId = :bagsProjectId";
    exprVals[":bagsProjectId"] = user.bagsProjectId;
  }
  if (user.creatorTokenAddr !== undefined) {
    updateExpr += ", creatorTokenAddr = :creatorTokenAddr";
    exprVals[":creatorTokenAddr"] = user.creatorTokenAddr;
  }
  if (user.creatorTokenSymbol !== undefined) {
    updateExpr += ", creatorTokenSymbol = :creatorTokenSymbol";
    exprVals[":creatorTokenSymbol"] = user.creatorTokenSymbol;
  }

  const result = await dynamo.send(
    new UpdateCommand({
      TableName: TABLE,
      Key: { PK: `USER#${user.userId}`, SK: `USER#${user.userId}` },
      UpdateExpression: updateExpr,
      ExpressionAttributeNames: exprNames,
      ExpressionAttributeValues: exprVals,
      ReturnValues: "ALL_NEW",
    })
  );

  return parseUser(result.Attributes as Record<string, unknown>);
}

export async function getUserById(userId: string): Promise<DbUser | null> {
  noStore();
  const result = await dynamo.send(
    new GetCommand({
      TableName: TABLE,
      Key: { PK: `USER#${userId}`, SK: `USER#${userId}` },
    })
  );
  if (!result.Item) return null;
  return parseUser(result.Item as Record<string, unknown>);
}

export async function getAllUsers(): Promise<DbUser[]> {
  noStore();
  const result = await dynamo.send(
    new ScanCommand({
      TableName: TABLE,
      FilterExpression: "begins_with(PK, :up) AND begins_with(SK, :up)",
      ExpressionAttributeValues: { ":up": "USER#" },
    })
  );
  return (result.Items ?? []).map((item) =>
    parseUser(item as Record<string, unknown>)
  );
}

// Query GSI2 to look up a user by linked wallet address.
export async function getUserByWallet(wallet: string): Promise<DbUser | null> {
  noStore();
  const result = await dynamo.send(
    new QueryCommand({
      TableName: TABLE,
      IndexName: "GSI2",
      KeyConditionExpression: "GSI2PK = :walletKey",
      ExpressionAttributeValues: { ":walletKey": `WALLET#${wallet}` },
      Limit: 1,
    })
  );
  const item = result.Items?.[0];
  if (!item) return null;
  return parseUser(item as Record<string, unknown>);
}

export interface NftMetadataRow {
  id: string;
  name: string;
  image_url: string;
  description: string;
}

export async function createNftMetadata(row: {
  name: string;
  image_url: string;
  description: string;
}): Promise<{ id: string }> {
  const id = randomUUID();
  await dynamo.send(
    new PutCommand({
      TableName: TABLE,
      Item: {
        PK: `NFTMETA#${id}`,
        SK: `NFTMETA#${id}`,
        nftMetaId: id,
        name: row.name,
        image_url: row.image_url,
        description: row.description,
        createdAt: new Date().toISOString(),
      },
    })
  );
  return { id };
}

export async function getNftMetadata(id: string): Promise<NftMetadataRow | null> {
  noStore();
  const result = await dynamo.send(
    new GetCommand({
      TableName: TABLE,
      Key: { PK: `NFTMETA#${id}`, SK: `NFTMETA#${id}` },
      // Strongly consistent because this document is read back within a second
      // of being written — the mint flow registers it and then immediately
      // checks it is readable before asking for a signature. A default read
      // missed a row written 300ms earlier and reported the metadata as
      // unreachable on a mint that was otherwise fine.
      ConsistentRead: true,
    })
  );
  if (!result.Item) return null;
  const item = result.Item as Record<string, unknown>;
  return {
    id: item.nftMetaId as string,
    name: item.name as string,
    image_url: item.image_url as string,
    description: item.description as string,
  };
}

// Dedupe on (identity, meme) via a conditional PutItem on REPORT#<identityHash>,
// same pattern as voteMeme's LIKE#<userId> dedupe. First write wins: a repeat
// report from the same identity is rejected at the condition check and the
// original reason is never touched.
export async function createReport(report: {
  memeId: string;
  identityHash: string;
  reporterId?: string;
  reason: string;
}): Promise<{ isFirstReport: boolean }> {
  const item: Record<string, unknown> = {
    PK: `MEME#${report.memeId}`,
    SK: `REPORT#${report.identityHash}`,
    reason: report.reason,
    createdAt: new Date().toISOString(),
  };
  if (report.reporterId) item.reporterId = report.reporterId;

  try {
    await dynamo.send(
      new PutCommand({
        TableName: TABLE,
        Item: item,
        ConditionExpression: "attribute_not_exists(PK)",
      })
    );
  } catch (err) {
    if ((err as { name?: string })?.name === "ConditionalCheckFailedException") {
      return { isFirstReport: false };
    }
    throw err;
  }

  // Consistent read: the SNS notify-on-first-report decision below depends on
  // this count being accurate immediately after the write above.
  const { Count } = await dynamo.send(
    new QueryCommand({
      TableName: TABLE,
      KeyConditionExpression: "PK = :pk AND begins_with(SK, :prefix)",
      ExpressionAttributeValues: { ":pk": `MEME#${report.memeId}`, ":prefix": "REPORT#" },
      Select: "COUNT",
      ConsistentRead: true,
    })
  );
  return { isFirstReport: (Count ?? 0) === 1 };
}

// Which of the given memeIds does this identity already have a REPORT# item
// for — same existing per-meme access pattern as "did user like?" (see
// ARCHITECTURE.md), just checked across the currently-visible feed instead of
// one meme. Used to hide previously-reported memes from an authenticated
// reporter's own feed across sessions, without a new index.
export async function getReportedMemeIds(
  identityHash: string,
  memeIds: string[]
): Promise<string[]> {
  if (memeIds.length === 0) return [];
  const responses = await batchGetAll(
    memeIds.map((id) => ({ PK: `MEME#${id}`, SK: `REPORT#${identityHash}` }))
  );
  return responses.map((item) => (item.PK as string).slice("MEME#".length));
}

// Distinct reporters + reason/timestamps for a meme's REPORT# items, used by
// both the admin listing (getOpenReports) and the takedown Lambda's SNS body.
export async function getReportSummary(
  memeId: string
): Promise<{ reason: string; reporterCount: number; firstReportedAt: string; lastReportedAt: string } | null> {
  noStore();
  const result = await dynamo.send(
    new QueryCommand({
      TableName: TABLE,
      KeyConditionExpression: "PK = :pk AND begins_with(SK, :prefix)",
      ExpressionAttributeValues: { ":pk": `MEME#${memeId}`, ":prefix": "REPORT#" },
    })
  );
  const items = result.Items ?? [];
  if (items.length === 0) return null;
  const sorted = [...items].sort((a, b) =>
    (a.createdAt as string).localeCompare(b.createdAt as string)
  );
  return {
    reason: sorted[0].reason as string,
    reporterCount: items.length,
    firstReportedAt: sorted[0].createdAt as string,
    lastReportedAt: sorted[sorted.length - 1].createdAt as string,
  };
}

// REPORTQUEUE#GLOBAL is a Streams-maintained materialized view (KAN-43
// follow-up), same pattern as FEED#GLOBAL/LEADERBOARD#GLOBAL: the Streams
// handler upserts one queue item per meme on a REPORT# insert and deletes it
// on takedown, so this is a single Query, no Scan and no new GSI. The SK
// (memeId) isn't time-ordered, so ordering happens here instead.
export async function getOpenReports(): Promise<OpenReport[]> {
  noStore();
  const result = await dynamo.send(
    new QueryCommand({
      TableName: TABLE,
      KeyConditionExpression: "PK = :pk",
      ExpressionAttributeValues: { ":pk": "REPORTQUEUE#GLOBAL" },
    })
  );
  const items = result.Items ?? [];
  return items
    .map((item) => ({
      memeId: item.memeId as string,
      s3Key: item.s3Key as string,
      imageUrl: cfUrl(item.s3Key as string),
      reason: item.reason as string,
      reporterCount: (item.reporterHashes as Set<string> | undefined)?.size ?? 0,
      firstReportedAt: item.firstReportedAt as string,
      lastReportedAt: item.lastReportedAt as string,
    }))
    .sort((a, b) => b.lastReportedAt.localeCompare(a.lastReportedAt));
}

// Vercel side of takedown (KAN-43): flips status only. S3 delete, CloudFront
// invalidation, and the takedown SNS notification are the Streams handler's
// job, triggered by this write. ConditionExpression guards against taking
// down a memeId that doesn't exist.
export async function takedownMeme(memeId: string, operatorId: string): Promise<boolean> {
  try {
    await dynamo.send(
      new UpdateCommand({
        TableName: TABLE,
        Key: { PK: `MEME#${memeId}`, SK: `MEME#${memeId}` },
        UpdateExpression: "SET #status = :removed, removedBy = :operatorId",
        ExpressionAttributeNames: { "#status": "status" },
        ExpressionAttributeValues: { ":removed": "removed", ":operatorId": operatorId },
        ConditionExpression: "attribute_exists(PK)",
      })
    );
    return true;
  } catch (err) {
    if ((err as { name?: string })?.name === "ConditionalCheckFailedException") {
      return false;
    }
    throw err;
  }
}

// Vercel side of dismiss (KAN-43 follow-up): deletes only the
// REPORTQUEUE#GLOBAL item (same key the Streams handler's
// deleteReportQueueItem targets on takedown, see lambdas/stream-handler).
// Touches nothing else — the meme item, its status, and the REPORT# audit
// trail under MEME#<memeId> are untouched, and this never publishes to SNS.
// No ConditionExpression: deleting an already-gone or never-existed queue
// item is a harmless no-op, there's no phantom item to guard against.
export async function dismissReport(memeId: string): Promise<void> {
  await dynamo.send(
    new DeleteCommand({
      TableName: TABLE,
      Key: { PK: "REPORTQUEUE#GLOBAL", SK: `MEME#${memeId}` },
    })
  );
}

// SK is TOKEN#<memeId> rather than TOKEN#<tokenMint>: tokenMint lives only in
// the tokenMint attribute, never in the key, so one meme has at most one item
// this function can ever write and the ConditionExpression below makes the
// first write of it a one-time binding — no TransactWriteItems, no second
// source of truth on the USER# item. It was the constant TOKEN#PRIMARY until
// KAN-11: a token bound to the creator followed them onto every later meme's
// success screen, so a second meme could never launch one of its own.
export class BagsTokenAlreadyBoundError extends Error {}

export async function createVerifiedBagsToken(token: {
  creatorId: string;
  memeId: string;
  tokenMint: string;
  symbol: string;
  name: string;
  partnerAttribution: PartnerAttribution;
}): Promise<DbBagsToken> {
  const item: Record<string, unknown> = {
    PK: `USER#${token.creatorId}`,
    SK: `TOKEN#${token.memeId}`,
    creatorId: token.creatorId,
    memeId: token.memeId,
    tokenMint: token.tokenMint,
    symbol: token.symbol,
    name: token.name,
    partnerAttribution: token.partnerAttribution,
    verifiedAt: new Date().toISOString(),
  };
  try {
    await dynamo.send(
      new PutCommand({
        TableName: TABLE,
        Item: item,
        ConditionExpression: "attribute_not_exists(PK)",
      })
    );
  } catch (err) {
    if ((err as { name?: string })?.name === "ConditionalCheckFailedException") {
      throw new BagsTokenAlreadyBoundError("This meme is already bound to a Bags token");
    }
    throw err;
  }
  return parseBagsToken(item);
}

// The binding for one meme. A direct key read: the profile's "which token is
// this creator's" question is a different one, answered by
// getVerifiedBagsToken below.
export async function getVerifiedBagsTokenForMeme(
  creatorId: string,
  memeId: string
): Promise<DbBagsToken | null> {
  noStore();
  const result = await dynamo.send(
    new GetCommand({
      TableName: TABLE,
      Key: { PK: `USER#${creatorId}`, SK: `TOKEN#${memeId}` },
    })
  );
  if (!result.Item) return null;
  return parseBagsToken(result.Item as Record<string, unknown>);
}

// Shares the User row's PK by design (see DbBagsToken) — this Query only ever
// sees the TOKEN# items in that collection, never the USER# item itself.
export async function getVerifiedBagsTokensByCreator(creatorId: string): Promise<DbBagsToken[]> {
  noStore();
  const result = await dynamo.send(
    new QueryCommand({
      TableName: TABLE,
      KeyConditionExpression: "PK = :pk AND begins_with(SK, :prefix)",
      ExpressionAttributeValues: { ":pk": `USER#${creatorId}`, ":prefix": "TOKEN#" },
    })
  );
  return (result.Items ?? []).map((item) => parseBagsToken(item as Record<string, unknown>));
}

// Which token represents the creator. Tokens are bound per meme (KAN-11), so a
// creator can hold several; the profile shows the most recently verified.
export async function getVerifiedBagsToken(creatorId: string): Promise<DbBagsToken | null> {
  const tokens = await getVerifiedBagsTokensByCreator(creatorId);
  if (tokens.length === 0) return null;
  return tokens.reduce((latest, t) => (t.verifiedAt > latest.verifiedAt ? t : latest));
}


// ---------------------------------------------------------------------------
// Mint requests
// ---------------------------------------------------------------------------

// Which statuses may legally precede which. Enforced twice on purpose: in
// code, so a wrong call fails with a readable message, and in the DynamoDB
// ConditionExpression, so two concurrent requests cannot both win. The
// condition is the one that actually guarantees correctness — the code check
// only makes the failure legible.
const MINT_TRANSITIONS: Record<MintStatus, MintStatus[]> = {
  PENDING: ["UPLOADING_PICTURE", "FAILED"],
  UPLOADING_PICTURE: ["UPLOADING_METADATA", "FAILED"],
  UPLOADING_METADATA: ["AWAITING_SIGNATURE", "FAILED"],
  // CONFIRMED is reachable directly from AWAITING_SIGNATURE because
  // reconciliation may find the asset on-chain without us ever having recorded
  // MINTING — the client can die between the wallet approving and us hearing
  // about it.
  AWAITING_SIGNATURE: ["MINTING", "SIGNATURE_REJECTED", "CONFIRMED", "FAILED"],
  MINTING: ["CONFIRMED", "FAILED"],
  // Retry goes straight back to AWAITING_SIGNATURE, reusing the stored URIs.
  // CONFIRMED is allowed for the same reason as above and is deliberately not
  // treated as a contradiction: a rejection is the client's claim, but the
  // chain is the authority. An NFT that exists and is not recorded is the
  // exact failure this whole state machine exists to prevent.
  SIGNATURE_REJECTED: ["AWAITING_SIGNATURE", "CONFIRMED", "FAILED"],
  CONFIRMED: [],
  FAILED: [],
};

export class MintRequestExistsError extends Error {
  constructor(assetId: string) {
    super(`Mint request already exists for asset ${assetId}`);
    this.name = "MintRequestExistsError";
  }
}

export class MintTransitionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MintTransitionError";
  }
}

function parseMintRequest(item: Record<string, unknown>): DbMintRequest {
  return {
    mintRequestId: item.mintRequestId as string,
    assetId: item.assetId as string,
    userId: item.userId as string,
    ownerWallet: item.ownerWallet as string,
    network: item.network as string,
    status: item.status as MintStatus,
    pictureUri: item.pictureUri as string | undefined,
    metadataUri: item.metadataUri as string | undefined,
    assetAddress: item.assetAddress as string | undefined,
    mintAddress: item.mintAddress as string | undefined,
    txSignature: item.txSignature as string | undefined,
    confirmedAt: item.confirmedAt as string | undefined,
    nonce: item.nonce as string | undefined,
    nonceExpiresAt: item.nonceExpiresAt as number | undefined,
    attempts: (item.attempts as number) ?? 0,
    lastError: item.lastError as string | undefined,
    createdAt: item.createdAt as string,
    updatedAt: item.updatedAt as string,
  };
}

// The duplicate-mint guard. attribute_not_exists(PK) means the first caller to
// reach this for a given assetId wins and every later one is rejected at the
// condition check, so two tabs (or a double-click, or a retried fetch) cannot
// produce two NFTs for one meme. Callers that want to resume an existing
// request should catch MintRequestExistsError and re-read.
export async function createMintRequest(req: {
  assetId: string;
  userId: string;
  ownerWallet: string;
  network: string;
}): Promise<DbMintRequest> {
  const now = new Date().toISOString();
  const item: Record<string, unknown> = {
    PK: `MINTREQ#${req.assetId}`,
    SK: `MINTREQ#${req.assetId}`,
    mintRequestId: randomUUID(),
    assetId: req.assetId,
    userId: req.userId,
    ownerWallet: req.ownerWallet,
    network: req.network,
    status: "PENDING" satisfies MintStatus,
    attempts: 0,
    createdAt: now,
    updatedAt: now,
    // TTL. Removed on CONFIRMED (see confirmMintRequest) so a live NFT's
    // record is never swept, while an abandoned one expires on its own.
    expiresAt:
      Math.floor(Date.now() / 1000) + NFT_ORPHANED_UPLOAD_RETENTION_SECONDS,
  };
  try {
    await dynamo.send(
      new PutCommand({
        TableName: TABLE,
        Item: item,
        ConditionExpression: "attribute_not_exists(PK)",
      })
    );
  } catch (err) {
    if ((err as { name?: string })?.name === "ConditionalCheckFailedException") {
      throw new MintRequestExistsError(req.assetId);
    }
    throw err;
  }
  return parseMintRequest(item);
}

export async function getMintRequest(assetId: string): Promise<DbMintRequest | null> {
  noStore();
  const result = await dynamo.send(
    new GetCommand({
      TableName: TABLE,
      Key: { PK: `MINTREQ#${assetId}`, SK: `MINTREQ#${assetId}` },
    })
  );
  if (!result.Item) return null;
  return parseMintRequest(result.Item as Record<string, unknown>);
}

type MintPatch = Partial<
  Pick<
    DbMintRequest,
    | "pictureUri"
    | "metadataUri"
    | "assetAddress"
    | "mintAddress"
    | "txSignature"
    | "nonce"
    | "nonceExpiresAt"
    | "lastError"
  >
>;

// Advances a request to `to`, but only from a status that legally precedes it.
// `from` defaults to every such status, which is what makes the transition
// table the single source of truth rather than something each call site
// restates. Throws MintTransitionError when the row is gone or is not in an
// allowed state — including when a concurrent caller got there first.
export async function transitionMintRequest(
  assetId: string,
  to: MintStatus,
  patch: MintPatch = {},
  opts: { from?: MintStatus[]; incrementAttempts?: boolean } = {}
): Promise<DbMintRequest> {
  const allowedFrom =
    opts.from ??
    (Object.keys(MINT_TRANSITIONS) as MintStatus[]).filter((s) =>
      MINT_TRANSITIONS[s].includes(to)
    );
  if (allowedFrom.length === 0) {
    throw new MintTransitionError(`No status may transition to ${to}`);
  }

  const names: Record<string, string> = { "#status": "status" };
  const values: Record<string, unknown> = {
    ":to": to,
    ":now": new Date().toISOString(),
  };
  const sets = ["#status = :to", "updatedAt = :now"];

  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue;
    names[`#${key}`] = key;
    values[`:${key}`] = value;
    sets.push(`#${key} = :${key}`);
  }

  if (opts.incrementAttempts) {
    values[":one"] = 1;
    values[":zero"] = 0;
    sets.push("attempts = if_not_exists(attempts, :zero) + :one");
  }

  const removes: string[] = [];
  if (to === "CONFIRMED") {
    values[":confirmedAt"] = values[":now"];
    sets.push("confirmedAt = :confirmedAt");
    // Dropping the TTL attribute is what guarantees the cleanup sweep can
    // never delete the record of a real, on-chain NFT.
    removes.push("expiresAt");
  }

  const fromPlaceholders = allowedFrom.map((_, i) => `:from${i}`);
  allowedFrom.forEach((status, i) => {
    values[`:from${i}`] = status;
  });

  let expr = `SET ${sets.join(", ")}`;
  if (removes.length > 0) expr += ` REMOVE ${removes.join(", ")}`;

  try {
    const result = await dynamo.send(
      new UpdateCommand({
        TableName: TABLE,
        Key: { PK: `MINTREQ#${assetId}`, SK: `MINTREQ#${assetId}` },
        UpdateExpression: expr,
        ConditionExpression: `attribute_exists(PK) AND #status IN (${fromPlaceholders.join(", ")})`,
        ExpressionAttributeNames: names,
        ExpressionAttributeValues: values,
        ReturnValues: "ALL_NEW",
      })
    );
    return parseMintRequest(result.Attributes as Record<string, unknown>);
  } catch (err) {
    if ((err as { name?: string })?.name === "ConditionalCheckFailedException") {
      throw new MintTransitionError(
        `Cannot move mint request ${assetId} to ${to}: it is missing or not in ${allowedFrom.join("/")}`
      );
    }
    throw err;
  }
}

// Terminal success. Separate from transitionMintRequest only to make the
// mintAddress/txSignature pair required — a CONFIRMED row without them cannot
// be reconciled or displayed, and is the one state we must never write.
export async function confirmMintRequest(
  assetId: string,
  result: { mintAddress: string; txSignature: string }
): Promise<DbMintRequest> {
  return transitionMintRequest(assetId, "CONFIRMED", {
    mintAddress: result.mintAddress,
    txSignature: result.txSignature,
  });
}

export { MINT_TRANSITIONS };

// Records the verified mint address on an existing meme. Conditional on the
// attribute being absent so a second confirm — or a reconciliation running
// alongside one — can never overwrite a mint address that is already there.
// Returns false when the meme is missing or already carries one, which the
// caller treats as "nothing to do", not as an error.
export async function setMemeNftMint(memeId: string, nftMint: string): Promise<boolean> {
  try {
    await dynamo.send(
      new UpdateCommand({
        TableName: TABLE,
        Key: { PK: `MEME#${memeId}`, SK: `MEME#${memeId}` },
        UpdateExpression: "SET nftMint = :mint",
        ConditionExpression: "attribute_exists(PK) AND attribute_not_exists(nftMint)",
        ExpressionAttributeValues: { ":mint": nftMint },
      })
    );
    return true;
  } catch (err) {
    if ((err as { name?: string })?.name === "ConditionalCheckFailedException") {
      return false;
    }
    throw err;
  }
}

// A price is only meaningful once the NFT exists, so the condition requires
// the mint address rather than trusting the caller's ordering. status follows
// the price the same way createMeme derives it, which is what MemeCard's Buy
// button reads. Returns false rather than throwing when the meme is gone or
// unminted — that is a stale client, not a server fault.
export async function setMemeListingPrice(memeId: string, price: number): Promise<boolean> {
  try {
    await dynamo.send(
      new UpdateCommand({
        TableName: TABLE,
        Key: { PK: `MEME#${memeId}`, SK: `MEME#${memeId}` },
        UpdateExpression: "SET listingPrice = :price, #s = :listed",
        ConditionExpression: "attribute_exists(PK) AND attribute_exists(nftMint)",
        ExpressionAttributeNames: { "#s": "status" },
        ExpressionAttributeValues: { ":price": price, ":listed": "listed" },
      })
    );
    return true;
  } catch (err) {
    if ((err as { name?: string })?.name === "ConditionalCheckFailedException") {
      return false;
    }
    throw err;
  }
}

// Attaches a fresh nonce without moving the request. Separate from
// transitionMintRequest because a status-to-itself "transition" reads as a
// mistake and would bypass the transition table's guarantees. The status is
// still asserted in the condition, so this cannot re-arm a request that moved
// on (or was confirmed) since it was read.
export async function refreshMintNonce(
  assetId: string,
  expectedStatus: MintStatus,
  nonce: { nonce: string; nonceExpiresAt: number }
): Promise<DbMintRequest> {
  try {
    const result = await dynamo.send(
      new UpdateCommand({
        TableName: TABLE,
        Key: { PK: `MINTREQ#${assetId}`, SK: `MINTREQ#${assetId}` },
        UpdateExpression:
          "SET #nonce = :nonce, nonceExpiresAt = :exp, updatedAt = :now",
        ConditionExpression: "attribute_exists(PK) AND #status = :expected",
        ExpressionAttributeNames: { "#status": "status", "#nonce": "nonce" },
        ExpressionAttributeValues: {
          ":nonce": nonce.nonce,
          ":exp": nonce.nonceExpiresAt,
          ":now": new Date().toISOString(),
          ":expected": expectedStatus,
        },
        ReturnValues: "ALL_NEW",
      })
    );
    return parseMintRequest(result.Attributes as Record<string, unknown>);
  } catch (err) {
    if ((err as { name?: string })?.name === "ConditionalCheckFailedException") {
      throw new MintTransitionError(
        `Cannot refresh nonce for ${assetId}: it is missing or no longer ${expectedStatus}`
      );
    }
    throw err;
  }
}

// ---------------------------------------------------------------------------
// Points & leaderboard (KAN-101)
// ---------------------------------------------------------------------------

// Called from POST /api/users, after the profile upsert. A separate,
// best-effort write so a bad/expired/self ref never fails the profile write
// it rides along with — callers should catch and log, never surface this as
// a request failure. Conditioned on the referred user's own createdAt so a
// ?refBy sitting in localStorage past REFERRAL_ATTACH_WINDOW_HOURS can no
// longer attach, and on attribute_not_exists(referredBy) so only the first
// attempt ever wins. Returns false (not an error) for an unknown referrer, a
// closed window, or an already-attached user.
export async function attachReferrer(userId: string, referrerId: string): Promise<boolean> {
  const referrer = await getUserById(referrerId);
  if (!referrer) return false;

  const cutoff = new Date(
    Date.now() - REFERRAL_ATTACH_WINDOW_HOURS * 60 * 60 * 1000
  ).toISOString();

  try {
    await dynamo.send(
      new UpdateCommand({
        TableName: TABLE,
        Key: { PK: `USER#${userId}`, SK: `USER#${userId}` },
        UpdateExpression: "SET referredBy = :referrerId",
        ConditionExpression: "attribute_not_exists(referredBy) AND createdAt > :cutoff",
        ExpressionAttributeValues: { ":referrerId": referrerId, ":cutoff": cutoff },
      })
    );
    return true;
  } catch (err) {
    if ((err as { name?: string })?.name === "ConditionalCheckFailedException") {
      return false;
    }
    throw err;
  }
}

export type PointsPeriod = "day" | "week" | "all";

export interface PointsLeaderboardEntry {
  userId: string;
  points: number;
}

// GSI3 is already overloaded for FEED#GLOBAL (see ARCHITECTURE.md); LB#DAY#/
// LB#WEEK#/LB#ALLTIME are three more GSI3PK values on the same index, written
// by lambdas/stream-handler's awardPoints. "day" and "week" always mean the
// current UTC day/ISO week — there's no way to browse a past period from
// this reader today.
function pointsPeriodKey(period: PointsPeriod): string {
  const now = new Date();
  if (period === "all") return "LB#ALLTIME";
  if (period === "day") return `LB#DAY#${utcDateKey(now)}`;
  return `LB#WEEK#${isoWeekKey(now)}`;
}

// Top 50 earners for a period, highest points first (KAN-101). GSI3SK is the
// points value zero-padded to 15 digits, so a lexicographic ScanIndexForward:
// false read is also a numeric descending read.
export async function getPointsLeaderboard(period: PointsPeriod): Promise<PointsLeaderboardEntry[]> {
  noStore();
  const result = await dynamo.send(
    new QueryCommand({
      TableName: TABLE,
      IndexName: "GSI3",
      KeyConditionExpression: "GSI3PK = :pk",
      ExpressionAttributeValues: { ":pk": pointsPeriodKey(period) },
      ScanIndexForward: false,
      Limit: 50,
    })
  );
  return (result.Items ?? []).map((item) => ({
    userId: item.userId as string,
    points: (item.points as number) ?? 0,
  }));
}

export interface PointsLeaderboardRow {
  userId: string;
  displayName: string;
  points: number;
}

// Real users only (KAN-101 follow-up). A stray ledger row from a deleted
// account or a test run has no USER# record, and must not render with a
// truncated userId as a fake display name. Pulled out of
// app/leaderboard/page.tsx so it's unit-testable: that file also imports
// LeaderboardClient.tsx (a "use client" component), which node --test's
// native TS loader can't parse, so nothing in page.tsx can be imported
// directly by a test.
export function toPointsLeaderboardRows(
  entries: PointsLeaderboardEntry[],
  users: Map<string, DbUser>
): PointsLeaderboardRow[] {
  return entries
    .filter((e) => users.has(e.userId))
    .map((e) => ({
      userId: e.userId,
      displayName: users.get(e.userId)!.displayName ?? e.userId.slice(0, 8),
      points: e.points,
    }));
}

const POINTS_LEADERBOARD_PAGE_SIZE = 50;
const POINTS_LEADERBOARD_MAX_PAGES = 5;

// Pages through GSI3 for a period, looking up USER# records per page and
// keeping only real users, until it has 50 real rows, the index is
// exhausted, or it has read POINTS_LEADERBOARD_MAX_PAGES pages (KAN-101).
// getPointsLeaderboard's flat Limit: 50 read orphan test/deleted-account
// rows off the top of GSI3 and filtered them out afterward, so on
// MemeDayDev's 150+ orphan rows every real user was cut off before the
// filter ever ran. The page cap exists to bound latency if orphan rows ever
// pile up again; beyond 5 pages the orphan cleanup is the fix, not more
// reads.
export async function getPointsLeaderboardRows(
  period: PointsPeriod
): Promise<PointsLeaderboardRow[]> {
  noStore();
  const rows: PointsLeaderboardRow[] = [];
  let exclusiveStartKey: Record<string, unknown> | undefined;

  for (let page = 0; page < POINTS_LEADERBOARD_MAX_PAGES; page++) {
    const result = await dynamo.send(
      new QueryCommand({
        TableName: TABLE,
        IndexName: "GSI3",
        KeyConditionExpression: "GSI3PK = :pk",
        ExpressionAttributeValues: { ":pk": pointsPeriodKey(period) },
        ScanIndexForward: false,
        Limit: POINTS_LEADERBOARD_PAGE_SIZE,
        ExclusiveStartKey: exclusiveStartKey,
      })
    );

    const entries: PointsLeaderboardEntry[] = (result.Items ?? []).map((item) => ({
      userId: item.userId as string,
      points: (item.points as number) ?? 0,
    }));
    const users = await getUsersByIds(entries.map((e) => e.userId));
    rows.push(...toPointsLeaderboardRows(entries, users));

    exclusiveStartKey = result.LastEvaluatedKey as Record<string, unknown> | undefined;
    if (rows.length >= POINTS_LEADERBOARD_PAGE_SIZE || !exclusiveStartKey) break;
  }

  return rows.slice(0, POINTS_LEADERBOARD_PAGE_SIZE);
}

export interface UserPointsTotals {
  weekly: number;
  allTime: number;
}

// Backs GET /api/points/me. Two direct key reads, not a query — a caller
// always wants their own current totals, never someone else's or a past
// week's.
export async function getUserPointsTotals(userId: string): Promise<UserPointsTotals> {
  noStore();
  const weekPk = `LB#WEEK#${isoWeekKey(new Date())}`;
  const [weekResult, allTimeResult] = await Promise.all([
    dynamo.send(new GetCommand({ TableName: TABLE, Key: { PK: weekPk, SK: `USER#${userId}` } })),
    dynamo.send(new GetCommand({ TableName: TABLE, Key: { PK: "LB#ALLTIME", SK: `USER#${userId}` } })),
  ]);
  return {
    weekly: (weekResult.Item?.points as number) ?? 0,
    allTime: (allTimeResult.Item?.points as number) ?? 0,
  };
}
