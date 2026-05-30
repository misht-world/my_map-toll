#!/usr/bin/env node
/**
 * Stream GeoJSONSeq from osmium → enriched GeoJSONSeq for tippecanoe.
 *
 * Input (stdin):  one GeoJSON Feature per line, properties = raw OSM tags,
 *                 plus osmium-injected `@id`, `@type`.
 * Output (stdout): one GeoJSON Feature per line with normalized properties:
 *                  osm_type, osm_id, toll_status, toll_reason,
 *                  chains_status, chains_reason.
 *
 * Features that produce `unknown` for BOTH layers are dropped.
 *
 * Counts are written to stderr on completion.
 *
 * Usage:
 *   npx tsx packages/tile-builder/src/normalize.ts < raw.geojsonseq > enriched.geojsonseq
 */

import { createInterface } from "node:readline";
import { stdin, stdout, stderr, exit } from "node:process";
import { interpretToll, interpretChains, interpretSeasonal } from "@mmt/interpreter";
import type { TileProperties } from "@mmt/model";

// opening_hours is heavy and may have CJS interop issues.
// For the MVP we don't need to actually parse the temporal conditions into
// an AST at build time — we only need to recognize their presence (which
// the interpreter already does by checking key names). So we use a no-op
// parseWhen that just marks the raw expression without importing the lib.
function parseWhen(expr: string): unknown {
  return { raw: expr };
}

interface InputFeature {
  type: "Feature";
  id?: string | number;
  geometry: unknown;
  properties: Record<string, string | number> & {
    "@id"?: string | number;
    "@type"?: string;
  };
}

const counters = {
  total: 0,
  emitted: 0,
  parseErrors: 0,
  toll: { explicit_yes: 0, explicit_no: 0, conditional: 0, ambiguous: 0, unknown: 0 },
  chains: { explicit: 0, conditional: 0, ambiguous: 0, unknown: 0 },
  seasonal: { winter_closure: 0, winter_only_road: 0, unknown: 0 },
};

// Highway classes that never carry cars — dropped before any tag analysis.
const NON_CAR_HIGHWAYS = new Set([
  "footway", "path", "pedestrian", "steps", "cycleway", "bridleway",
  "corridor", "platform", "via_ferrata", "elevator", "escalator",
  // Not-yet-built or decommissioned roads.
  "proposed", "construction", "planned", "abandoned", "disused",
]);

// [W, S, E, N] bboxes of countries where motorways require a vignette.
// A toll=yes road inside these bboxes means the driver must pay BOTH a
// vignette AND a separate point-to-point toll (e.g. Brenner / Arlberg /
// Karawanken tunnels in AT, Grand-Saint-Bernard in CH, etc.).
const VIGNETTE_BBOXES: [number, number, number, number][] = [
  [ 9.5, 46.3, 17.2, 49.0], // AT
  [ 5.9, 45.8, 10.5, 47.8], // CH
  [12.1, 48.5, 18.9, 51.1], // CZ
  [16.8, 47.7, 22.6, 49.6], // SK
  [16.1, 45.7, 22.9, 48.6], // HU
  [13.4, 45.4, 16.6, 46.9], // SI
  [22.4, 41.2, 28.6, 44.2], // BG
  [20.3, 43.6, 29.7, 48.3], // RO
  [26.6, 45.4, 30.1, 48.5], // MD
  [20.4, 40.9, 23.0, 42.4], // MK
];

/** Return a representative [lon, lat] from any GeoJSON geometry. */
function geomMidpoint(geom: unknown): [number, number] | null {
  const g = geom as { type?: string; coordinates?: unknown } | null;
  if (!g?.type) return null;
  if (g.type === "Point") return g.coordinates as [number, number];
  if (g.type === "LineString") {
    const c = g.coordinates as [number, number][];
    return c[Math.floor(c.length / 2)] ?? null;
  }
  if (g.type === "MultiLineString") {
    const flat = (g.coordinates as [number, number][][]).flat();
    return flat[Math.floor(flat.length / 2)] ?? null;
  }
  return null;
}

function inVignetteCountry(geom: unknown): boolean {
  const mid = geomMidpoint(geom);
  if (!mid) return false;
  return VIGNETTE_BBOXES.some(([w, s, e, n]) => mid[0] >= w && mid[0] <= e && mid[1] >= s && mid[1] <= n);
}

stderr.write("[normalize] starting…\n");

try {
  const rl = createInterface({ input: stdin, crlfDelay: Infinity });

  for await (const line of rl) {
    // GeoJSONSeq (RFC 8142) prefixes each record with ASCII Record
    // Separator 0x1E. Strip it (and any other whitespace) before parsing.
    const cleaned = line.replace(/^\x1e/, "").trim();
    if (!cleaned) continue;
    counters.total++;
    let feat: InputFeature;
    try {
      feat = JSON.parse(cleaned);
    } catch {
      counters.parseErrors++;
      continue;
    }

    const rawProps = feat.properties ?? {};

    // osmium export --add-unique-id=type_id puts the OSM id as Feature.id
    // in the format "w12345" (way) or "r12345" (relation).
    // Parse that into separate type + numeric id.
    let osmType: "way" | "relation" | "node" = "way";
    let osmId = 0;
    const featId = feat.id ?? rawProps["@id"];
    if (typeof featId === "string") {
      if (featId.startsWith("r")) {
        osmType = "relation";
        osmId = parseInt(featId.slice(1), 10) || 0;
      } else if (featId.startsWith("w")) {
        osmType = "way";
        osmId = parseInt(featId.slice(1), 10) || 0;
      } else if (featId.startsWith("n")) {
        osmType = "node";
        osmId = parseInt(featId.slice(1), 10) || 0;
      }
    } else if (typeof featId === "number") {
      osmId = featId;
    }

    const tags: Record<string, string> = {};
    for (const [k, v] of Object.entries(rawProps)) {
      if (k.startsWith("@")) continue;
      if (typeof v === "string") tags[k] = v;
      else if (typeof v === "number") tags[k] = String(v);
    }

    // Log first feature for debugging in CI
    if (counters.total === 1) {
      stderr.write(`[normalize] first feature id: ${JSON.stringify(feat.id)}\n`);
      stderr.write(`[normalize] first feature keys: ${JSON.stringify(Object.keys(rawProps))}\n`);
    }

    // Hard gate: must be a road (highway=*), a ferry (route=ferry),
    // a car-shuttle train/tunnel (route=shuttle_train / service=car_shuttle),
    // a low-emission zone polygon, or a toll-booth node.
    const isHighway    = typeof tags["highway"] === "string" && tags["highway"] !== "";
    const isFerry      = tags["route"] === "ferry";
    // Car-shuttle trains/tunnels (Eurotunnel, ROLA, Autozug, etc.)
    const isCarShuttle = tags["route"] === "shuttle_train"
                      || tags["service"] === "car_shuttle"
                      || tags["public_transport:type"] === "car_shuttle";
    // Accept both the canonical boundary= tag and the secondary
    // low_emission_zone=yes that some mappers use on its own.
    const isLEZ       = tags["boundary"] === "low_emission_zone"
                     || tags["low_emission_zone"] === "yes";
    // Toll booth / gantry — but skip non-toll structures and HGV-only ones.
    // Common patterns we exclude:
    //   surveillance=traffic        — traffic-enforcement camera, not a toll
    //   service=weigh_station       — truck weigh station, never for cars
    //   motorcar=no / motor_vehicle=no — explicitly excludes cars
    //   vehicle:type=hgv            — gantry dedicated to trucks
    //   hgv:toll=yes ONLY (no toll=yes or toll:motorcar=yes) — only trucks pay
    const isCarTollPoint =
         tags["surveillance"]  !== "traffic"
      && tags["service"]       !== "weigh_station"
      && tags["motorcar"]      !== "no"
      && tags["motor_vehicle"] !== "no"
      && tags["vehicle:type"]  !== "hgv"
      // If only HGV-toll markers are present, this is a truck-only gantry.
      // Cars passing under it are not tolled, so don't show on a car map.
      && !(
           (tags["toll:hgv"] === "yes" || tags["hgv:toll"] === "yes")
        && tags["toll"]          !== "yes"
        && tags["toll:motorcar"] !== "yes"
        && tags["toll:motor_vehicle"] !== "yes"
      );

    const isTollBooth = osmType === "node"
                     && isCarTollPoint
                     && (tags["barrier"] === "toll_booth"
                      || tags["highway"] === "toll_gantry");
    const isBorderControl = osmType === "node" && tags["barrier"] === "border_control";
    if (!isHighway && !isFerry && !isCarShuttle && !isLEZ && !isTollBooth && !isBorderControl) continue;

    // Toll booth nodes → emit immediately as a point feature and move on.
    if (isTollBooth) {
      const props: TileProperties = {
        osm_type: "node",
        osm_id: osmId,
        kind: "toll_point",
      };
      stdout.write(
        JSON.stringify({ type: "Feature", geometry: feat.geometry, properties: props }) + "\n",
      );
      counters.emitted++;
      continue;
    }

    // Border-control nodes → emit immediately as a point feature.
    if (isBorderControl) {
      const props: TileProperties = {
        osm_type: "node",
        osm_id: osmId,
        kind: "border_control",
        name: tags["name"] ?? "",
      };
      stdout.write(
        JSON.stringify({ type: "Feature", geometry: feat.geometry, properties: props }) + "\n",
      );
      counters.emitted++;
      continue;
    }

    // LEZ: emit as a polygon feature with a discriminator and bail out
    // before any toll/chains/ferry interpretation runs.
    if (isLEZ) {
      const lezProps: TileProperties = {
        osm_type: osmType,
        osm_id: osmId,
        kind: "lez",
        name: tags["name"] ?? "",
      };
      stdout.write(
        JSON.stringify({ type: "Feature", geometry: feat.geometry, properties: lezProps }) + "\n",
      );
      counters.emitted++;
      continue;
    }

    // Drop non-car highway classes outright (defined above the loop).
    if (isHighway && NON_CAR_HIGHWAYS.has(tags["highway"]!)) continue;

    // Drop roads with no public car access — private driveways, gated
    // roads, forestry/agricultural tracks, or unconditional "no cars"
    // tags. LEZ polygons are already handled above and skipped here.
    const accessVal = tags["access"];
    if (accessVal === "private"   || accessVal === "no"
     || accessVal === "forestry"  || accessVal === "agricultural") continue;
    // motor_vehicle=no / motorcar=no means cars cannot use this road —
    // doesn't belong on a car map regardless of toll/chain/seasonal tags.
    if (tags["motor_vehicle"] === "no" || tags["motor_vehicle"] === "agricultural"
     || tags["motorcar"]      === "no") continue;

    const toll     = interpretToll(tags, parseWhen);
    const chains   = interpretChains(tags, parseWhen);
    const seasonal = interpretSeasonal(tags);
    counters.toll[toll.status]++;
    counters.chains[chains.status]++;
    counters.seasonal[seasonal.status]++;

    // Ferry: require *positive confirmation* that the ferry carries cars.
    // route=ferry alone is not enough — many ferries are foot/bike-only
    // and OSM mappers don't always tag the negative case. We accept any
    // of: motor_vehicle=yes, motorcar=yes, motor_vehicle=designated,
    // motorcar=designated, or vehicle=yes (umbrella).
    const isFerryRoute = tags["route"] === "ferry";
    const allowsCars =
         tags["motor_vehicle"] === "yes" || tags["motor_vehicle"] === "designated"
      || tags["motorcar"]      === "yes" || tags["motorcar"]      === "designated"
      || tags["vehicle"]       === "yes" || tags["vehicle"]       === "designated";
    const carsBlocked  = tags["access"] === "no"
                      || tags["vehicle"] === "no"
                      || tags["motor_vehicle"] === "no"
                      || tags["motorcar"] === "no";
    const ferryOk = isFerryRoute && allowsCars && !carsBlocked;

    // Car shuttle: route=shuttle_train / service=car_shuttle etc.
    // The shuttle type itself already implies car transport, so we accept
    // it unless cars are *explicitly* blocked. Positive access tags are
    // preferred but not required (unlike plain ferries which are often
    // foot/bike-only and need explicit motorcar=yes to qualify).
    const carShuttleOk = isCarShuttle && !carsBlocked;

    // Ferries and car shuttles never belong in the toll or chains layers.
    const isSpecialRoute = isFerryRoute || isCarShuttle;
    const tollIncluded     = !isSpecialRoute && toll.status !== "unknown";
    const chainsIncluded   = !isCarShuttle && chains.status !== "unknown";
    const seasonalIncluded = !isSpecialRoute && seasonal.status !== "unknown";
    if (!tollIncluded && !chainsIncluded && !ferryOk && !carShuttleOk && !seasonalIncluded) continue;

    const outProps: TileProperties = {
      osm_type: osmType,
      osm_id: osmId,
      ...(tollIncluded && {
        toll_status: toll.status,
        toll_reason: toll.reason_code ?? "",
      }),
      ...(chainsIncluded && {
        chains_status: chains.status,
        chains_reason: chains.reason_code ?? "",
      }),
      ...(seasonalIncluded && {
        seasonal_status: seasonal.status,
        seasonal_reason: seasonal.reason_code ?? "",
        ...(seasonal.months && seasonal.months.length > 0 && {
          seasonal_months: seasonal.months.join(","),
        }),
      }),
      ...(ferryOk      && { ferry_car:   true }),
      ...(carShuttleOk && { car_shuttle: true }),
      // Flag toll roads that require payment ON TOP of a vignette.
      // Plain toll=yes on a vignette-country road usually just means "vignette
      // required" — that's not extra. We need a stronger signal:
      //   • tunnel=yes + toll=yes  → physical toll tunnel (Brenner, Arlberg,
      //                              Karawanken, Grand-Saint-Bernard, etc.)
      //   • toll:motorcar=yes      → explicit per-car charge (A13 Brenner section)
      //   • toll:motor_vehicle=yes → same, broader vehicle class
      ...(tollIncluded && toll.status === "explicit_yes"
        && inVignetteCountry(feat.geometry)
        && (  tags["tunnel"]              === "yes"
           || tags["toll:motorcar"]       === "yes"
           || tags["toll:motor_vehicle"]  === "yes"
           )
        && { toll_special: true }),
    };

    stdout.write(
      JSON.stringify({ type: "Feature", geometry: feat.geometry, properties: outProps }) + "\n",
    );
    counters.emitted++;

    // Progress every 100k features
    if (counters.total % 100_000 === 0) {
      stderr.write(`[normalize] processed ${counters.total}, emitted ${counters.emitted}\n`);
    }
  }
} catch (err) {
  stderr.write(`[normalize] FATAL ERROR: ${err}\n`);
  exit(1);
}

stderr.write(
  `[normalize] DONE total=${counters.total} emitted=${counters.emitted} parseErrors=${counters.parseErrors}\n` +
    `  toll: ${JSON.stringify(counters.toll)}\n` +
    `  chains: ${JSON.stringify(counters.chains)}\n` +
    `  seasonal: ${JSON.stringify(counters.seasonal)}\n`,
);

if (counters.emitted === 0 && counters.total > 0) {
  stderr.write("[normalize] WARNING: 0 features emitted out of " + counters.total + " — check tag interpretation\n");
}
