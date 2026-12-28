/** The about page's only dynamic part: the source list, read from the catalog the map itself uses. */

import "@fontsource-variable/noto-sans";
import "./tokens.css";
import "./about.css";

import { CATALOG_URL } from "./config";
import { type Catalog, type CatalogEntry, EVIDENCE_LABEL } from "./types";

const fmtDay = (day: string): string => day.split("-").reverse().join("/");

const paragraph = (...content: Array<string | Node>): HTMLParagraphElement => {
  const element = document.createElement("p");
  element.append(...content);
  return element;
};

function sourceEntry(info: CatalogEntry): HTMLElement {
  const entry = document.createElement("div");
  entry.className = "source-entry";
  const name = document.createElement("h3");
  name.textContent = info.name;
  const licence = document.createElement("a");
  licence.href = info.license_url;
  licence.textContent = info.license;
  const coverage = info.coverage
    .map(({ start, end }) => (end ? `${fmtDay(start)} to ${fmtDay(end)}` : `from ${fmtDay(start)}, updated monthly`))
    .join("; ");
  const evidence = EVIDENCE_LABEL[info.time_semantics] ?? info.time_semantics;
  entry.append(name, paragraph(`Times: ${evidence} · ${coverage}`), paragraph(`${info.attribution} · `, licence));
  return entry;
}

async function showSources(): Promise<void> {
  const list = document.getElementById("sources-list")!;
  try {
    const response = await fetch(CATALOG_URL);
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const { datasets } = (await response.json()) as Catalog;
    list.replaceChildren(...Object.values(datasets).sort((a, b) => a.name.localeCompare(b.name)).map(sourceEntry));
  } catch (error) {
    console.warn("source list unavailable", error);
    list.replaceChildren(
      paragraph("The list could not be loaded. It is also on the map, under Map layers → Sources & licences."),
    );
  }
}
void showSources();
