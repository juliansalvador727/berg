/**
 * Popular replays: the only server code berg has, and the map never depends on it.
 *
 *   GET  /api/popular   the ten most-followed trains of the last seven UTC days
 *   POST /api/popular   one visitor followed one train
 *
 * Counts live in Redis, one sorted set per UTC day; see lib/redis.ts. Without the two
 * UPSTASH_* secrets, or with Redis down, both answer 503 and the client shows only its
 * hand-picked trains.
 */

import { redisFrom, type RedisEnv } from "../../lib/redis.ts";
import { parsePopularTrain, type PopularEntry, type PopularTrain } from "../../src/replay.ts";

interface Context {
  request: Request;
  env: RedisEnv;
}

/**
 * A train as a sorted-set member. The client stores it as JSON, so the same train is always the
 * same string: an array, because an object's text would depend on the order of its keys.
 */
type Member = [dataset: string, trip: string, start: number, line: string, routeId: number];
const memberOf = ({ dataset, trip, start, line, routeId }: PopularTrain): Member => [dataset, trip, start, line, routeId];

const LIST_SIZE = 10;
const WINDOW_DAYS = 7;
const DAY_S = 86_400;
/** Trains kept per day. A bound on storage: real days stay far below it. */
const MAX_TRAINS_PER_DAY = 2_000;
const MAX_POSTS_PER_HOUR = 30;
const MAX_BODY_CHARS = 1_000;

const json = (body: unknown, status = 200, cacheControl = "no-store"): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "cache-control": cacheControl },
  });

const unavailable = (error: unknown): Response => {
  console.error("popular replays unavailable:", error instanceof Error ? error.message : error);
  return json({ error: "popular replays are unavailable" }, 503);
};

const utcDay = (epochMs: number): string => new Date(epochMs).toISOString().slice(0, 10);
const dayKey = (day: string): string => `popular:day:${day}`;

/** A keyed hash, so Redis never holds an address and nobody without the secret can recover one. */
async function fingerprint(secret: string, value: string): Promise<string> {
  const encoder = new TextEncoder();
  const algorithm = { name: "HMAC", hash: "SHA-256" };
  const key = await crypto.subtle.importKey("raw", encoder.encode(secret), algorithm, false, ["sign"]);
  const digest = new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(value)));
  return Array.from(digest.subarray(0, 16), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** One household usually holds a whole IPv6 /64, so its addresses count as one visitor. */
const visitorAddress = (request: Request): string => {
  const ip = request.headers.get("cf-connecting-ip") ?? "unknown";
  return ip.includes(":") ? ip.split(":").slice(0, 4).join(":") : ip;
};

export async function onRequestGet({ env }: Context): Promise<Response> {
  const now = Date.now();
  const keys = Array.from({ length: WINDOW_DAYS }, (_, age) => dayKey(utcDay(now - age * DAY_S * 1000)));
  try {
    const [, , flat] = await redisFrom(env)
      .pipeline()
      .zunionstore("popular:week", keys.length, keys)
      .expire("popular:week", 3_600)
      .zrange<Array<Member | number>>("popular:week", 0, LIST_SIZE - 1, { rev: true, withScores: true })
      .exec();
    const trains: PopularEntry[] = [];
    for (let i = 0; i + 1 < flat.length; i += 2) {
      const [dataset, trip, start, line, routeId] = flat[i] as Member;
      const train = parsePopularTrain({ dataset, trip, start, line, routeId });
      if (train) trains.push({ ...train, views: Number(flat[i + 1]) });
    }
    return json({ trains }, 200, "public, max-age=300");
  } catch (error) {
    return unavailable(error);
  }
}

export async function onRequestPost({ request, env }: Context): Promise<Response> {
  // Requiring JSON makes a cross-site post need a CORS preflight, which nothing here grants.
  if (!request.headers.get("content-type")?.startsWith("application/json")) {
    return json({ error: "expected application/json" }, 415);
  }
  const body = await request.text();
  let train = null;
  try {
    if (body.length <= MAX_BODY_CHARS) train = parsePopularTrain(JSON.parse(body));
  } catch {
    // Not JSON: rejected below.
  }
  if (!train) return json({ error: "not a train" }, 400);

  const member = memberOf(train);
  const now = Date.now();
  const today = utcDay(now);
  try {
    const redis = redisFrom(env);
    const secret = env.UPSTASH_REDIS_REST_TOKEN!; // redisFrom checked it
    const address = visitorAddress(request);
    const rateKey = `popular:rate:${Math.floor(now / 3_600_000)}:${await fingerprint(secret, address)}`;
    const seenKey = `popular:seen:${today}:${await fingerprint(secret, `${address}|${JSON.stringify(member)}`)}`;
    const [posts, , firstToday] = await redis
      .pipeline()
      .incr(rateKey)
      .expire(rateKey, 3_600)
      .set(seenKey, 1, { nx: true, ex: DAY_S })
      .exec();
    if (posts > MAX_POSTS_PER_HOUR) return json({ error: "too many requests" }, 429);
    // One visitor counts once per train per day, however often they replay it.
    if (firstToday === "OK") {
      await redis
        .pipeline()
        .zincrby(dayKey(today), 1, member)
        .expire(dayKey(today), (WINDOW_DAYS + 1) * DAY_S)
        .zremrangebyrank(dayKey(today), 0, -(MAX_TRAINS_PER_DAY + 1))
        .exec();
    }
    return new Response(null, { status: 204 });
  } catch (error) {
    return unavailable(error);
  }
}
