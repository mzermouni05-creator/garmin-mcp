import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { Env } from "./env";
import { garminGet, garminGetBytes, GarminError } from "./garmin";

// One entry per lap of an activity, for every kind of activity, with the running dynamics of that lap.
// get_activity only has splitSummaries, which lump laps together by type, so a whole run's averages
// mix warm-up, rest and fast reps.
//
// Garmin's splits endpoint (/activity-service/activity/{id}/splits) is tried first. It isn't among
// the Personal API's documented endpoints, so when Garmin refuses it the laps are read from the
// activity's original FIT file (/download-service/files/activity/{id}, a documented endpoint):
// the watch writes one lap message per lap with its own averages.
// Positions in the file are never read.

const SPLITS_OFF_KEY = "garmin:splits-unavailable";
const SPLITS_OFF_TTL_S = 30 * 86_400;
const FIT_EPOCH_S = 631_065_600; // 1989-12-31T00:00:00Z
const MAX_ZIP_BYTES = 40_000_000;

const UNITS = {
  duration: "s (timer time, pauses left out)",
  elapsedDuration: "s (wall-clock time)",
  distance: "m",
  averageSpeed: "m/s",
  averageHR: "bpm",
  maxHR: "bpm",
  averageRunCadence: "steps/min (both feet)",
  averageCadence: "device units: rpm for cycling, strokes/min for swimming and rowing",
  groundContactTime: "ms",
  verticalOscillation: "cm",
  verticalRatio: "%",
  strideLength: "cm (one step, as Garmin Connect shows it)",
  averagePower: "W",
  avgRespirationRate: "breaths/min",
};

export interface Lap {
  lapIndex: number;
  startTimeGMT?: string;
  duration?: number;
  elapsedDuration?: number;
  distance?: number;
  averageSpeed?: number;
  averageHR?: number;
  maxHR?: number;
  averageRunCadence?: number;
  averageCadence?: number;
  groundContactTime?: number;
  verticalOscillation?: number;
  verticalRatio?: number;
  strideLength?: number;
  averagePower?: number;
  avgRespirationRate?: number;
  /** active, rest, warmup, cooldown, recovery, interval or other, when the watch or Garmin says. */
  intensity?: string;
  /** What ended the lap (FIT file only): manual (lap button), distance, time, sessionEnd, … */
  trigger?: string;
}

export class FitError extends Error {}

const round = (n: number, digits = 0) => Math.round(n * 10 ** digits) / 10 ** digits;
const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
/** Drops undefined fields so each lap only lists what it has. */
function clean<T extends object>(o: T): T {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as T;
}

// ---- The original file: ZIP → FIT ----

const isFit = (b: Uint8Array, at = 0) =>
  b.length >= at + 12 && b[at + 8] === 0x2e && b[at + 9] === 0x46 && b[at + 10] === 0x49 && b[at + 11] === 0x54; // ".FIT"

async function inflateRaw(data: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([data]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/** The first .fit file inside Garmin's ZIP download (or the bytes themselves if they already are a FIT file). */
export async function fitFromDownload(bytes: Uint8Array): Promise<Uint8Array> {
  if (isFit(bytes)) return bytes;
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  // The central directory is found through the end-of-central-directory record at the very end.
  let eocd = -1;
  for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 22 - 0xffff); i--) {
    if (v.getUint32(i, true) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new FitError("Garmin's download is neither a ZIP nor a FIT file.");
  const entries = v.getUint16(eocd + 10, true);
  let p = v.getUint32(eocd + 16, true);
  for (let n = 0; n < entries && p + 46 <= bytes.length && v.getUint32(p, true) === 0x02014b50; n++) {
    const method = v.getUint16(p + 10, true);
    const size = v.getUint32(p + 20, true);
    const nameLength = v.getUint16(p + 28, true);
    const name = new TextDecoder().decode(bytes.subarray(p + 46, p + 46 + nameLength));
    const local = v.getUint32(p + 42, true);
    p += 46 + nameLength + v.getUint16(p + 30, true) + v.getUint16(p + 32, true);
    if (!/\.fit$/i.test(name)) continue;
    if (local + 30 > bytes.length || v.getUint32(local, true) !== 0x04034b50) throw new FitError("Garmin's ZIP download is damaged.");
    const start = local + 30 + v.getUint16(local + 26, true) + v.getUint16(local + 28, true);
    if (size === 0xffffffff || start + size > bytes.length) throw new FitError("Garmin's ZIP download is damaged or too large.");
    const data = bytes.subarray(start, start + size);
    if (method === 0) return data;
    if (method === 8) return inflateRaw(data);
    throw new FitError(`Garmin's ZIP uses an unknown compression (${method}).`);
  }
  throw new FitError("Garmin's ZIP download holds no .fit file.");
}

// ---- FIT: only lap, session and sport messages are decoded; everything else is skipped by size ----

const MESG = { SPORT: 12, SESSION: 18, LAP: 19 } as const;
// Element size per FIT base type (low 5 bits); only unsigned integers and enums are ever read.
const UNSIGNED: Record<number, { size: number; invalid: number }> = {
  0x00: { size: 1, invalid: 0xff }, // enum
  0x02: { size: 1, invalid: 0xff }, // uint8
  0x04: { size: 2, invalid: 0xffff }, // uint16
  0x06: { size: 4, invalid: 0xffffffff }, // uint32
  0x0a: { size: 1, invalid: 0 }, // uint8z
  0x0b: { size: 2, invalid: 0 }, // uint16z
  0x0c: { size: 4, invalid: 0 }, // uint32z
};
// Lap fields used, by FIT field number (Garmin FIT SDK profile, message 19).
const F = {
  START_TIME: 2, // s since 1989-12-31
  ELAPSED: 7, // ms
  TIMER: 8, // ms
  DISTANCE: 9, // cm
  SPEED: 13, // mm/s
  AVG_HR: 15,
  MAX_HR: 16,
  CADENCE: 17, // strides (one foot) per minute when running
  POWER: 19, // W
  INTENSITY: 23,
  TRIGGER: 24,
  SPORT: 25,
  VERTICAL_OSCILLATION: 77, // 0.1 mm
  STANCE_TIME: 79, // 0.1 ms
  FRACTIONAL_CADENCE: 80, // 1/128
  ENHANCED_SPEED: 110, // mm/s
  VERTICAL_RATIO: 118, // 0.01 %
  STEP_LENGTH: 120, // 0.1 mm
  ENHANCED_RESPIRATION: 136, // 0.01 breaths/min
  RESPIRATION: 147, // breaths/min
} as const;
const INTENSITY = ["active", "rest", "warmup", "cooldown", "recovery", "interval", "other"];
const TRIGGER = ["manual", "time", "distance", "positionStart", "positionLap", "positionWaypoint", "positionMarked", "sessionEnd", "fitnessEquipment"];
// Sports whose cadence Garmin counts per foot and Garmin Connect shows doubled, as steps per minute.
const STEP_SPORTS = new Set([1, 11, 17]); // running, walking, hiking

interface Definition {
  global: number;
  little: boolean;
  fields: { num: number; offset: number; size: number; base: number }[];
  size: number;
}
type Values = Record<number, number>;

function readUnsigned(v: DataView, at: number, size: number, base: number, little: boolean): number | undefined {
  const type = UNSIGNED[base & 0x1f];
  if (!type || size < type.size) return undefined;
  const x = type.size === 1 ? v.getUint8(at) : type.size === 2 ? v.getUint16(at, little) : v.getUint32(at, little);
  return x === type.invalid ? undefined : x;
}

/** Raw lap messages (field number → value) and the activity's sport, from a FIT file. Chained FIT files are read one after another. */
export function readFitLaps(fit: Uint8Array): { laps: Values[]; sport?: number } {
  const v = new DataView(fit.buffer, fit.byteOffset, fit.byteLength);
  const laps: Values[] = [];
  let sport: number | undefined;
  let pos = 0;
  try {
    while (pos + 12 <= fit.length && isFit(fit, pos)) {
      const headerSize = fit[pos]!;
      const dataSize = v.getUint32(pos + 4, true);
      let p = pos + headerSize;
      const end = dataSize > 0 && p + dataSize <= fit.length ? p + dataSize : fit.length - 2;
      const definitions: (Definition | undefined)[] = [];
      while (p < end) {
        const header = fit[p++]!;
        let local: number;
        if (header & 0x80) local = (header >> 5) & 0x03; // compressed-timestamp data message
        else if (header & 0x40) {
          // Definition message: reserved, architecture, global number, fields (+ developer fields).
          local = header & 0x0f;
          const little = fit[p + 1] === 0;
          const global = v.getUint16(p + 2, little);
          const count = fit[p + 4]!;
          p += 5;
          const fields: Definition["fields"] = [];
          let size = 0;
          for (let i = 0; i < count; i++, p += 3) {
            fields.push({ num: fit[p]!, offset: size, size: fit[p + 1]!, base: fit[p + 2]! });
            size += fit[p + 1]!;
          }
          if (header & 0x20) {
            const developerFields = fit[p++]!;
            for (let i = 0; i < developerFields; i++, p += 3) size += fit[p + 1]!;
          }
          definitions[local] = { global, little, fields, size };
          continue;
        } else local = header & 0x0f;
        const d = definitions[local];
        if (!d) throw new FitError("The FIT file has a record before its definition.");
        if (p + d.size > end) break; // file cut short: keep what was read
        if (d.global === MESG.LAP || d.global === MESG.SESSION || d.global === MESG.SPORT) {
          const values: Values = {};
          for (const f of d.fields) {
            const x = readUnsigned(v, p + f.offset, f.size, f.base, d.little);
            if (x !== undefined) values[f.num] = x;
          }
          if (d.global === MESG.LAP) laps.push(values);
          else if (sport === undefined) sport = values[d.global === MESG.SESSION ? 5 : 0];
        }
        p += d.size;
      }
      pos = end + 2; // CRC
    }
  } catch (err) {
    if (err instanceof FitError) throw err;
    if (!laps.length) throw new FitError("Could not read the activity's FIT file.");
  }
  if (pos === 0 && !laps.length) throw new FitError("Garmin's download is not a FIT file.");
  return { laps, sport };
}

const fitTime = (s: number) => new Date((s + FIT_EPOCH_S) * 1000).toISOString().slice(0, 19).replace("T", " ");
const scaled = (x: number | undefined, divisor: number, digits: number) => (x === undefined ? undefined : round(x / divisor, digits));

export function lapFromFit(x: Values, index: number, activitySport?: number): Lap {
  const sport = x[F.SPORT] ?? activitySport;
  const cadence = x[F.CADENCE] === undefined ? undefined : x[F.CADENCE] + (x[F.FRACTIONAL_CADENCE] ?? 0) / 128;
  const steps = sport !== undefined && STEP_SPORTS.has(sport);
  return clean({
    lapIndex: index + 1,
    startTimeGMT: x[F.START_TIME] === undefined ? undefined : fitTime(x[F.START_TIME]),
    duration: scaled(x[F.TIMER], 1000, 1),
    elapsedDuration: scaled(x[F.ELAPSED], 1000, 1),
    distance: scaled(x[F.DISTANCE], 100, 1),
    averageSpeed: scaled(x[F.ENHANCED_SPEED] ?? x[F.SPEED], 1000, 3),
    averageHR: x[F.AVG_HR],
    maxHR: x[F.MAX_HR],
    averageRunCadence: steps && cadence !== undefined ? round(cadence * 2, 1) : undefined,
    averageCadence: !steps && cadence !== undefined ? round(cadence, 1) : undefined,
    groundContactTime: scaled(x[F.STANCE_TIME], 10, 1),
    verticalOscillation: scaled(x[F.VERTICAL_OSCILLATION], 100, 2),
    verticalRatio: scaled(x[F.VERTICAL_RATIO], 100, 2),
    strideLength: scaled(x[F.STEP_LENGTH], 100, 1),
    averagePower: x[F.POWER],
    avgRespirationRate: x[F.ENHANCED_RESPIRATION] !== undefined ? round(x[F.ENHANCED_RESPIRATION] / 100, 1) : x[F.RESPIRATION],
    intensity: x[F.INTENSITY] === undefined ? undefined : INTENSITY[x[F.INTENSITY]],
    trigger: x[F.TRIGGER] === undefined ? undefined : TRIGGER[x[F.TRIGGER]],
  });
}

// ---- Garmin's splits endpoint ----

/** lapDTOs from /splits, reduced to the same fields as the FIT path. Undefined when there are none. */
export function lapsFromSplits(data: unknown): Lap[] | undefined {
  const dtos = (data as { lapDTOs?: unknown } | null)?.lapDTOs;
  if (!Array.isArray(dtos) || !dtos.length) return undefined;
  return dtos.map((raw, i) => {
    const d = (raw ?? {}) as Record<string, unknown>;
    const start = typeof d.startTimeGMT === "string" ? d.startTimeGMT.replace("T", " ").slice(0, 19) : undefined;
    return clean({
      lapIndex: num(d.lapIndex) ?? i + 1,
      startTimeGMT: start,
      duration: num(d.duration),
      elapsedDuration: num(d.elapsedDuration),
      distance: num(d.distance),
      averageSpeed: num(d.averageSpeed),
      averageHR: num(d.averageHR),
      maxHR: num(d.maxHR),
      averageRunCadence: num(d.averageRunCadence),
      groundContactTime: num(d.groundContactTime),
      verticalOscillation: num(d.verticalOscillation),
      verticalRatio: num(d.verticalRatio),
      strideLength: num(d.strideLength),
      averagePower: num(d.averagePower),
      avgRespirationRate: num(d.avgRespirationRate) ?? num(d.averageRespirationRate),
      intensity: typeof d.intensityType === "string" ? d.intensityType.toLowerCase() : undefined,
    });
  });
}

// ---- The tool ----

export async function getLaps(env: Env, activityId: string) {
  let splitsProblem: string | undefined;
  const splitsOff = await env.OAUTH_KV.get(SPLITS_OFF_KEY);
  if (!splitsOff) {
    try {
      const laps = lapsFromSplits(await garminGet(env, `/activity-service/activity/${activityId}/splits`));
      if (laps) return { activityId: Number(activityId), source: "Garmin splits endpoint", lapCount: laps.length, units: UNITS, laps };
      splitsProblem = "no laps";
    } catch (err) {
      splitsProblem = err instanceof GarminError ? `HTTP ${err.status}` : "unreadable reply";
    }
  }

  const download = await garminGetBytes(env, `/download-service/files/activity/${activityId}`, MAX_ZIP_BYTES);
  const { laps: raw, sport } = readFitLaps(await fitFromDownload(download));
  // Garmin refused splits for an activity it has: skip that request for a while.
  if (splitsProblem && splitsProblem !== "no laps") {
    await env.OAUTH_KV.put(SPLITS_OFF_KEY, splitsProblem, { expirationTtl: SPLITS_OFF_TTL_S });
  }
  const laps = raw.map((x, i) => lapFromFit(x, i, sport));
  return {
    activityId: Number(activityId),
    source: "original FIT file (the watch's own lap records)",
    note: `Garmin's splits endpoint ${splitsOff ? `was refused earlier (${splitsOff})` : `answered ${splitsProblem}`}, so the laps come from the file the watch recorded.`,
    lapCount: laps.length,
    units: UNITS,
    laps,
  };
}

export function registerLaps(server: McpServer, env: Env): void {
  server.registerTool(
    "get_activity_laps",
    {
      description:
        "Every single lap of one activity (from search_activities), one entry per lap in order: start time, duration, distance, speed, " +
        "heart rate, cadence, ground contact time, vertical oscillation, vertical ratio, stride length, power and respiration where recorded, " +
        "plus intensity (warm-up, active, rest…) and what ended the lap. Works for all activities, outdoor and treadmill. Use it instead of " +
        "get_activity's whole-activity averages whenever the parts of a session differ, such as intervals, tempo blocks or progression runs. " +
        "Pace in min/km is 1000 / 60 / averageSpeed. On a treadmill the watch's own distance and speed may be off; time and dynamics are not.",
      inputSchema: { activityId: z.union([z.number().int().positive(), z.string().regex(/^\d+$/)]).describe("Activity ID from search_activities") },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async (args) => {
      try {
        return { content: [{ type: "text" as const, text: JSON.stringify(await getLaps(env, String(args.activityId)), null, 1) }] };
      } catch (err) {
        const text =
          err instanceof GarminError && err.status === 404
            ? "Garmin has no recorded file for this activity (a manually entered activity has none), so there are no laps to show."
            : err instanceof GarminError || err instanceof FitError
              ? err.message
              : "Unexpected error while reading the activity's laps.";
        return { content: [{ type: "text" as const, text }], isError: true };
      }
    },
  );
}
