/** The Upstash Redis client, for Pages Functions only: its token must never reach the browser. */

import { Redis } from "@upstash/redis/cloudflare";

export interface RedisEnv {
  UPSTASH_REDIS_REST_URL?: string;
  UPSTASH_REDIS_REST_TOKEN?: string;
}

/** Pages passes secrets per request, not through process.env, so the client is built from them. */
export function redisFrom(env: RedisEnv): Redis {
  const { UPSTASH_REDIS_REST_URL, UPSTASH_REDIS_REST_TOKEN } = env;
  if (!UPSTASH_REDIS_REST_URL || !UPSTASH_REDIS_REST_TOKEN) throw new Error("Redis is not configured");
  return Redis.fromEnv({ UPSTASH_REDIS_REST_URL, UPSTASH_REDIS_REST_TOKEN }, {
    // A visitor is waiting on a list the page can do without: give up early rather than retry.
    retry: false,
    signal: () => AbortSignal.timeout(3_000),
  });
}
