/** The popular-replays list, seen from the browser. Every failure here is silent: it is garnish. */

import { parsePopularTrain, type PopularEntry, type PopularTrain } from "./replay";

const ENDPOINT = "/api/popular";
const REFRESH_MS = 5 * 60_000;

export interface FeaturedTrain extends PopularTrain {
  from: string;
  to: string;
  note: string;
}

/** Hand-picked long runs, so the list has something to offer before anyone has watched anything. */
export const FEATURED: FeaturedTrain[] = [
  {
    dataset: "it", trip: "FR 9584", start: 1781065260, line: "FR 9584", routeId: 6273,
    from: "Reggio Calabria", to: "Torino", note: "The length of Italy in 12 hours",
  },
  {
    dataset: "gb", trip: "202606106701943", start: 1781103540, line: "GR 1S23", routeId: 4323,
    from: "London Kings Cross", to: "Aberdeen", note: "The East Coast Main Line, end to end",
  },
  {
    dataset: "ch", trip: "ch:1:sjyid:100001:151-001", start: 1781081220, line: "EC", routeId: 72,
    from: "Basel", to: "Como", note: "Across the Alps",
  },
  {
    dataset: "at", trip: "RJX 865", start: 1781073749, line: "RJX 865", routeId: 2531,
    from: "Bregenz", to: "Vienna Airport", note: "Austria from west to east",
  },
  {
    dataset: "fi", trip: "S 56", start: 1781097081, line: "S 56", routeId: 244,
    from: "Oulu", to: "Helsinki", note: "Down through Finland by Pendolino",
  },
];

let cached: { at: number; trains: Promise<PopularEntry[]> } | null = null;

async function fetchPopular(): Promise<PopularEntry[]> {
  try {
    const response = await fetch(ENDPOINT);
    if (!response.ok) return [];
    const { trains } = (await response.json()) as { trains?: unknown };
    if (!Array.isArray(trains)) return [];
    return trains.flatMap((entry: unknown) => {
      const train = parsePopularTrain(entry);
      const views = Number((entry as { views?: unknown } | null)?.views);
      return train && views > 0 ? [{ ...train, views }] : [];
    });
  } catch {
    // Offline, or a plain Vite server that answers with the page itself.
    return [];
  }
}

/** This week's most-followed trains, most popular first; empty when the service is unavailable. */
export function loadPopular(): Promise<PopularEntry[]> {
  if (!cached || performance.now() - cached.at > REFRESH_MS) {
    cached = { at: performance.now(), trains: fetchPopular() };
  }
  return cached.trains;
}

/** Count one replay. The server decides whether it is new. */
export function recordReplay(train: PopularTrain): void {
  // Some Italian lines are long descriptions; the list falls back to the train number.
  const body = parsePopularTrain(train) ?? parsePopularTrain({ ...train, line: "" });
  if (!body) return;
  fetch(ENDPOINT, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    keepalive: true,
  }).catch(() => undefined);
}
