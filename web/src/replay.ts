/**
 * Names for a train or a moment that outlive the page: share links, and the entries of the
 * popular-replays list. Shared with functions/api/popular.ts, so nothing here may touch the DOM.
 *
 * A train is named by its trip id, never its journey_id: journey ids are dense ranks inside one
 * day file, and rebuilding that day can renumber them.
 */

export interface TrainRef {
  dataset: string;
  /** The UTC day file holding the train, YYYY-MM-DD. */
  day: string;
  trip: string;
}

export interface MapPoint {
  lat: number;
  lon: number;
  zoom: number;
}

/** A shared train, or a shared view of the map; either may carry the simulated instant. */
export interface ShareLink {
  train?: TrainRef;
  view?: MapPoint;
  /** Epoch seconds UTC. */
  time?: number;
}

const DATASET = /^[a-z]{2,8}$/;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
/** Every trip id published by every dataset fits this; the longest is 60 characters. */
const TRIP = /^[A-Za-z0-9 :#_./+-]{1,80}$/;
const LINE = /^[A-Za-z0-9 ./+-]{0,12}$/;

const LINK_PARAMS = ["train", "t", "at"];

const validDay = (day: string): boolean => DAY.test(day) && Number.isFinite(Date.parse(`${day}T00:00:00Z`));

/** Query-encode, keeping the characters a query allows so that links stay readable. */
const encode = (value: string): string =>
  encodeURIComponent(value).replaceAll("%20", "+").replaceAll("%3A", ":").replaceAll("%2F", "/");

/** `base` with its link parameters replaced by `link`'s, or removed for null. Others are kept. */
export function buildLink(base: string, link: ShareLink | null): string {
  const url = new URL(base);
  for (const name of LINK_PARAMS) url.searchParams.delete(name);
  const parts = url.search ? [url.search.slice(1)] : [];
  if (link?.train) parts.push(`train=${encode(`${link.train.dataset}/${link.train.day}/${link.train.trip}`)}`);
  if (link?.time !== undefined) {
    parts.push(`t=${encode(new Date(Math.floor(link.time) * 1000).toISOString().replace(".000Z", "Z"))}`);
  }
  if (link?.view) {
    const { lat, lon, zoom } = link.view;
    parts.push(`at=${lat.toFixed(4)}/${lon.toFixed(4)}/${zoom.toFixed(1)}`);
  }
  url.search = parts.join("&");
  return url.href;
}

/** The link in a query string, ignoring malformed parts; null when it names nothing. */
export function parseLink(search: string): ShareLink | null {
  const params = new URLSearchParams(search);
  const link: ShareLink = {};

  // A trip id may itself contain slashes, so only the first two separate.
  const [, dataset, day, trip] = /^([^/]+)\/([^/]+)\/(.+)$/.exec(params.get("train") ?? "") ?? [];
  if (dataset && day && trip && DATASET.test(dataset) && validDay(day) && TRIP.test(trip)) {
    link.train = { dataset, day, trip };
  }

  const time = params.get("t") ?? "";
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(time) && Number.isFinite(Date.parse(time))) {
    link.time = Date.parse(time) / 1000;
  }

  const at = /^(-?\d+(?:\.\d+)?)\/(-?\d+(?:\.\d+)?)\/(\d+(?:\.\d+)?)$/.exec(params.get("at") ?? "");
  if (at) {
    const [lat, lon, zoom] = [Number(at[1]), Number(at[2]), Number(at[3])];
    if (Math.abs(lat) <= 85 && Math.abs(lon) <= 180 && zoom <= 22) link.view = { lat, lon, zoom };
  }
  return link.train || link.view || link.time !== undefined ? link : null;
}

/** One train in the popular list, with what it takes to label it without opening its day file. */
export interface PopularTrain {
  dataset: string;
  trip: string;
  /** First departure in its day file, epoch seconds UTC. Its UTC day names the file. */
  start: number;
  line: string;
  /** Route of the first leg; the viewer turns it into station names. */
  routeId: number;
}

export interface PopularEntry extends PopularTrain {
  views: number;
}

const isInteger = (value: unknown, min: number, max: number): value is number =>
  Number.isInteger(value) && (value as number) >= min && (value as number) <= max;

/** Untrusted JSON as a PopularTrain. Its strings are shown to other visitors, hence the strictness. */
export function parsePopularTrain(value: unknown): PopularTrain | null {
  if (typeof value !== "object" || value === null) return null;
  const { dataset, trip, start, line, routeId } = value as Record<string, unknown>;
  if (typeof dataset !== "string" || !DATASET.test(dataset)) return null;
  if (typeof trip !== "string" || !TRIP.test(trip)) return null;
  if (typeof line !== "string" || !LINE.test(line)) return null;
  // The leg schema stores departures as uint32 and routes as uint16.
  if (!isInteger(start, 0, 0xffffffff) || !isInteger(routeId, 0, 0xffff)) return null;
  return { dataset, trip, start, line, routeId };
}
