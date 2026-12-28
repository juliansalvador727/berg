import assert from "node:assert/strict";
import { test } from "node:test";

import { buildLink, parseLink, parsePopularTrain } from "../../src/replay.ts";

const BASE = "https://berg.example/";
const search = (url: string) => new URL(url).search;

test("a train link survives the round trip, whatever its country's trip ids look like", () => {
  for (const trip of ["ch:1:sjyid:100001:151-001", "87:87_LEX:9877:000", "FR 9584", "S 42183 #2", "A/B+C", "202606106701943"]) {
    const link = { train: { dataset: "ch", day: "2026-06-10", trip }, time: 1781081220 };
    assert.deepEqual(parseLink(search(buildLink(BASE, link))), link);
  }
});

test("links are readable", () => {
  assert.equal(
    buildLink(BASE, { train: { dataset: "it", day: "2026-06-10", trip: "FR 9584" }, time: 1781081220.7 }),
    "https://berg.example/?train=it/2026-06-10/FR+9584&t=2026-06-10T08:47:00Z",
  );
  assert.equal(
    buildLink(BASE, { time: 1781081220, view: { lat: 46.8, lon: -8.23, zoom: 7.24 } }),
    "https://berg.example/?t=2026-06-10T08:47:00Z&at=46.8000/-8.2300/7.2",
  );
});

test("replacing a link keeps unrelated parameters", () => {
  const url = buildLink(`${BASE}?e2e=1&train=ch/2026-06-10/x&t=2026-06-10T08:47:00Z`, null);
  assert.equal(url, `${BASE}?e2e=1`);
  assert.equal(buildLink(`${BASE}?at=1/2/3`, null), BASE);
});

test("malformed links are ignored part by part", () => {
  for (const bad of ["", "?train=ch", "?train=ch/2026-13-45/x", "?train=../2026-06-10/x", "?t=yesterday", "?at=91/0/5", "?train=ch/2026-06-10/<b>"]) {
    assert.equal(parseLink(bad), null, bad);
  }
  assert.deepEqual(parseLink("?train=nope&t=2026-06-10T08:47:00Z"), { time: 1781081220 });
});

test("a popular train is only what the list may show", () => {
  const good = { dataset: "it", trip: "FR 9584", start: 1781065260, line: "FR 9584", routeId: 6273 };
  assert.deepEqual(parsePopularTrain({ ...good, extra: "dropped" }), good);
  const bad: Array<Record<string, unknown>> = [
    { dataset: "IT!" }, { trip: "<img>" }, { trip: "" }, { trip: "x".repeat(81) },
    { line: "a line far too long" }, { start: -1 }, { start: "1" }, { routeId: 70_000 }, { routeId: 1.5 },
  ];
  for (const change of bad) assert.equal(parsePopularTrain({ ...good, ...change }), null, JSON.stringify(change));
  for (const value of [null, 1, "x", []]) assert.equal(parsePopularTrain(value), null);
});
