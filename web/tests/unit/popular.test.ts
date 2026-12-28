/**
 * The popular-replays endpoint against a stand-in for Upstash's REST pipeline. The stand-in knows
 * only the commands the endpoint sends. Set UPSTASH_REDIS_REST_URL and _TOKEN to run the same
 * tests on a real, EMPTY, disposable database: they flush it.
 */
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { after, before, beforeEach, test } from "node:test";

import { onRequestGet, onRequestPost } from "../../functions/api/popular.ts";

const TOKEN = process.env.UPSTASH_REDIS_REST_TOKEN ?? "test-token";
const train = { dataset: "it", trip: "FR 9584", start: 1781065260, line: "FR 9584", routeId: 6273 };

const strings = new Map<string, string>();
const sets = new Map<string, Map<string, number>>();
const ascending = (key: string) =>
  [...(sets.get(key) ?? [])].sort(([a, x], [b, y]) => x - y || (a < b ? -1 : 1));

function run([name, key, ...args]: string[]): unknown {
  switch (name!.toUpperCase()) {
    case "FLUSHDB":
      strings.clear();
      sets.clear();
      return "OK";
    case "INCR":
      strings.set(key!, String(Number(strings.get(key!) ?? 0) + 1));
      return Number(strings.get(key!));
    case "EXPIRE":
      return 1;
    case "SET":
      assert.deepEqual(args.slice(1).map((arg) => arg.toUpperCase()), ["NX", "EX", "86400"]);
      if (strings.has(key!)) return null;
      strings.set(key!, args[0]!);
      return "OK";
    case "ZINCRBY": {
      const set = sets.get(key!) ?? new Map<string, number>();
      sets.set(key!, set);
      set.set(args[1]!, (set.get(args[1]!) ?? 0) + Number(args[0]));
      return String(set.get(args[1]!));
    }
    case "ZREMRANGEBYRANK": {
      // Sent as (0, -(limit + 1)): drop the lowest until `limit` remain.
      const ranked = ascending(key!);
      const doomed = ranked.slice(0, Math.max(0, ranked.length + Number(args[1]) + 1));
      for (const [member] of doomed) sets.get(key!)!.delete(member);
      return doomed.length;
    }
    case "ZUNIONSTORE": {
      const union = new Map<string, number>();
      for (const source of args.slice(1, 1 + Number(args[0]))) {
        for (const [member, score] of sets.get(source) ?? []) union.set(member, (union.get(member) ?? 0) + score);
      }
      sets.set(key!, union);
      return union.size;
    }
    case "ZRANGE":
      assert.deepEqual(args.slice(2).map((arg) => arg.toUpperCase()), ["REV", "WITHSCORES"]);
      return ascending(key!).reverse().slice(Number(args[0]), Number(args[1]) + 1).flatMap(([m, s]) => [m, String(s)]);
    default:
      throw new Error(`unexpected command ${name}`);
  }
}

let server: Server | null = null;
let env = { UPSTASH_REDIS_REST_URL: process.env.UPSTASH_REDIS_REST_URL ?? "", UPSTASH_REDIS_REST_TOKEN: TOKEN };

const command = async (...parts: string[]): Promise<unknown> => {
  const response = await fetch(`${env.UPSTASH_REDIS_REST_URL}/pipeline`, {
    method: "POST",
    headers: { authorization: `Bearer ${TOKEN}` },
    body: JSON.stringify([parts]),
  });
  return ((await response.json()) as Array<{ result: unknown }>)[0]!.result;
};

before(async () => {
  if (env.UPSTASH_REDIS_REST_URL) return;
  server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => (body += chunk));
    request.on("end", () => {
      if (request.url !== "/pipeline" || request.headers.authorization !== `Bearer ${TOKEN}`) {
        response.writeHead(401).end("{}");
        return;
      }
      const commands = JSON.parse(body) as Array<Array<string | number>>;
      response.end(JSON.stringify(commands.map((parts) => ({ result: run(parts.map(String)) }))));
    });
  });
  await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert(address && typeof address === "object");
  env = { ...env, UPSTASH_REDIS_REST_URL: `http://127.0.0.1:${address.port}` };
});
after(() => server?.close());
beforeEach(() => command("FLUSHDB"));

const post = (body: unknown, ip = "203.0.113.1", contentType = "application/json") =>
  onRequestPost({
    env,
    request: new Request("https://berg.example/api/popular", {
      method: "POST",
      headers: { "content-type": contentType, "cf-connecting-ip": ip },
      body: typeof body === "string" ? body : JSON.stringify(body),
    }),
  });
const list = async () => {
  const response = await onRequestGet({ env, request: new Request("https://berg.example/api/popular") });
  assert.equal(response.status, 200);
  return ((await response.json()) as { trains: Array<typeof train & { views: number }> }).trains;
};

test("an empty database is an empty list", async () => {
  assert.deepEqual(await list(), []);
});

test("trains are ranked by visitors, and one visitor counts once a day", async () => {
  const other = { ...train, trip: "FR 9587", line: "FR 9587", routeId: 224 };
  assert.equal((await post(other)).status, 204);
  for (const ip of ["203.0.113.1", "203.0.113.2", "203.0.113.2", "203.0.113.2"]) {
    assert.equal((await post(train, ip)).status, 204);
  }
  assert.deepEqual(await list(), [{ ...train, views: 2 }, { ...other, views: 1 }]);
});

test("addresses in one IPv6 /64 are one visitor", async () => {
  await post(train, "2001:db8:1:2:aaaa::1");
  await post(train, "2001:db8:1:2:bbbb::2");
  await post(train, "2001:db8:1:3::1");
  assert.equal((await list())[0]!.views, 2);
});

test("the list adds up seven days and forgets the eighth", async () => {
  const member = JSON.stringify([train.dataset, train.trip, train.start, train.line, train.routeId]);
  const day = (age: number) => new Date(Date.now() - age * 86_400_000).toISOString().slice(0, 10);
  await command("ZINCRBY", `popular:day:${day(6)}`, "5", member);
  await command("ZINCRBY", `popular:day:${day(7)}`, "100", member);
  await post(train);
  assert.equal((await list())[0]!.views, 6);
});

test("only the top ten are listed", async () => {
  for (let i = 0; i < 12; i++) await post({ ...train, trip: `FR ${i}` });
  assert.equal((await list()).length, 10);
});

test("a visitor posting too often is refused, others are not", async () => {
  const statuses: number[] = [];
  for (let i = 0; i < 31; i++) statuses.push((await post({ ...train, trip: `FR ${i}` })).status);
  assert.deepEqual([statuses[29], statuses[30]], [204, 429]);
  assert.equal((await post(train, "203.0.113.9")).status, 204);
});

test("anything that is not a train is refused", async () => {
  assert.equal((await post("not json")).status, 400);
  assert.equal((await post({ ...train, line: "<script>" })).status, 400);
  assert.equal((await post(`${JSON.stringify(train)}${" ".repeat(1_000)}`)).status, 400);
  assert.equal((await post(train, "203.0.113.1", "text/plain")).status, 415);
  assert.deepEqual(await list(), []);
});

test("without Redis both answer 503", async () => {
  const request = new Request("https://berg.example/api/popular");
  const down = { UPSTASH_REDIS_REST_URL: "http://127.0.0.1:1", UPSTASH_REDIS_REST_TOKEN: "x" };
  for (const broken of [{}, down]) assert.equal((await onRequestGet({ env: broken, request })).status, 503);
  const body = { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(train) };
  assert.equal((await onRequestPost({ env: {}, request: new Request(request, body) })).status, 503);
});
