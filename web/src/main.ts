/** Browser-only historical train observer. */

import { MapboxOverlay } from "@deck.gl/mapbox";
import { PathLayer } from "@deck.gl/layers";
import maplibregl from "maplibre-gl";
import "@fontsource-variable/noto-sans";
import "maplibre-gl/dist/maplibre-gl.css";
import "./style.css";

import { ActivityChart } from "./activity";
import { Clock, SPEEDS } from "./clock";
import { BUFFER_SECONDS, INITIAL_VIEW, MAP_STYLE_URL, TERRAIN_TILE_URL, datasetUrl } from "./config";
import { FEATURED, loadPopular, recordReplay } from "./popular";
import { buildLink, parseLink, type PopularTrain, type TrainRef } from "./replay";
import { fetchRoutes, type RoutePath, type Routes } from "./routes";
import {
  type ColorMode,
  delayColor,
  isJourney,
  type JourneyRef,
  type LinkedEnds,
  positioned,
  type RouteSampler,
  PUNCTUAL_S,
  trainsLayer,
  type PositionedLeg,
  typeColors,
} from "./render/trains";
import { legsFromColumns } from "./legColumns";
import { BRIDGE_ROUTE_BASE, CrossBorder, dedupe, FLAG_BRIDGE, type Link } from "./links";
import { type DatasetInfo, FLAG_SCHEDULED_FALLBACK, type Leg, type Manifest, type TimeSemantics } from "./types";
import type {
  JourneySearchResult,
  StationBoardDeparture,
  WorkerRequestPayload,
  WorkerResponse,
} from "./worker/legs.worker";

type RGB = [number, number, number];

interface Station {
  id: number;
  name: string;
  lon: number;
  lat: number;
  /** Station ids are dataset-local; a Finnish and a Swiss station may share a number. */
  dataset: number;
}

interface TrackPath extends RoutePath {
  dataset: number;
}

/** One country's static layer: geometry, stations, and dictionaries, all dataset-local. */
interface DatasetView {
  info: DatasetInfo;
  manifest: Manifest;
  routes: Routes;
  stations: Station[];
  stationById: Map<number, Station>;
  stationDepartureRouteIds: Map<number, number[]>;
  routePairs: Record<string, [number, number]>;
  types: string[];
  /** Service-group id per type id, resolved once against this dataset's own codes. */
  groupOfType: string[];
  colors: RGB[];
  /** The deduplicated network drawn as the track layer; see Routes.network(). */
  networkPaths: TrackPath[];
}

interface BergE2ETestHook {
  highlightedStationRouteIds: () => number[];
  openStation: (name: string) => boolean;
  stationPoints: () => Array<Station & { x: number; y: number }>;
  trainPoints: () => Array<{ dataset: string; journeyId: number; bridge: boolean; x: number; y: number }>;
  crossBorder: () => { loaded: boolean; hiddenLegs: number; bridgeLegs: number; links: number };
  watchJourney: (dataset: string, journeyId: number, day: string) => Promise<boolean>;
  selectedDataset: () => string | null;
  seek: (epoch: number) => void;
  dayLinks: (day: string) => Promise<Link[]>;
  loadedDatasets: () => string[];
  selectedJourneyId: () => number | null;
  selectedRouteIds: () => number[];
}

declare global {
  interface Window {
    __BERG_E2E__?: BergE2ETestHook;
  }
}

interface ServiceGroup {
  id: string;
  label: string;
  /** Train type codes per dataset. Codes are not comparable across countries: "S" is an
   * S-Bahn in Switzerland and a Pendolino in Finland. */
  codes: Record<string, ReadonlySet<string>>;
}

const SERVICE_GROUPS: ServiceGroup[] = [
  {
    id: "s",
    label: "S-Bahn",
    codes: {
      ch: new Set(["S", "SN"]),
      fi: new Set(["HL", "HLV"]),
      nl: new Set(["SPR"]),
      be: new Set(["S"]),
      de: new Set(["S"]),
      at: new Set(["S"]),
      // GB codes are operators (Darwin's train category is blank), so these are per operator.
      gb: new Set(["LO", "XR", "ME", "TL"]),
    },
  },
  {
    id: "regional",
    label: "Regional",
    codes: {
      ch: new Set(["R", "RB", "RE", "IRE", "TER", "PE"]),
      fi: new Set(["H", "HDM", "HSM"]),
      nl: new Set(["ST", "SNT"]),
      be: new Set(["L", "P"]),
      de: new Set(["RB", "RE", "IRE", "MEX", "RS", "FEX", "R", "OS"]),
      at: new Set(["R", "REX", "CJX", "CAT", "OS", "RB"]),
      it: new Set(["REG", "MET", "IR"]),
      gb: new Set(["NT", "SR", "AW", "LM", "SN", "SE", "SW", "LE", "GN", "CC", "CH", "IL"]),
    },
  },
  {
    id: "intercity",
    label: "IC / IR",
    codes: {
      ch: new Set(["IC", "IR"]),
      fi: new Set(["IC", "IC2", "P", "PVV", "PVS"]),
      nl: new Set(["IC", "ICD"]),
      be: new Set(["IC"]),
      de: new Set(["IC", "IR", "D", "FLX", "WB"]),
      at: new Set(["IC", "IR", "D"]),
      it: new Set(["IC"]),
      gb: new Set(["GW", "EM", "TP", "GX", "HX"]),
    },
  },
  {
    id: "fast",
    label: "ICE / fast",
    codes: {
      ch: new Set(["ICE", "TGV", "EC", "RJ", "RJX"]),
      fi: new Set(["S", "AE"]),
      nl: new Set(["ICE", "THA", "EST", "EC", "ECD", "INT"]),
      be: new Set(["ICE", "THA", "EST", "TGV", "EC", "INT"]),
      de: new Set(["ICE", "ECE", "EC", "RJ", "RJX", "TGV", "EST"]),
      at: new Set(["ICE", "EC", "RJ", "RJX"]),
      it: new Set(["FR", "FA", "FB", "EC"]),
      gb: new Set(["VT", "GR", "XC", "LD", "HT", "GC", "ES"]),
    },
  },
  {
    id: "night",
    label: "Night",
    codes: {
      ch: new Set(["NJ", "EN", "NZ"]),
      fi: new Set(["PYO"]),
      nl: new Set(["NJ", "ES", "NT"]),
      be: new Set(["NJ", "EN", "ES"]),
      de: new Set(["NJ", "EN", "ES"]),
      at: new Set(["NJ", "EN"]),
      it: new Set(["ICN", "EN", "EXP"]),
      gb: new Set(["CS"]),
    },
  },
];
const OTHER_GROUP = "other";

/** How a dataset's times may be described. Never render weaker evidence as "observed". */
const EVIDENCE_LABEL: Record<TimeSemantics, string> = {
  observed: "observed",
  final_prediction: "final-prediction",
  delay_only: "scheduled + reported delay",
  delay_interpolated: "scheduled + interpolated delay",
  scheduled: "scheduled",
};

const REFETCH_MARGIN_S = 60;
const DEFAULT_DAY = "2018-01-01";
/** Following a train this long, in real time, counts as having watched it. */
const REPLAY_COUNTS_AFTER_MS = 20_000;
/** Below this many popular trains, the hand-picked ones are listed too. */
const MIN_POPULAR = 5;
/** A shared moment opens slower than the default 600×, which would be past it in a blink. */
const SHARED_MOMENT_SPEED = 60;
let nextRequestId = 1;

/** Approximate ground resolution at the map center for zoom-adaptive arrow smoothing. */
const metersPerPixel = (latitude: number, zoom: number): number =>
  (156_543.03392 * Math.cos((latitude * Math.PI) / 180)) / 2 ** zoom;

/** route_id is uint16 within a dataset, so this packs (dataset, route) into one map key. */
const trackKey = (dataset: number, routeId: number): number => dataset * 65_536 + routeId;

const byId = <T extends HTMLElement>(id: string): T => {
  const element = document.getElementById(id);
  if (!element) throw new Error(`missing #${id}`);
  return element as T;
};

const escapeHtml = (value: string): string =>
  value.replace(/[&<>'"]/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "'": "&#39;", '"': "&quot;" })[char]!);

// Dates always read DD/MM/YYYY and times 24-hour, whatever the viewer's locale. en-GB gives
// exactly that; formatters are cached per zone because the clock formats every frame.
const formats = new Map<string, Intl.DateTimeFormat>();
const format = (epoch: number, timeZone: string, options: Intl.DateTimeFormatOptions): string => {
  const key = `${timeZone}|${JSON.stringify(options)}`;
  let formatter = formats.get(key);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat("en-GB", { timeZone, hourCycle: "h23", ...options });
    formats.set(key, formatter);
  }
  return formatter.format(new Date(epoch * 1000));
};
const DATE = { day: "2-digit", month: "2-digit", year: "numeric" } as const;

const fmtShortTime = (epoch: number, timeZone: string): string =>
  format(epoch, timeZone, { hour: "2-digit", minute: "2-digit" });

const fmtHudDate = (epoch: number, timeZone: string): string =>
  format(epoch, timeZone, { weekday: "short", ...DATE }).replace(",", "");

const fmtClock = (epoch: number, timeZone: string): string =>
  `${fmtHudDate(epoch, timeZone)} ${fmtShortTime(epoch, timeZone)}`;

const fmtHudTime = (epoch: number, timeZone: string): string =>
  format(epoch, timeZone, { hour: "2-digit", minute: "2-digit", second: "2-digit" });

/** An ISO day ("2025-12-15") as DD/MM/YYYY. */
const fmtDay = (day: string | null): string => {
  if (!day) return "—";
  const [y, m, d] = day.split("-");
  return `${d}/${m}/${y}`;
};

const utcDay = (epoch: number): string => new Date(Math.floor(epoch) * 1000).toISOString().slice(0, 10);

/** The public train number inside a dataset's journey identity. */
const trainNumber = (tripId: string, datasetId: string): string => {
  // "S 42183 #2" is the second ride labelled S 42183 that day; the number is still 42183.
  if (datasetId !== "ch") return tripId.replace(/ #\d+$/, "").split(" ").at(-1) ?? tripId;
  const parts = tripId.split(":");
  if (tripId.includes(":sjyid:")) return parts[parts.length - 1]?.split("-")[0] ?? tripId;
  return parts.length >= 3 ? parts[parts.length - 2]! : tripId;
};

/** Convert a wall-clock value in `timeZone` without depending on the viewer's own zone. */
function zonedEpoch(value: string, timeZone: string): number | null {
  // DD/MM/YYYY, the displayed format, or ISO YYYY-MM-DD; either with an optional HH:MM.
  const match =
    /^(?:(\d{4})-(\d{2})-(\d{2})|(\d{1,2})[/.](\d{1,2})[/.](\d{4}))(?:[ T](\d{1,2}):(\d{2}))?$/.exec(value.trim());
  if (!match) return null;
  const pad = (part: string) => part.padStart(2, "0");
  const day = match[1] ? `${match[1]}-${match[2]}-${match[3]}` : `${match[6]}-${pad(match[5]!)}-${pad(match[4]!)}`;
  const hour = Number(match[7] ?? 8);
  const minute = Number(match[8] ?? 0);
  if (hour > 23 || minute > 59) return null;
  const desiredAsUtc = Date.parse(`${day}T${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}:00Z`);
  if (!Number.isFinite(desiredAsUtc)) return null;
  const formatter = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });
  const parts = Object.fromEntries(
    formatter.formatToParts(new Date(desiredAsUtc)).map((part) => [part.type, part.value]),
  );
  const renderedAsUtc = Date.parse(
    `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}:00Z`,
  );
  return (desiredAsUtc - (renderedAsUtc - desiredAsUtc)) / 1000;
}

function ask(worker: Worker, payload: WorkerRequestPayload): Promise<WorkerResponse> {
  const requestId = nextRequestId++;
  return new Promise((resolve, reject) => {
    const onMessage = (event: MessageEvent<WorkerResponse>) => {
      if (event.data.requestId !== requestId) return;
      worker.removeEventListener("message", onMessage);
      if (event.data.kind === "error") reject(new Error(event.data.message));
      else resolve(event.data);
    };
    worker.addEventListener("message", onMessage);
    worker.postMessage({ ...payload, requestId });
  });
}

function setText(element: HTMLElement, text: string): void {
  if (element.textContent !== text) element.textContent = text;
}

function setClass(element: Element, name: string, on: boolean): void {
  if (element.classList.contains(name) !== on) element.classList.toggle(name, on);
}

/** Two departure-sorted leg lists as one, without re-sorting the whole window. */
function mergeByDeparture(a: Leg[], b: Leg[]): Leg[] {
  const out: Leg[] = new Array(a.length + b.length);
  let i = 0;
  let j = 0;
  let k = 0;
  while (i < a.length && j < b.length) out[k++] = b[j]!.t_dep < a[i]!.t_dep ? b[j++]! : a[i++]!;
  while (i < a.length) out[k++] = a[i++]!;
  while (j < b.length) out[k++] = b[j++]!;
  return out;
}

/** A request with no reply. The worker logs its own failures. */
function tell(worker: Worker, payload: WorkerRequestPayload): void {
  worker.postMessage({ ...payload, requestId: nextRequestId++ });
}

/**
 * Requests started before anyone asked for them, so the Swiss static layer downloads while
 * DuckDB is still starting. Each is handed out once, then forgotten.
 */
const earlyFetches = new Map<string, Promise<Response>>();
const startFetch = (url: string): void => {
  if (!earlyFetches.has(url)) earlyFetches.set(url, fetch(url));
};
const fetchOnce = (url: string): Promise<Response> => {
  const early = earlyFetches.get(url);
  earlyFetches.delete(url);
  return early ?? fetch(url);
};
const staticFiles = ["routes.bin", "stations.json", "train_types.json", "route_pairs.json"] as const;

async function fetchJson<T>(url: string): Promise<T> {
  const response = await fetchOnce(url);
  if (!response.ok) throw new Error(`HTTP ${response.status} from ${url}`);
  return (await response.json()) as T;
}

/** Everything static for one dataset, fetched once when the country first comes into view. */
async function loadDatasetView(info: DatasetInfo, manifest: Manifest): Promise<DatasetView> {
  const [routes, allStations, typeMap, routePairs] = await Promise.all([
    fetchRoutes(datasetUrl(info.path, "static/routes.bin"), fetchOnce),
    fetchJson<Array<Omit<Station, "dataset">>>(datasetUrl(info.path, "static/stations.json")),
    fetchJson<Record<string, string>>(datasetUrl(info.path, "static/train_types.json")),
    fetchJson<Record<string, [number, number]>>(datasetUrl(info.path, "static/route_pairs.json")),
  ]);

  const served = new Set<number>();
  const stationDepartureRouteIds = new Map<number, number[]>();
  for (const [routeIdText, [from, to]] of Object.entries(routePairs)) {
    const routeId = Number(routeIdText);
    served.add(from);
    served.add(to);
    stationDepartureRouteIds.set(from, [...(stationDepartureRouteIds.get(from) ?? []), routeId]);
  }
  const stations: Station[] = allStations
    .filter((station) => served.has(station.id))
    .map(({ id, name, lon, lat }) => ({ id, name, lon, lat, dataset: info.index }));

  const maxType = Math.max(0, ...Object.keys(typeMap).map(Number));
  const types = Array.from({ length: maxType + 1 }, (_, index) => typeMap[String(index)] ?? "?");
  const groupOfType = types.map(
    (code) => SERVICE_GROUPS.find((group) => group.codes[info.id]?.has(code))?.id ?? OTHER_GROUP,
  );
  // Switzerland keeps its original per-code palette. Other countries colour by service group,
  // because their codes mean different things.
  const [local, regional, longDistance] = typeColors(["S", "RE", "IC"]) as [RGB, RGB, RGB];
  const colors: RGB[] =
    info.id === "ch"
      ? typeColors(types)
      : groupOfType.map((group) => (group === "s" ? local : group === "regional" ? regional : longDistance));

  return {
    info,
    manifest,
    routes,
    stations,
    stationById: new Map(stations.map((station) => [station.id, station])),
    stationDepartureRouteIds,
    routePairs,
    types,
    groupOfType,
    colors,
    networkPaths: routes.network().map((route) => ({ ...route, dataset: info.index })),
  };
}

async function main(): Promise<void> {
  const e2eMode =
    import.meta.env.MODE === "e2e" ||
    (import.meta.env.DEV && new URLSearchParams(window.location.search).has("e2e"));
  const loading = byId<HTMLDivElement>("loading");
  const loadingLabel = byId<HTMLSpanElement>("loading-label");
  const loadingProgress = byId<HTMLElement>("loading-progress");
  const setProgress = (percent: number, label: string) => {
    loadingProgress.style.width = `${percent}%`;
    loadingLabel.textContent = label;
  };

  // Nothing below needs DuckDB until the first window, so everything that can download does so
  // while it starts: the basemap and its tiles, and Switzerland's static layer (Switzerland is
  // always dataset 0, at the bucket root). On a phone these were each a serial wait.
  for (const file of staticFiles) startFetch(datasetUrl("", `static/${file}`));
  // Phones report a devicePixelRatio of 3; drawing at 2 costs 2.25x fewer pixels per frame and
  // looks the same at arm's length.
  const pixelRatio = Math.min(window.devicePixelRatio || 1, 2);
  const sharedLink = parseLink(window.location.search);
  const initialView = sharedLink?.view;
  const map = new maplibregl.Map({
    container: "map",
    style: MAP_STYLE_URL,
    center: [initialView?.lon ?? INITIAL_VIEW.longitude, initialView?.lat ?? INITIAL_VIEW.latitude],
    zoom: initialView?.zoom ?? INITIAL_VIEW.zoom,
    pitch: e2eMode ? 0 : 24,
    bearing: 0,
    maxPitch: 70,
    pixelRatio,
    attributionControl: { compact: true },
  });
  const mapLoaded = map.once("load");

  setProgress(8, "Starting the in-browser database…");
  const worker = new Worker(new URL("./worker/legs.worker.ts", import.meta.url), { type: "module" });
  const ready = await ask(worker, { kind: "init" });
  if (ready.kind !== "ready") throw new Error("worker did not become ready");
  const datasets: DatasetInfo[] = ready.datasets;
  const manifests: Manifest[] = ready.manifests;
  const multiCountry = datasets.length > 1;
  for (const manifest of manifests) {
    if (!manifest.start || !manifest.end) throw new Error("a manifest advertises no days");
  }

  const swissDays = Object.keys(manifests[0]!.days).sort();
  const allDays = [...new Set(manifests.flatMap((manifest) => Object.keys(manifest.days)))].sort();
  const substantialDays = swissDays.filter((day) => manifests[0]!.days[day]!.legs >= 10_000);
  // Start on the first day every dataset has published, so the whole map is populated from the
  // first frame. With a single dataset, or none in common, keep the Swiss default.
  const sharedDays = multiCountry
    ? swissDays.filter((day) => manifests.every((manifest) => day in manifest.days))
    : [];
  const initialDay = sharedDays[0] ?? (DEFAULT_DAY in manifests[0]!.days
    ? DEFAULT_DAY
    : (substantialDays[substantialDays.length - 1] ?? swissDays[swissDays.length - 1]!));
  const tMin = Date.parse(`${allDays[0]}T00:00:00Z`) / 1000;
  const tMax = Date.parse(`${allDays[allDays.length - 1]}T23:59:59Z`) / 1000;
  const sharedTime =
    sharedLink?.time ?? (sharedLink?.train ? Date.parse(`${sharedLink.train.day}T06:00:00Z`) / 1000 : undefined);
  const openAtShared = sharedTime !== undefined && sharedTime >= tMin && sharedTime <= tMax;
  const clock = new Clock(openAtShared ? sharedTime : Date.parse(`${initialDay}T06:00:00Z`) / 1000);
  clock.setSpeed(openAtShared ? SHARED_MOMENT_SPEED : 600);
  clock.play();

  // Start the first window's day files now, so they download alongside the static layer and the
  // basemap instead of after them. Same countries the first refill will ask for: in view, and
  // with data that day. The worker shares the download with the window query that follows. A
  // shared train is looked up by its own query instead, and may be nowhere near this view.
  if (!sharedLink?.train) {
    const bounds = map.getBounds();
    for (const { index, bbox: [west, south, east, north] } of datasets) {
      const inView =
        west <= bounds.getEast() && east >= bounds.getWest() && south <= bounds.getNorth() && north >= bounds.getSouth();
      const days = [utcDay(clock.simTime - manifests[index]!.max_leg_duration_s), utcDay(clock.simTime)].filter(
        (day, i, all) => all.indexOf(day) === i && day in manifests[index]!.days,
      );
      if (inView && days.length > 0) tell(worker, { kind: "prefetch", dataset: index, days });
    }
  }

  setProgress(24, "Loading routes, stations, and train classes…");
  const views: Array<DatasetView | undefined> = new Array(datasets.length);
  const viewLoads = new Map<number, Promise<DatasetView | undefined>>();
  // Bumped whenever a country's static layer arrives, so the map rebuilds its static layers.
  let staticVersion = 0;
  // Set once the cross-border layer is loaded (below); a view arriving later refetches the window.
  let crossBorderPending = (): boolean => false;
  const ensureView = (index: number): Promise<DatasetView | undefined> => {
    let load = viewLoads.get(index);
    if (!load) {
      load = loadDatasetView(datasets[index]!, manifests[index]!).then(
        (view) => {
          views[index] = view;
          staticVersion++;
          // The cross-border layer reads each country's route pairs and places bridges on its
          // journeys, so a window built before this country arrived is rebuilt.
          if (crossBorderPending()) win = { ...win, to: -1 };
          return view;
        },
        (error: unknown) => {
          // One country's missing geometry must not take the others down; retry on next view.
          console.warn(`static layer for ${datasets[index]!.id} unavailable`, error);
          viewLoads.delete(index);
          return undefined;
        },
      );
      viewLoads.set(index, load);
    }
    return load;
  };
  // Switzerland is dataset 0 and the initial view; other countries load when panned into view.
  const [swiss] = await Promise.all([ensureView(0), mapLoaded]);
  if (!swiss) throw new Error("the Swiss static layer could not be loaded");
  const loadedViews = (): DatasetView[] => views.filter((view): view is DatasetView => view !== undefined);

  setProgress(48, "Preparing the observed rail network…");
  const enabledGroups = new Set([...SERVICE_GROUPS.map((group) => group.id), OTHER_GROUP]);
  const allGroups = [...SERVICE_GROUPS.map(({ id, label }) => ({ id, label })), { id: OTHER_GROUP, label: "Other" }];

  const typeEnabled = (dataset: number, typeId: number): boolean =>
    enabledGroups.has(views[dataset]?.groupOfType[typeId] ?? OTHER_GROUP);
  const typeName = (dataset: number, typeId: number): string => views[dataset]?.types[typeId] ?? "Train";
  const typeColor = (leg: Leg): RGB => views[leg.dataset]?.colors[leg.type] ?? [200, 200, 200];

  setProgress(64, "Loading the map and mountain relief…");
  // The basemap is context, not content: keep water, relief, towns, motorways and major roads,
  // and borders. OSM railways would compete with the observed tracks.
  const clutter =
    /^(roadname_|highway_name_|housenumber|poi_|railway|building|aeroway|highway_path|highway_minor|road_|landcover_wood|landuse_park|boundary_state|place_other|place_suburb)/;
  for (const layer of map.getStyle().layers ?? []) {
    if (clutter.test(layer.id)) map.setLayoutProperty(layer.id, "visibility", "none");
  }
  // Territorial-water limits would draw a second, phantom coastline out at sea.
  for (const id of ["boundary_country_z0-4", "boundary_country_z5-"]) {
    const filter = map.getLayer(id) && map.getFilter(id);
    if (filter) map.setFilter(id, ["all", filter, ["!=", ["get", "maritime"], 1]] as maplibregl.FilterSpecification);
  }
  // OpenFreeMap's sea matches flat land under the hillshade; darken it so coasts read.
  if (map.getLayer("water")) map.setPaintProperty("water", "fill-color", "rgb(13, 16, 20)");

  if (!e2eMode) {
    try {
      map.addSource("berg-terrain", {
        type: "raster-dem",
        tiles: [TERRAIN_TILE_URL],
        tileSize: 256,
        maxzoom: 15,
        encoding: "terrarium",
        attribution: '<a href="https://github.com/tilezen/joerd/blob/master/docs/attribution.md">Terrain data sources</a>',
      });
      // Under water, roads, and labels, so the relief reads as texture on the land only.
      const layers = map.getStyle().layers ?? [];
      const beneath = (layers.find((layer) => layer.id === "waterway") ?? layers.find((layer) => layer.type === "symbol"))?.id;
      map.addLayer(
        {
          id: "berg-hillshade",
          type: "hillshade",
          source: "berg-terrain",
          paint: {
            "hillshade-method": "multidirectional",
            "hillshade-exaggeration": 0.2,
            "hillshade-shadow-color": "#000000",
            "hillshade-highlight-color": "#2a2e35",
            "hillshade-accent-color": "#0e1013",
          },
        },
        beneath,
      );
      // OpenFreeMap draws water second, under the land fills. Lift it over the relief, or the
      // terrain's seafloor shades the sea and its tile edges show along the coast.
      if (map.getLayer("water")) map.moveLayer("water", beneath);
    } catch (error) {
      console.warn("terrain relief unavailable", error);
    }
  }

  /** Stations are a MapLibre layer; deck owns the cursor, so it asks about them here. */
  let stationHovered = false;
  const overlay = new MapboxOverlay({
    interleaved: false,
    useDevicePixels: pixelRatio,
    layers: [],
    getCursor: ({ isDragging, isHovering }) =>
      isDragging ? "grabbing" : isHovering || stationHovered ? "pointer" : "grab",
  });
  map.addControl(overlay);

  /** Countries whose bounding box overlaps the visible map, in dataset order. */
  /**
   * Countries in view that the current day concerns. A neighbour whose archive does not reach
   * this day (Germany's box covers Basel, but its data starts in 2025) would only fetch its
   * geometry to draw nothing and put a "no data" notice over the country being watched. It
   * still counts when it is the country under the map center, so flying there explains the gap.
   */
  const visibleDatasets = (): number[] => {
    const bounds = map.getBounds();
    const day = utcDay(clock.simTime);
    const focus = focusDataset().index;
    return datasets
      .filter(({ index }) => enabledDatasets.has(index))
      .filter(({ bbox: [west, south, east, north] }) =>
        west <= bounds.getEast() && east >= bounds.getWest() && south <= bounds.getNorth() && north >= bounds.getSouth(),
      )
      .filter(({ index }) => {
        const { start, end } = manifests[index]!;
        return index === focus || !start || !end || (day >= start && day <= end);
      })
      .map((info) => info.index);
  };
  /** The country the clock speaks for: the one under the map center, else Switzerland. */
  const focusDataset = (): DatasetInfo => {
    const { lng, lat } = map.getCenter();
    return (
      datasets.find(({ bbox: [west, south, east, north] }) => lng >= west && lng <= east && lat >= south && lat <= north) ??
      datasets[0]!
    );
  };


  const topbar = byId<HTMLElement>("topbar");
  const filters = byId<HTMLElement>("filters");
  const hudDateElement = byId<HTMLSpanElement>("hud-date");
  const timeElement = byId<HTMLTimeElement>("time");
  const countElement = byId<HTMLElement>("count");
  const activityScope = byId<HTMLSpanElement>("activity-scope");
  const coverageElement = byId<HTMLDivElement>("coverage");
  const playbackButton = byId<HTMLButtonElement>("playback-button");
  const playbackLabel = byId<HTMLElement>("playback-label");
  const playIcon = byId<HTMLElement>("icon-play");
  const pauseIcon = byId<HTMLElement>("icon-pause");
  const speedGroup = byId<HTMLDivElement>("speeds");
  const filterButton = byId<HTMLButtonElement>("filter-button");
  const archiveMeta = byId<HTMLDivElement>("archive-meta");
  const dataSources = byId<HTMLDivElement>("data-sources");
  const details = byId<HTMLElement>("details");
  const detailsContent = byId<HTMLDivElement>("details-content");
  const command = byId<HTMLDivElement>("command");
  const commandInput = byId<HTMLInputElement>("command-input");
  const commandContext = byId<HTMLDivElement>("command-context");
  const commandResults = byId<HTMLDivElement>("command-results");
  const filterChips = byId<HTMLDivElement>("filter-chips");
  const legendElement = byId<HTMLDivElement>("legend");
  const activity = new ActivityChart(byId("activity-chart"), fmtShortTime);
  let colorMode: ColorMode = "delay";
  let visibleStationBoard: { station: Station; departures: StationBoardDeparture[] } | null = null;
  let stationBoardGeneration = 0;

  const setFiltersOpen = (open: boolean) => {
    filters.classList.toggle("hidden", !open);
    filterButton.setAttribute("aria-expanded", String(open));
  };
  filterButton.onclick = () => setFiltersOpen(filters.classList.contains("hidden"));
  byId<HTMLButtonElement>("filters-close").onclick = () => setFiltersOpen(false);

  const togglePlayback = () => {
    if (clock.paused) clock.play();
    else clock.pause();
  };
  playbackButton.onclick = togglePlayback;

  const speedButtons = SPEEDS.map((speed) => {
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = `${speed}×`;
    button.setAttribute("aria-label", `Run at ${speed}×`);
    button.onclick = () => {
      clock.setSpeed(speed);
      clock.play();
    };
    speedGroup.appendChild(button);
    return { speed, button };
  });

  /** A switch row: the whole row is the control, its state lives in aria-checked. */
  const toggleRow = (label: string, on: boolean, onChange: (on: boolean) => void, code = "", meta = "") => {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "toggle";
    button.setAttribute("role", "switch");
    button.setAttribute("aria-checked", String(on));
    button.innerHTML = `${code ? `<span class="code">${escapeHtml(code)}</span>` : ""}<span class="label">${escapeHtml(label)}</span>${meta ? `<span class="meta">${escapeHtml(meta)}</span>` : ""}<span class="switch" aria-hidden="true"></span>`;
    button.onclick = () => {
      const next = button.getAttribute("aria-checked") !== "true";
      button.setAttribute("aria-checked", String(next));
      onChange(next);
    };
    return button;
  };

  // Stations start hidden: at national zoom they clutter the map without telling much.
  const layerVisible = { trains: true, tracks: true, stations: false };
  const layerToggles = byId<HTMLDivElement>("layer-toggles");
  for (const [key, label] of [["trains", "Trains"], ["tracks", "Tracks"], ["stations", "Stations"]] as const) {
    layerToggles.appendChild(
      toggleRow(label, layerVisible[key], (on) => {
        layerVisible[key] = on;
        if (key !== "trains") applyStaticVisibility();
      }),
    );
  }

  const enabledDatasets = new Set(datasets.map((info) => info.index));
  const countryToggles = byId<HTMLDivElement>("country-toggles");
  const countryToggleByIndex = new Map<number, HTMLButtonElement>();
  byId("country-section").classList.toggle("hidden", !multiCountry);
  const setCountryEnabled = (index: number, on: boolean) => {
    if (on) enabledDatasets.add(index);
    else enabledDatasets.delete(index);
    countryToggleByIndex.get(index)?.setAttribute("aria-checked", String(on));
    staticVersion++;
  };
  for (const info of datasets) {
    const { start, end } = manifests[info.index]!;
    const row = toggleRow(info.name, true, (on) => setCountryEnabled(info.index, on), info.country, `${start?.slice(0, 4)}–${end?.slice(0, 4)}`);
    row.title = `${fmtDay(start)} → ${fmtDay(end)}`;
    countryToggleByIndex.set(info.index, row);
    countryToggles.appendChild(row);
  }

  archiveMeta.textContent = multiCountry
    ? `${datasets.length} countries · ${allDays.length.toLocaleString("en-GB")} days · ${fmtDay(allDays[0]!)} → ${fmtDay(allDays.at(-1)!)}`
    : `${swissDays.length.toLocaleString("en-GB")} days · ${swiss.routes.length.toLocaleString("en-GB")} routes · ${swiss.stations.length.toLocaleString("en-GB")} stations`;
  // Every dataset keeps its own attribution and licence, shown wherever its data is.
  const sourceLink = (info: DatasetInfo): string =>
    `${escapeHtml(info.attribution)} · <a href="${escapeHtml(info.license_url)}" target="_blank" rel="noreferrer">${escapeHtml(info.license)}</a>`;
  dataSources.innerHTML = datasets.map((info) => `<div>${sourceLink(info)}</div>`).join("");

  for (const group of allGroups) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "chip on";
    button.setAttribute("aria-pressed", "true");
    button.textContent = group.label;
    button.onclick = () => {
      if (enabledGroups.has(group.id)) enabledGroups.delete(group.id);
      else enabledGroups.add(group.id);
      button.classList.toggle("on", enabledGroups.has(group.id));
      button.setAttribute("aria-pressed", String(enabledGroups.has(group.id)));
      if (visibleStationBoard) {
        renderStationBoard(visibleStationBoard.station, visibleStationBoard.departures);
      }
    };
    filterChips.appendChild(button);
  }

  const swatch = (color: RGB, label: string): string =>
    `<span class="key"><i style="background:rgb(${color.join(",")})"></i>${label}</span>`;
  const modeButtons: Record<ColorMode, HTMLElement> = {
    type: byId("mode-type"),
    delay: byId("mode-delay"),
  };
  const renderLegend = () => {
    const sample = (delay: number, flags = 0): Leg => ({
      dataset: 0,
      route_id: 0,
      journey_id: 0,
      route_start: 0,
      route_end: 1,
      t_dep: 0,
      dur: 1,
      type: 0,
      delay,
      flags,
    });
    legendElement.innerHTML =
      colorMode === "delay"
        ? [
            swatch(delayColor(sample(0)), "On time"),
            swatch(delayColor(sample(PUNCTUAL_S)), "3 minutes"),
            swatch(delayColor(sample(600)), "10 minutes"),
            swatch(delayColor(sample(1800)), "30+ minutes"),
            swatch(delayColor(sample(0, FLAG_SCHEDULED_FALLBACK)), "Unmeasured"),
          ].join("")
        : [
            swatch(typeColors(["S"])[0]!, "S-Bahn"),
            swatch(typeColors(["RE"])[0]!, "Regional"),
            swatch(typeColors(["IC"])[0]!, "Long-distance"),
          ].join("");
  };
  for (const mode of ["type", "delay"] as ColorMode[]) {
    modeButtons[mode].onclick = () => {
      colorMode = mode;
      for (const [key, element] of Object.entries(modeButtons)) {
        element.classList.toggle("on", key === mode);
        element.setAttribute("aria-pressed", String(key === mode));
      }
      renderLegend();
    };
  }
  renderLegend();

  /**
   * One route's path, for highlighting a selected train's or station's routes. Built on first
   * use: only a handful of routes are ever highlighted, out of Europe's 70K.
   */
  const trackPathCache = new Map<number, TrackPath>();
  const trackPath = (dataset: number, routeId: number): TrackPath | undefined => {
    const key = trackKey(dataset, routeId);
    const cached = trackPathCache.get(key);
    if (cached) return cached;
    const route = views[dataset]?.routes.path(routeId);
    if (!route) return undefined;
    const track = { ...route, dataset };
    trackPathCache.set(key, track);
    return track;
  };
  /**
   * Tracks and stations are drawn by MapLibre, not deck. deck repaints its whole canvas every
   * animation frame to move the trains, so static layers there were redrawn ~60 times a second
   * while nothing about them changed. MapLibre repaints only when the camera moves, and tiles
   * and simplifies per zoom. Each country gets its own sources and layers, added once when its
   * static layer arrives: tracks below the first station layer, stations below the labels.
   */
  const trackLayerIds = new Map<number, string>();
  const stationLayerIds = new Map<number, string>();
  const firstLayerOf = (type: string) => map.getStyle().layers?.find((layer) => layer.type === type)?.id;
  const addTrackLayer = (view: DatasetView) => {
    const index = view.info.index;
    const id = `berg-tracks-${index}`;
    const lines = (fallback: boolean) => ({
      type: "Feature" as const,
      properties: { fallback },
      geometry: {
        type: "MultiLineString" as const,
        coordinates: view.networkPaths.filter((route) => route.fallback === fallback).map((route) => route.path),
      },
    });
    // Fallback (straight-line) segments first, so real track draws over them.
    map.addSource(id, { type: "geojson", data: { type: "FeatureCollection", features: [lines(true), lines(false)] } });
    map.addLayer(
      {
        id,
        type: "line",
        source: id,
        paint: {
          "line-color": ["case", ["get", "fallback"], "rgba(92, 102, 116, 0.12)", "rgba(105, 124, 143, 0.33)"],
          "line-width": 1,
        },
      },
      stationLayerIds.values().next().value ?? firstLayerOf("symbol"),
    );
    trackLayerIds.set(index, id);
  };
  const addStationLayer = (view: DatasetView) => {
    const index = view.info.index;
    const id = `berg-stations-${index}`;
    map.addSource(id, {
      type: "geojson",
      promoteId: "id",
      data: {
        type: "FeatureCollection",
        features: view.stations.map((station) => ({
          type: "Feature" as const,
          properties: { id: station.id },
          geometry: { type: "Point" as const, coordinates: [station.lon, station.lat] },
        })),
      },
    });
    const hover: maplibregl.ExpressionSpecification = ["boolean", ["feature-state", "hover"], false];
    map.addLayer(
      {
        id,
        type: "circle",
        source: id,
        layout: { visibility: "none" },
        paint: {
          // 80 m at Swiss latitudes, clamped to 2.5–15 px, as when deck drew them in metres.
          "circle-radius": ["interpolate", ["exponential", 2], ["zoom"], 11.76, 2.5, 14.36, 15],
          "circle-color": ["case", hover, "rgba(229, 72, 77, 0.9)", "rgba(177, 190, 205, 0.65)"],
          "circle-stroke-color": "rgba(7, 11, 17, 0.86)",
          "circle-stroke-width": 1,
        },
      },
      firstLayerOf("symbol"),
    );
    map.on("mousemove", id, (event) => {
      const feature = event.features?.[0];
      if (feature?.id !== undefined) setHoveredStation({ source: id, id: Number(feature.id) });
    });
    map.on("mouseleave", id, () => {
      if (hoveredStation?.source === id) setHoveredStation(null);
    });
    map.on("click", id, (event) => {
      // A train drawn over the station takes the click, as it did when deck picked both.
      if (overlay.pickObject({ x: event.point.x, y: event.point.y })) return;
      const station = view.stationById.get(Number(event.features?.[0]?.id));
      if (station) void openStation(station);
    });
    stationLayerIds.set(index, id);
  };
  let hoveredStation: { source: string; id: number } | null = null;
  const setHoveredStation = (next: { source: string; id: number } | null) => {
    if (hoveredStation?.source === next?.source && hoveredStation?.id === next?.id) return;
    if (hoveredStation) map.setFeatureState(hoveredStation, { hover: false });
    hoveredStation = next;
    if (hoveredStation) map.setFeatureState(hoveredStation, { hover: true });
    stationHovered = hoveredStation !== null;
  };
  const applyStaticVisibility = () => {
    for (const [ids, kind] of [[trackLayerIds, "tracks"], [stationLayerIds, "stations"]] as const) {
      for (const [index, id] of ids) {
        const on = layerVisible[kind] && enabledDatasets.has(index);
        map.setLayoutProperty(id, "visibility", on ? "visible" : "none");
        // A hidden layer fires no mouseleave.
        if (!on && hoveredStation?.source === id) setHoveredStation(null);
      }
    }
  };
  let allStations: Station[] = [];
  let builtStaticVersion = -1;
  /** Pick up countries whose static layer has arrived, or whose toggle changed. */
  const refreshStaticLayers = () => {
    if (builtStaticVersion === staticVersion) return;
    builtStaticVersion = staticVersion;
    const loaded = loadedViews();
    for (const view of loaded) {
      const index = view.info.index;
      if (stationLayerIds.has(index)) continue;
      // Browser tests omit the track layer so software WebGL can keep up in CI.
      if (!e2eMode) addTrackLayer(view);
      addStationLayer(view);
    }
    applyStaticVisibility();
    allStations = loaded.filter((view) => enabledDatasets.has(view.info.index)).flatMap((view) => view.stations);
  };

  let selectedJourney: JourneySearchResult | null = null;
  let selectedJourneyTracks: TrackPath[] = [];
  let highlightedStationRoutes: { dataset: number; routeIds: number[] } | null = null;
  let spectateGeneration = 0;
  const selectedRef = (): JourneyRef | null =>
    selectedJourney ? { dataset: selectedJourney.dataset, journeyId: selectedJourney.journeyId } : null;

  const showDetails = (html: string) => {
    detailsContent.innerHTML = html;
    details.classList.remove("hidden");
  };
  const hideDetails = () => details.classList.add("hidden");

  const trainRef = (journey: JourneySearchResult): TrainRef => ({
    dataset: datasets[journey.dataset]!.id,
    day: utcDay(journey.start),
    trip: journey.tripId,
  });
  const toast = byId<HTMLDivElement>("toast");
  let toastTimer = 0;
  const showToast = (message: string) => {
    window.clearTimeout(toastTimer);
    toast.textContent = message;
    toast.classList.remove("hidden");
    toastTimer = window.setTimeout(() => toast.classList.add("hidden"), 2_500);
  };
  /** Copy a link to this instant: of the followed train, or else of the map as it is framed. */
  const copyLink = async () => {
    const { lat, lng } = map.getCenter();
    const url = buildLink(window.location.origin + window.location.pathname, {
      time: clock.simTime,
      ...(selectedJourney ? { train: trainRef(selectedJourney) } : { view: { lat, lon: lng, zoom: map.getZoom() } }),
    });
    try {
      await navigator.clipboard.writeText(url);
      showToast("Link copied");
    } catch {
      // No clipboard permission, or a plain-HTTP page.
      window.history.replaceState(null, "", url);
      showToast("Could not copy · the link is in the address bar");
    }
  };
  byId<HTMLButtonElement>("share-button").onclick = () => void copyLink();

  /**
   * Called every frame, acts when the followed train changes: the address bar names it, so a
   * reload or a bookmark returns to it, and following it long enough counts towards the popular
   * list. A shared link that opened the page is left as it came until then.
   */
  let followedKey = "";
  let replayTimer = 0;
  const followed = () => (selectedJourney ? JSON.stringify(trainRef(selectedJourney)) : "");
  const onFollowedTrain = (keepUrl = false) => {
    const key = followed();
    if (key === followedKey) return;
    followedKey = key;
    window.clearTimeout(replayTimer);
    const journey = selectedJourney;
    if (!keepUrl) {
      window.history.replaceState(null, "", buildLink(window.location.href, journey && { train: trainRef(journey) }));
    }
    if (!journey) return;
    replayTimer = window.setTimeout(() => {
      if (followed() !== key || document.visibilityState !== "visible") return;
      const { tripId: trip, start, line, firstRouteId: routeId } = journey;
      recordReplay({ dataset: datasets[journey.dataset]!.id, trip, start, line, routeId });
    }, REPLAY_COUNTS_AFTER_MS);
  };
  const stopSpectating = (hidePanel = true) => {
    spectateGeneration++;
    selectedJourney = null;
    selectedJourneyTracks = [];
    if (hidePanel) hideDetails();
  };
  const stationSpectateAction = () =>
    selectedJourney
      ? `<div class="watch-actions"><button class="primary" data-stop-spectating data-keep-details type="button">Stop spectating</button></div>`
      : "";
  /** Provenance and evidence semantics for a detail panel. */
  const sourceNote = (dataset: number): string => {
    const info = datasets[dataset]!;
    return `<div class="source">${escapeHtml(info.name)} · ${escapeHtml(EVIDENCE_LABEL[info.time_semantics] ?? info.time_semantics)} times · ${sourceLink(info)}</div>`;
  };
  detailsContent.addEventListener("click", (event) => {
    if (event.target instanceof Element && event.target.closest("[data-copy-link]")) void copyLink();
    const target = event.target instanceof Element
      ? event.target.closest<HTMLButtonElement>("[data-stop-spectating]")
      : null;
    if (!target) return;
    const keepDetails = target.hasAttribute("data-keep-details");
    stopSpectating(!keepDetails);
    if (keepDetails) target.closest(".watch-actions")?.remove();
  });
  // Closing a panel must never leave an invisible camera-follow session behind.
  byId<HTMLButtonElement>("details-close").onclick = () => {
    stationBoardGeneration++;
    visibleStationBoard = null;
    highlightedStationRoutes = null;
    stopSpectating();
  };

  let e2ePositionedTrains: PositionedLeg[] = [];
  if (e2eMode) {
    window.__BERG_E2E__ = {
      highlightedStationRouteIds: () => [...(highlightedStationRoutes?.routeIds ?? [])],
      openStation: (name) => {
        const station = allStations.find((candidate) => candidate.name === name);
        if (!station) return false;
        void openStation(station);
        return true;
      },
      stationPoints: () =>
        allStations.map((station) => {
          const point = map.project([station.lon, station.lat]);
          return { ...station, x: point.x, y: point.y };
        }),
      trainPoints: () =>
        e2ePositionedTrains.map((train) => {
          const point = map.project(train.pos);
          return {
            dataset: datasets[train.leg.dataset]!.id,
            journeyId: train.leg.journey_id,
            bridge: (train.leg.flags & FLAG_BRIDGE) !== 0,
            x: point.x,
            y: point.y,
          };
        }),
      crossBorder: () => ({
        loaded: crossBorder !== null,
        hiddenLegs: hiddenLegs.length,
        bridgeLegs: win.legs.filter((leg) => (leg.flags & FLAG_BRIDGE) !== 0).length,
        links: windowLinks.length,
      }),
      watchJourney: async (datasetId, journeyId, day) => {
        const dataset = datasets.findIndex((info) => info.id === datasetId);
        if (dataset < 0) return false;
        const response = await ask(worker, {
          kind: "journey",
          dataset,
          journeyId,
          simTime: Date.parse(`${day}T12:00:00Z`) / 1000,
        });
        if (response.kind !== "journey-result" || !response.result) return false;
        await watchJourney(response.result);
        return true;
      },
      selectedDataset: () => (selectedJourney ? datasets[selectedJourney.dataset]!.id : null),
      seek: (epoch) => seekTo(epoch),
      dayLinks: async (day) => (await crossBorder?.day(day))?.links ?? [],
      loadedDatasets: () => loadedViews().map((view) => view.info.id),
      selectedJourneyId: () => selectedJourney?.journeyId ?? null,
      selectedRouteIds: () => selectedJourneyTracks.map((route) => route.routeId),
    };
  }

  function stationName(dataset: number, id: number): string {
    return views[dataset]?.stationById.get(id)?.name ?? `Station ${id}`;
  }

  function routeDescription(dataset: number, routeId: number): { from: string; to: string } {
    const pair = views[dataset]?.routePairs[String(routeId)];
    return pair
      ? { from: stationName(dataset, pair[0]), to: stationName(dataset, pair[1]) }
      : { from: "Unknown origin", to: "Unknown destination" };
  }

  async function openStation(station: Station): Promise<void> {
    const generation = ++stationBoardGeneration;
    visibleStationBoard = null;
    highlightedStationRoutes = null;
    showDetails(`
      <div class="eyebrow">Station</div>
      <h2>${escapeHtml(station.name)}</h2>
      <div class="sub">Loading departures…</div>
      ${stationSpectateAction()}`);
    map.easeTo({ center: [station.lon, station.lat], zoom: Math.max(map.getZoom(), 11), duration: 650 });
    try {
      const response = await ask(worker, {
        kind: "station-board",
        dataset: station.dataset,
        routeIds: views[station.dataset]?.stationDepartureRouteIds.get(station.id) ?? [],
        simTime: clock.simTime,
        horizon: 3 * 3600,
      });
      if (generation !== stationBoardGeneration || response.kind !== "station-board") return;
      visibleStationBoard = { station, departures: response.departures };
      renderStationBoard(station, response.departures);
    } catch (error) {
      if (generation !== stationBoardGeneration) return;
      highlightedStationRoutes = null;
      showDetails(`
        <div class="eyebrow">Station</div><h2>${escapeHtml(station.name)}</h2>
        <div class="empty">Could not load the board: ${escapeHtml(String(error))}</div>
        ${stationSpectateAction()}`);
    }
  }

  function renderStationBoard(station: Station, departures: StationBoardDeparture[]): void {
    highlightedStationRoutes = null;
    const dataset = station.dataset;
    const timeZone = datasets[dataset]!.timezone;
    const manifest = manifests[dataset]!;
    const filteredDepartures = departures.filter((departure) => typeEnabled(dataset, departure.type));
    const visible = filteredDepartures.slice(0, 36);
    const renderedDepartures: StationBoardDeparture[] = [];
    const covered = utcDay(clock.simTime) in manifest.days;
    const evidence = EVIDENCE_LABEL[datasets[dataset]!.time_semantics] ?? "observed";
    const body = visible.length
      ? visible
          .map((departure) => {
            const stops: number[] = [];
            for (const routeId of departure.routeIds) {
              const pair = views[dataset]?.routePairs[String(routeId)];
              if (!pair || pair[0] === pair[1]) continue;
              if (stops[stops.length - 1] !== pair[1]) stops.push(pair[1]);
            }
            const destination = stops.at(-1);
            if (destination === undefined) return "";
            const departureIndex = renderedDepartures.push(departure) - 1;
            const via = stops.slice(0, -1).map((stop) => stationName(dataset, stop));
            const viaSummary = via.length
              ? `via ${escapeHtml(via[0]!)}${via.length > 1 ? ` +${via.length - 1}` : ""}`
              : "direct";
            const disclosure = via.length
              ? `<details class="board-via">
                  <summary>${viaSummary}</summary>
                  <ol>${via.map((stop) => `<li>${escapeHtml(stop)}</li>`).join("")}</ol>
                </details>`
              : `<div class="board-direct">${viaSummary}</div>`;
            return `<div class="board-departure" data-departure-index="${departureIndex}">
              <div class="board-row">
                <time>${fmtShortTime(departure.time, timeZone)}</time>
                <b>${escapeHtml(departure.line || "Train")}</b>
                <span>${escapeHtml(stationName(dataset, destination))}</span>
              </div>
              ${disclosure}
            </div>`;
          })
          .join("")
      : `<div class="empty">${departures.length > 0
          ? "No departures match the selected train services."
          : covered
            ? `No ${escapeHtml(evidence)} departures in the next three simulated hours.`
            : `No ${escapeHtml(datasets[dataset]!.name)} data is published for this date.`}</div>`;
    showDetails(`
      <div class="eyebrow">Station board · ${escapeHtml(evidence)} data</div>
      <h2>${escapeHtml(station.name)}</h2>
      <div class="sub">15 minutes back · 3 hours ahead at ${fmtShortTime(clock.simTime, timeZone)}</div>
      <div class="board"><h3>Departures</h3>${body}</div>
      ${stationSpectateAction()}
      ${multiCountry ? sourceNote(dataset) : ""}`);
    for (const row of detailsContent.querySelectorAll<HTMLElement>("[data-departure-index]")) {
      const departure = renderedDepartures[Number(row.dataset.departureIndex)];
      if (!departure) continue;
      const highlight = () => {
        highlightedStationRoutes = { dataset, routeIds: [...departure.routeIds] };
      };
      row.addEventListener("pointerenter", highlight);
      row.addEventListener("pointerleave", () => {
        highlightedStationRoutes = null;
      });
      row.addEventListener("focusin", highlight);
      row.addEventListener("focusout", (event) => {
        if (!row.contains(event.relatedTarget as Node | null)) highlightedStationRoutes = null;
      });
    }
  }

  const showTrainSearchPrompt = () => {
    commandContext.textContent = "Find a train on the displayed day";
    commandResults.innerHTML = `<div class="empty">Search by train number, journey identity, or line — for example IC5, S1, or ICE. Enter a date such as 02/01/2018 08:00 to jump there.${multiCountry ? " Type a country name to fly there." : ""}</div>`;
    void showPopular();
  };

  /** Below the prompt: what others follow, topped up with hand-picked trains while that is thin. */
  const showPopular = async () => {
    const published = (train: PopularTrain) => {
      const index = datasets.findIndex((info) => info.id === train.dataset);
      return index >= 0 && utcDay(train.start) in manifests[index]!.days;
    };
    const popular = (await loadPopular()).filter(published);
    // The visitor may have started typing, or closed and reopened the palette, meanwhile.
    if (commandInput.value.trim() || commandResults.querySelector("h3")) return;
    const add = (train: PopularTrain, title: string, note: string) => {
      const info = datasets.find(({ id }) => id === train.dataset)!;
      const button = document.createElement("button");
      button.type = "button";
      button.className = "command-item";
      button.innerHTML = `
        <span class="token">${escapeHtml(train.line || trainNumber(train.trip, info.id))}</span>
        <span><strong>${escapeHtml(title)}${multiCountry ? `<span class="country-tag">${escapeHtml(info.country)}</span>` : ""}</strong>
        <small>${fmtDay(utcDay(train.start))} · ${escapeHtml(note)}</small></span>
        <time>${fmtShortTime(train.start, info.timezone)}</time>`;
      button.onclick = () =>
        void openTrain({ dataset: train.dataset, day: utcDay(train.start), trip: train.trip }, train.start);
      commandResults.appendChild(button);
    };
    const heading = (text: string) => commandResults.insertAdjacentHTML("beforeend", `<h3>${text}</h3>`);

    if (popular.length > 0) heading("Popular this week");
    for (const train of popular) {
      const { index, name } = datasets.find((info) => info.id === train.dataset)!;
      // Station names come with a country's static layer, which is only loaded once seen.
      const route = views[index] && routeDescription(index, train.routeId);
      const title = route ? `${route.from} → ${route.to}` : `A train in ${name}`;
      add(train, title, `followed ${train.views === 1 ? "once" : `${train.views.toLocaleString("en-GB")} times`}`);
    }
    if (popular.length >= MIN_POPULAR) return;
    const listed = new Set(popular.map(({ dataset, trip, start }) => `${dataset}/${trip}/${start}`));
    const featured = FEATURED.filter(
      (train) => published(train) && !listed.has(`${train.dataset}/${train.trip}/${train.start}`),
    );
    if (featured.length > 0) heading("Worth watching");
    for (const train of featured) add(train, `${train.from} → ${train.to}`, train.note);
  };

  const openCommand = () => {
    command.classList.remove("hidden");
    commandInput.value = "";
    showTrainSearchPrompt();
    requestAnimationFrame(() => commandInput.focus());
  };
  const closeCommand = () => command.classList.add("hidden");
  byId<HTMLButtonElement>("command-button").onclick = openCommand;
  command.onclick = (event) => {
    if (event.target === command) closeCommand();
  };

  /** Seek without losing the wall-clock hour, landing on the nearest day the country covers. */
  const nearestCoveredTime = (dataset: number, time: number): number => {
    const days = Object.keys(manifests[dataset]!.days).sort();
    const today = utcDay(time);
    if (days.length === 0 || today in manifests[dataset]!.days) return time;
    // First covered day on or after today, or the last one; ISO dates sort as strings.
    const after = days.find((day) => day > today);
    const before = days.filter((day) => day < today).at(-1);
    const distance = (day: string) => Math.abs(Date.parse(day) - Date.parse(today));
    const target = after && (!before || distance(after) <= distance(before)) ? after : before!;
    return Date.parse(`${target}T00:00:00Z`) / 1000 + (((time % 86_400) + 86_400) % 86_400);
  };

  const seekTo = (time: number) => {
    clock.seek(time);
    win = { from: 0, to: -1, datasets: [], legs: [] };
  };

  function flyToDataset(dataset: number): void {
    const [west, south, east, north] = datasets[dataset]!.bbox;
    closeCommand();
    if (!enabledDatasets.has(dataset)) setCountryEnabled(dataset, true);
    const time = nearestCoveredTime(dataset, clock.simTime);
    if (time !== clock.simTime) {
      stopSpectating();
      seekTo(time);
    }
    map.fitBounds([west, south, east, north], { padding: 48, duration: 900 });
    void ensureView(dataset);
  }

  const countryMatches = (query: string): number[] => {
    const needle = query.trim().toLocaleLowerCase();
    if (!multiCountry || needle.length < 2) return [];
    return datasets
      .filter((info) => info.name.toLocaleLowerCase().startsWith(needle) || info.country.toLocaleLowerCase() === needle)
      .map((info) => info.index);
  };

  const renderCountryItems = (indexes: number[]) => {
    for (const index of indexes) {
      const info = datasets[index]!;
      const manifest = manifests[index]!;
      const covered = utcDay(clock.simTime) in manifest.days;
      const button = document.createElement("button");
      button.type = "button";
      button.className = "command-item";
      button.innerHTML = `<span class="token">${escapeHtml(info.country)}</span><span><strong>Fly to ${escapeHtml(info.name)}</strong><small>${escapeHtml(info.provider)} · ${fmtDay(manifest.start)} → ${fmtDay(manifest.end)}${covered ? "" : " · jumps to the nearest covered day"}</small></span><kbd>Enter</kbd>`;
      button.onclick = () => flyToDataset(index);
      commandResults.appendChild(button);
    }
  };

  let searchGeneration = 0;
  let searchTimer = 0;
  commandInput.oninput = () => {
    window.clearTimeout(searchTimer);
    const query = commandInput.value.trim();
    if (!query) {
      searchGeneration++; // a search still running must not replace the prompt
      showTrainSearchPrompt();
      return;
    }
    const timeZone = focusDataset().timezone;
    const requestedTime = zonedEpoch(query, timeZone);
    if (requestedTime !== null) {
      commandContext.textContent = `Historical navigation · ${timeZone} time`;
      commandResults.innerHTML = "";
      const button = document.createElement("button");
      button.type = "button";
      button.className = "command-item";
      const inRange = requestedTime >= tMin && requestedTime <= tMax;
      button.disabled = !inRange;
      button.innerHTML = `<span class="token">GO</span><span><strong>${escapeHtml(fmtClock(requestedTime, timeZone))}</strong><small>${inRange ? "Jump to this instant, then search trains on that day" : "Outside the published archive"}</small></span><kbd>Enter</kbd>`;
      button.onclick = () => {
        seekTo(requestedTime);
        selectedJourney = null;
        selectedJourneyTracks = [];
        closeCommand();
        void refill(requestedTime).then(() =>
          prefetchDays([utcDay(requestedTime - 86_400), utcDay(requestedTime + 86_400)]),
        );
      };
      commandResults.appendChild(button);
      return;
    }
    const countries = countryMatches(query);
    commandContext.textContent = `Searching trains on ${fmtDay(utcDay(clock.simTime))}…`;
    commandResults.innerHTML = "";
    renderCountryItems(countries);
    commandResults.insertAdjacentHTML("beforeend", `<div class="empty">Querying the journey sidecar…</div>`);
    const generation = ++searchGeneration;
    searchTimer = window.setTimeout(async () => {
      try {
        const response = await ask(worker, {
          kind: "search",
          query,
          simTime: clock.simTime,
          datasets: searchDatasets(),
        });
        if (generation !== searchGeneration || response.kind !== "search-results") return;
        renderSearchResults(response.day, response.results, countries);
      } catch (error) {
        commandResults.innerHTML = `<div class="empty">Search failed: ${escapeHtml(String(error))}</div>`;
      }
    }, 180);
  };

  /** Search the countries in view first; with none in view, every country with static data. */
  const searchDatasets = (): number[] => {
    const loaded = new Set(loadedViews().map((view) => view.info.index));
    const inView = visibleDatasets().filter((index) => loaded.has(index));
    return inView.length > 0 ? inView : [...loaded].filter((index) => enabledDatasets.has(index));
  };

  function renderSearchResults(day: string, results: JourneySearchResult[], countries: number[]): void {
    commandContext.textContent = `Trains on ${fmtDay(day)}`;
    commandResults.innerHTML = "";
    renderCountryItems(countries);
    if (results.length === 0) {
      commandResults.insertAdjacentHTML(
        "beforeend",
        `<div class="empty">No matching train on this day. Search a line such as IC5, S1, ICE, or a train number contained in its trip ID.</div>`,
      );
      return;
    }
    for (const result of results) {
      const info = datasets[result.dataset]!;
      const route = routeDescription(result.dataset, result.firstRouteId);
      const number = trainNumber(result.tripId, info.id);
      const button = document.createElement("button");
      button.type = "button";
      button.className = "command-item";
      button.innerHTML = `
        <span class="token">${escapeHtml(result.line || number)}</span>
        <span><strong>${escapeHtml(route.from)} → ${escapeHtml(route.to)}${multiCountry ? `<span class="country-tag">${escapeHtml(info.country)}</span>` : ""}</strong>
        <small>Train ${escapeHtml(number)} · ${escapeHtml(result.tripId)}</small></span>
        <time>${fmtShortTime(result.start, info.timezone)}</time>`;
      button.onclick = () => void watchJourney(result);
      commandResults.appendChild(button);
    }
  }

  /** Follow a train named by a link or a list, from `at` if it was running then, else its start. */
  async function openTrain(train: TrainRef, at: number | null): Promise<void> {
    const generation = ++spectateGeneration;
    const unavailable = (reason: string) =>
      showDetails(`
        <div class="eyebrow">Train unavailable</div>
        <h2>Could not open this train</h2>
        <div class="empty">${escapeHtml(reason)}</div>`);
    closeCommand();
    const dataset = datasets.findIndex((info) => info.id === train.dataset);
    if (dataset < 0 || !(train.day in manifests[dataset]!.days)) {
      unavailable(`No data is published for it on ${fmtDay(train.day)}.`);
      return;
    }
    showDetails(`
      <div class="eyebrow">Opening train</div>
      <h2>${escapeHtml(`Train ${trainNumber(train.trip, train.dataset)}`)}</h2>
      <div class="sub">${escapeHtml(datasets[dataset]!.name)} · ${fmtDay(train.day)}</div>`);
    try {
      const [response, view] = await Promise.all([
        ask(worker, { kind: "journey-by-trip", dataset, trip: train.trip, day: train.day, near: at }),
        ensureView(dataset),
      ]);
      if (generation !== spectateGeneration) return;
      if (!view) throw new Error(`the ${datasets[dataset]!.name} network could not be loaded`);
      const journey = response.kind === "journey-result" ? response.result : null;
      if (!journey) {
        unavailable(`It is not in the published data for ${fmtDay(train.day)}.`);
        return;
      }
      const midway = at !== null && at > journey.start && at < journey.end;
      if (midway) seekTo(at);
      await watchJourney(journey, !midway, generation);
    } catch (error) {
      if (generation === spectateGeneration) unavailable(error instanceof Error ? error.message : String(error));
    }
  }

  async function watchJourney(
    result: JourneySearchResult,
    seekToStart = true,
    generation = ++spectateGeneration,
  ): Promise<void> {
    if (generation !== spectateGeneration) return;
    stationBoardGeneration++;
    visibleStationBoard = null;
    highlightedStationRoutes = null;
    selectedJourney = result;
    selectedJourneyTracks = [];
    clock.setSpeed(1);
    clock.play();
    const info = datasets[result.dataset]!;
    const number = trainNumber(result.tripId, info.id);
    const watchTime = seekToStart ? Math.max(tMin, result.start) : clock.simTime;
    if (seekToStart) seekTo(watchTime);
    const route = routeDescription(result.dataset, result.firstRouteId);
    showDetails(`
      <div class="eyebrow">Spectating train</div>
      <h2>${escapeHtml(result.line || `Train ${number}`)}</h2>
      <div class="sub">${escapeHtml(route.from)} → ${escapeHtml(route.to)} · ${seekToStart ? "departs" : "started"} ${fmtShortTime(result.start, info.timezone)}</div>
      <div class="board"><h3>Loading train…</h3><div class="empty">${escapeHtml(result.tripId)}</div></div>
      <div class="watch-actions"><button class="primary" data-stop-spectating type="button">Stop spectating</button></div>`);
    closeCommand();
    await refill(watchTime);

    const stillSelected = () =>
      generation === spectateGeneration &&
      selectedJourney?.dataset === result.dataset &&
      selectedJourney.journeyId === result.journeyId;
    // A newer selection may have replaced this one while its remote window was loading.
    if (!stillSelected()) return;
    try {
      const routeResponse = await ask(worker, {
        kind: "journey-route",
        dataset: result.dataset,
        journeyId: result.journeyId,
        simTime: result.start,
      });
      if (stillSelected() && routeResponse.kind === "journey-route-result") {
        selectedJourneyTracks = routeResponse.routeIds
          .map((routeId) => trackPath(result.dataset, routeId))
          .filter((route): route is TrackPath => route !== undefined);
      }
    } catch (error) {
      console.warn("full journey route unavailable", error);
    }
    if (!stillSelected()) return;
    const ref = { dataset: result.dataset, journeyId: result.journeyId };
    const selected = positioned(
      win.legs,
      clock.simTime,
      routesFor,
      Math.max(30, Math.min(8_000, metersPerPixel(map.getCenter().lat, map.getZoom()) * 6)),
    ).items.find((item) => isJourney(item.leg, ref));
    if (selected) {
      map.jumpTo({
        center: selected.pos,
        zoom: Math.max(map.getZoom(), 13),
      });
    }
    showDetails(`
      <div class="eyebrow">Spectating train · 1× playback</div>
      <h2>${escapeHtml(result.line || `Train ${number}`)}</h2>
      <div class="sub">${escapeHtml(route.from)} → ${escapeHtml(route.to)} · departed ${fmtShortTime(result.start, info.timezone)}</div>
      <div class="board"><h3>Journey identity</h3><div class="empty">${escapeHtml(result.tripId)}</div></div>
      ${crossBorderNote(result)}
      <div class="watch-actions"><button class="primary" data-stop-spectating type="button">Stop spectating</button><button class="secondary" data-copy-link type="button">Copy link</button></div>
      ${multiCountry ? sourceNote(result.dataset) : ""}`);
  }

  async function spectatePositionedTrain(item: PositionedLeg): Promise<void> {
    const generation = ++spectateGeneration;
    stationBoardGeneration++;
    visibleStationBoard = null;
    highlightedStationRoutes = null;
    selectedJourney = null;
    selectedJourneyTracks = [];
    clock.setSpeed(1);
    clock.play();
    const { dataset } = item.leg;
    const route = routeDescription(dataset, item.leg.route_id);
    showDetails(`
      <div class="eyebrow">Selecting train · 1× playback</div>
      <h2>${escapeHtml(typeName(dataset, item.leg.type))}</h2>
      <div class="sub">${escapeHtml(route.from)} → ${escapeHtml(route.to)}</div>
      <div class="board"><h3>Loading journey identity…</h3></div>`);
    try {
      const response = await ask(worker, {
        kind: "journey",
        dataset,
        journeyId: item.leg.journey_id,
        // Journey IDs are only unique inside the file containing this leg.
        simTime: item.leg.t_dep,
      });
      if (generation !== spectateGeneration) return;
      if (response.kind !== "journey-result" || !response.result) {
        showDetails(`
          <div class="eyebrow">Train unavailable</div>
          <h2>${escapeHtml(typeName(dataset, item.leg.type))}</h2>
          <div class="empty">The journey identity could not be loaded for this train.</div>`);
        return;
      }
      await watchJourney(response.result, false, generation);
    } catch (error) {
      if (generation !== spectateGeneration) return;
      showDetails(`
        <div class="eyebrow">Train unavailable</div>
        <h2>${escapeHtml(typeName(dataset, item.leg.type))}</h2>
        <div class="empty">Could not load this train: ${escapeHtml(String(error))}</div>`);
    }
  }

  document.addEventListener("keydown", (event) => {
    if ((event.ctrlKey || event.metaKey) && event.key.toLocaleLowerCase() === "k") {
      event.preventDefault();
      if (command.classList.contains("hidden")) openCommand();
      else closeCommand();
    } else if (event.key === "Escape" && !command.classList.contains("hidden")) {
      closeCommand();
    } else if (event.code === "Space" && command.classList.contains("hidden")) {
      event.preventDefault();
      if (!event.repeat) togglePlayback();
    }
  });

  /** A dataset's routes, with the cross-border layer's bridge geometry above BRIDGE_ROUTE_BASE. */
  const bridgeAware = new Map<number, { routes: Routes; sampler: RouteSampler }>();
  const routesFor = (dataset: number): RouteSampler | undefined => {
    const routes = views[dataset]?.routes;
    const bridges = crossBorder?.routes;
    if (!routes || !bridges) return routes;
    const cached = bridgeAware.get(dataset);
    if (cached?.routes === routes) return cached.sampler;
    const sampler: RouteSampler = {
      sampleAt: (routeId, frac, direction, bearingWindowM) =>
        routeId >= BRIDGE_ROUTE_BASE
          ? bridges.sampleAt(routeId - BRIDGE_ROUTE_BASE, frac, direction, bearingWindowM)
          : routes.sampleAt(routeId, frac, direction, bearingWindowM),
      positionAt: (routeId, frac) =>
        routeId >= BRIDGE_ROUTE_BASE
          ? bridges.positionAt(routeId - BRIDGE_ROUTE_BASE, frac)
          : routes.positionAt(routeId, frac),
    };
    bridgeAware.set(dataset, { routes, sampler });
    return sampler;
  };

  /**
   * The countries whose facts the window should hold: those in view with static geometry
   * loaded, plus the spectated train's. A country off screen costs no range requests.
   */
  const wantedDatasets = (): number[] => {
    const wanted = new Set(visibleDatasets().filter((index) => views[index] !== undefined));
    if (selectedJourney) wanted.add(selectedJourney.dataset);
    return [...wanted].sort((a, b) => a - b);
  };

  let win: { from: number; to: number; datasets: number[]; legs: Leg[] } = {
    from: 0,
    to: -1,
    datasets: [],
    legs: [],
  };
  let refillInFlight: Promise<void> | null = null;
  const lookahead = () => Math.max(BUFFER_SECONDS, BUFFER_SECONDS * (clock.speed / 60));
  // Keep two wall-clock seconds of data in hand. A fixed 60 simulated-second margin was only
  // 100 ms at 600×, so a normal range request could exhaust the window and flash the map.
  const refetchMargin = () => Math.max(REFETCH_MARGIN_S, clock.speed * 2);
  const windowCovers = (time: number, wanted: number[]): boolean =>
    time >= win.from && time <= win.to - refetchMargin() && wanted.every((index) => win.datasets.includes(index));
  // The cross-border layer: loaded once when there is more than one country. Until it arrives,
  // every dataset draws alone, exactly as before.
  let crossBorder: CrossBorder | null = null;
  let hiddenLegs: Leg[] = [];
  let linkedEnds: LinkedEnds | null = null;
  let windowLinks: Array<{ day: string; link: Link }> = [];
  let followInFlight = false;
  if (ready.links && multiCountry) {
    CrossBorder.load(ready.links, datasets).then(
      (layer) => {
        crossBorder = layer;
        crossBorderPending = () => true;
        win = { ...win, to: -1 }; // refetch so the current window is deduplicated and bridged
      },
      (error: unknown) => console.warn("cross-border layer unavailable", error),
    );
  }

  /** One window of legs → drawn once, with bridge legs where a train crosses between datasets. */
  /** Each route's two cross-border station groups, or null when either end is only one country's. */
  const endpointGroups = new Map<number, [number, number] | null>();
  async function applyCrossBorder(next: typeof win): Promise<typeof win> {
    const layer = crossBorder;
    if (!layer) {
      hiddenLegs = [];
      linkedEnds = null;
      windowLinks = [];
      return next;
    }
    const dayKeys = new Set<string>([utcDay(next.to)]);
    for (let t = next.from; t <= next.to; t += 86_400) dayKeys.add(utcDay(t));
    const days = (await Promise.all([...dayKeys].map((day) => layer.day(day)))).filter(
      (day): day is NonNullable<typeof day> => day !== null,
    );
    // Duplicates need two datasets on the map; bridges and links need only the first journey's
    // (a train leaving Germany is followed before Switzerland is in view).
    const { kept, hidden } = next.datasets.length < 2 ? { kept: next.legs, hidden: [] } : dedupe(
      next.legs,
      (leg) => {
        // Memoized per route: the lookup builds strings, and this runs for every leg in the window.
        const key = leg.dataset * 0x10000 + leg.route_id;
        const cached = endpointGroups.get(key);
        if (cached !== undefined) return cached ?? undefined;
        const view = views[leg.dataset];
        if (!view) return undefined;
        const pair = view.routePairs[String(leg.route_id)];
        const a = pair && layer.stationGroup(leg.dataset, pair[0]);
        const b = pair && layer.stationGroup(leg.dataset, pair[1]);
        const ends: [number, number] | null = a === undefined || b === undefined ? null : [a, b];
        endpointGroups.set(key, ends);
        return ends ?? undefined;
      },
      (dataset) => layer.rank(dataset),
      layer.manifest.dedup_window_s,
    );
    const inWindow = (dataset: number) => next.datasets.includes(dataset) && views[dataset] !== undefined;
    const bridges = layer.bridgeLegs(days, next.from, next.to, inWindow);
    hiddenLegs = hidden;
    linkedEnds = layer.linkedEnds(days, (a, b) => inWindow(a) && inWindow(b));
    windowLinks = days.flatMap(({ day, links }) => links.map((link) => ({ day, link })));
    const legs = bridges.length > 0 ? mergeByDeparture(kept, bridges.sort((a, b) => a.t_dep - b.t_dep)) : kept;
    return { ...next, legs };
  }

  /** The link continuing (or continued by) a journey on its own departure day. */
  const linkFor = (
    journey: JourneySearchResult,
    side: "from" | "to",
  ): { day: string; link: Link } | undefined => {
    const id = datasets[journey.dataset]!.id;
    const day = utcDay(journey.start);
    return windowLinks.find(
      (entry) => entry.day === day && entry.link[side][0] === id && entry.link[side][1] === journey.journeyId,
    );
  };

  /** Spectating crosses the border: the camera moves on to the next country's journey. */
  async function followLink({ day, link }: { day: string; link: Link }): Promise<void> {
    const dataset = datasets.findIndex((info) => info.id === link.to[0]);
    if (dataset < 0) return;
    const generation = spectateGeneration;
    const response = await ask(worker, {
      kind: "journey",
      dataset,
      journeyId: link.to[1],
      simTime: Date.parse(`${day}T12:00:00Z`) / 1000,
    });
    if (generation !== spectateGeneration) return;
    if (response.kind === "journey-result" && response.result) {
      await watchJourney(response.result, false);
    } else {
      selectedJourney = null;
      selectedJourneyTracks = [];
    }
  }

  /** "Continues in Switzerland as …" / "Continued from Germany …" for a spectated journey. */
  const crossBorderNote = (journey: JourneySearchResult): string => {
    const lines: string[] = [];
    const onward = linkFor(journey, "from");
    const incoming = linkFor(journey, "to");
    const name = (id: string) => datasets.find((info) => info.id === id)?.name ?? id;
    if (incoming) {
      lines.push(`Continued from ${name(incoming.link.from[0])} (${incoming.link.from_trip})`);
    }
    if (onward) {
      const bridged = onward.link.kind === "bridge" ? " · the border section is interpolated between the two sources" : "";
      lines.push(`Continues in ${name(onward.link.to[0])} as ${onward.link.to_trip}${bridged}`);
    }
    return lines.map((line) => `<div class="sub cross-border">${escapeHtml(line)}</div>`).join("");
  };

  /** Warm the worker's day-file cache; each dataset/day is asked for once per session. */
  const prefetched = new Set<string>();
  const prefetchDays = (days: string[]): void => {
    for (const index of wantedDatasets()) {
      const fresh = days.filter((day) => !prefetched.has(`${index}:${day}`) && day in manifests[index]!.days);
      if (fresh.length === 0) continue;
      for (const day of fresh) prefetched.add(`${index}:${day}`);
      tell(worker, { kind: "prefetch", dataset: index, days: fresh });
    }
  };
  /** Within two lookaheads of UTC midnight, the next day's files are about to be needed. */
  const prefetchNearMidnight = (time: number): void => {
    const nextMidnight = (Math.floor(time / 86_400) + 1) * 86_400;
    if (nextMidnight - time <= lookahead() * 2) prefetchDays([utcDay(nextMidnight)]);
  };

  async function refill(time: number): Promise<void> {
    // If another window is being fetched, wait for it and then decide whether it covered this
    // seek. Spectating must not silently lose its load because ordinary playback was fetching.
    while (refillInFlight) await refillInFlight;
    const wanted = wantedDatasets();
    if (windowCovers(time, wanted)) return;

    const request = (async () => {
      try {
        const response = await ask(worker, {
          kind: "window",
          simTime: time,
          lookahead: lookahead(),
          datasets: wanted,
        });
        if (response.kind === "window") {
          const { from, to, datasets: loaded, columns } = response;
          win = await applyCrossBorder({ from, to, datasets: loaded, legs: legsFromColumns(columns) });
          prefetchNearMidnight(time);
        }
      } catch (error) {
        console.error("window fetch failed", error);
      }
    })();
    refillInFlight = request;
    try {
      await request;
    } finally {
      if (refillInFlight === request) refillInFlight = null;
    }
  }

  /** A country in view whose facts do not reach this instant is missing coverage, not idle. */
  const coverageNotice = (time: number): string => {
    const day = utcDay(time);
    for (const index of visibleDatasets()) {
      const manifest = manifests[index]!;
      const info = datasets[index]!;
      if (manifest.source_cancelled_days?.includes(day)) {
        return `Most ${info.name} trains were cancelled on ${fmtDay(day)} · recorded by the source`;
      }
      const hour = new Date(Math.floor(time) * 1000).toISOString().slice(0, 13);
      if (manifest.source_gap_hours?.includes(hour)) {
        return `No ${info.name} data for ${hour.slice(11)}:00–${hour.slice(11)}:59 UTC on ${fmtDay(day)} · source gap`;
      }
      if (day in manifest.days) continue;
      return manifest.start && manifest.end && day >= manifest.start && day <= manifest.end
        ? `No ${info.name} data for ${fmtDay(day)} · source gap`
        : `No ${info.name} data for ${fmtDay(day)} · covered ${fmtDay(manifest.start)} → ${fmtDay(manifest.end)}`;
    }
    return "";
  };

  setProgress(82, "Fetching the first train window…");
  refreshStaticLayers();
  if (sharedLink?.train) {
    await openTrain(sharedLink.train, sharedLink.time ?? null);
    onFollowedTrain(true);
  }
  await refill(clock.simTime);
  setProgress(100, "Ready");
  topbar.classList.remove("hidden");
  loading.classList.add("done");

  const scheduleFrame = (callback: FrameRequestCallback) => {
    if (e2eMode) window.setTimeout(() => requestAnimationFrame(callback), 5_000);
    else requestAnimationFrame(callback);
  };

  /**
   * The window's legs that pass the filters. Kept until the window, a filter or the selection
   * changes: re-filtering ~100K legs every frame cost time and a fresh array of garbage, and a
   * stable array lets positioned() keep its journey index.
   */
  let relevantCache: { legs: Leg[]; source: Leg[]; hidden: Leg[]; signature: string } | null = null;
  const relevantLegsFor = (selected: JourneyRef | null): Leg[] => {
    const signature = [
      [...enabledDatasets].join(","),
      [...enabledGroups].join(","),
      selected ? `${selected.dataset}:${selected.journeyId}` : "",
      views.filter((view) => view !== undefined).length,
    ].join("|");
    const cached = relevantCache;
    if (cached && cached.source === win.legs && cached.hidden === hiddenLegs && cached.signature === signature) {
      return cached.legs;
    }
    // Resolve the filters once per (dataset, type) rather than once per leg.
    const allowed = datasets.map(({ index }) => {
      const types = new Uint8Array(256);
      if (enabledDatasets.has(index)) for (let type = 0; type < 256; type++) types[type] = typeEnabled(index, type) ? 1 : 0;
      return types;
    });
    const legs = win.legs.filter(
      (leg) => allowed[leg.dataset]?.[leg.type] === 1 || isJourney(leg, selected),
    );
    // A leg drawn by a stronger dataset is hidden, except on the train being spectated.
    if (selected) for (const leg of hiddenLegs) if (isJourney(leg, selected)) legs.push(leg);
    relevantCache = { legs, source: win.legs, hidden: hiddenLegs, signature };
    return legs;
  };

  function frame(): void {
    const time = clock.tick();
    if (time > tMax) clock.seek(tMin);
    for (const index of visibleDatasets()) {
      if (!viewLoads.has(index)) void ensureView(index);
    }
    refreshStaticLayers();
    if (!windowCovers(time, wantedDatasets())) void refill(time);

    onFollowedTrain();
    const selected = selectedRef();
    const relevantLegs = relevantLegsFor(selected);
    // Average the route tangent across roughly six screen pixels. At national zoom this removes
    // noisy vertex-to-vertex heading changes; close up it converges to the precise local track.
    const bearingWindowM = Math.max(
      30,
      Math.min(8_000, metersPerPixel(map.getCenter().lat, map.getZoom()) * 6),
    );
    const { items, dropped } = positioned(relevantLegs, time, routesFor, bearingWindowM, linkedEnds);
    e2ePositionedTrains = items;
    const selectedItem = selected === null ? undefined : items.find((item) => isJourney(item.leg, selected));
    const selectedTrack = selectedItem && selectedItem.leg.route_id < BRIDGE_ROUTE_BASE
      ? trackPath(selectedItem.leg.dataset, selectedItem.leg.route_id)
      : undefined;
    const stationBoardTracks = highlightedStationRoutes
      ? highlightedStationRoutes.routeIds
          .map((routeId) => trackPath(highlightedStationRoutes!.dataset, routeId))
          .filter((route): route is TrackPath => route !== undefined)
      : [];
    const highlightedTracks = stationBoardTracks.length > 0
      ? stationBoardTracks
      : selectedJourneyTracks.length > 0
        ? selectedJourneyTracks
        : selectedTrack
          ? [selectedTrack]
          : [];
    const selectedTrackLayer = new PathLayer<TrackPath>({
      id: "selected-train-track",
      data: highlightedTracks,
      getPath: (route) => route.path,
      getColor: [229, 72, 77, 235],
      getWidth: 4,
      widthUnits: "pixels",
      widthMinPixels: 3,
      capRounded: true,
      jointRounded: true,
      pickable: false,
    });
    const trainIcons = trainsLayer(
      items,
      time,
      typeColor,
      colorMode,
      selected,
      map.getBearing(),
      map.getZoom(),
      (item) => void spectatePositionedTrain(item),
    );
    overlay.setProps({
      // Browser tests validate selected route IDs but omit the highlight layer so software WebGL
      // can keep up in CI.
      layers: [
        e2eMode ? null : selectedTrackLayer,
        layerVisible.trains ? trainIcons : null,
      ],
    });

    if (selectedJourney) {
      // Keep the camera locked to the interpolated position. Repeated easeTo calls restart an
      // animation and visibly hitch at 8×; a direct per-frame center update stays continuous.
      if (selectedItem) map.setCenter(selectedItem.pos);
      const onward = linkFor(selectedJourney, "from");
      if (onward && time >= onward.link.at) {
        if (!followInFlight) {
          followInFlight = true;
          void followLink(onward).finally(() => {
            followInFlight = false;
          });
        }
      } else if (time > Math.max(selectedJourney.end, onward?.link.at ?? 0) + 60) {
        selectedJourney = null;
        selectedJourneyTracks = [];
      }
    }

    const focus = focusDataset();
    const zone = focus.timezone.split("/").at(-1)!.replaceAll("_", " ");
    // Every write below is skipped when unchanged: a DOM write per frame dirties style and layout.
    setText(hudDateElement, `${fmtHudDate(time, focus.timezone)} · ${zone}`);
    setText(timeElement, fmtHudTime(time, focus.timezone));
    const iso = new Date(Math.floor(time) * 1000).toISOString();
    if (timeElement.dateTime !== iso) timeElement.dateTime = iso;
    setClass(playIcon, "hidden", !clock.paused);
    setClass(pauseIcon, "hidden", clock.paused);
    setText(playbackLabel, clock.paused ? "Resume playback" : "Pause playback");
    for (const { speed, button } of speedButtons) {
      const active = speed === clock.speed;
      setClass(button, "on", active);
      if (button.getAttribute("aria-pressed") !== String(active)) button.setAttribute("aria-pressed", String(active));
    }
    setText(countElement, items.length.toLocaleString("en-GB"));
    const countTitle = dropped ? `${dropped} trains could not be placed on a route` : "";
    if (countElement.title !== countTitle) countElement.title = countTitle;
    // The count covers the countries whose trains are loaded, whether or not the train layer is drawn.
    const counted = win.datasets.filter((index) => enabledDatasets.has(index));
    setText(
      activityScope,
      multiCountry
        ? counted.map((index) => datasets[index]!.country).join(" · ") || "No country in view"
        : datasets[0]!.name,
    );
    // A window still loading would draw as an empty map; that is latency, not a count.
    const loaded = time >= win.from && time <= win.to && wantedDatasets().every((index) => win.datasets.includes(index));
    if (loaded) {
      activity.record(time, items.length, `${counted.join(",")}|${[...enabledGroups].sort().join(",")}`, focus.timezone);
    }
    const notice = coverageNotice(time);
    setText(coverageElement, notice);
    setClass(coverageElement, "hidden", notice === "");
    scheduleFrame(frame);
  }
  requestAnimationFrame(frame);
}

main().catch((error: unknown) => {
  console.error(error);
  const loadingLabel = document.getElementById("loading-label");
  if (loadingLabel) loadingLabel.textContent = "Could not start";
  const errorElement = document.getElementById("error");
  if (errorElement) {
    errorElement.textContent = error instanceof Error ? error.message : String(error);
    errorElement.classList.remove("hidden");
  }
});
