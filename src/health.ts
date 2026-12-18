import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { Env } from "./env";

// Weight, calories and macros from Apple Health. MacroFactor and the scale's app write to Apple
// Health, and an iPhone Shortcut posts the last months to /health. Apple Health can't be read over
// the internet, so the phone has to push. Trend weight and expenditure are calculated here.
//
// The Shortcut can't sign in with GitHub, so /health has its own secret, HEALTH_KEY. It only lets
// the phone add data: nothing can be read back through /health.

const KV_KEY = "health:log";
const TIME_ZONE = "Europe/Stockholm";
const MIN_KEY_LENGTH = 16;
const MAX_BODY = 2_000_000;
const DEFAULT_DAYS = 28;
const DAY_MS = 86_400_000;

const NUTRIENTS = ["energy", "protein", "carbs", "fat"] as const;
type Nutrient = (typeof NUTRIENTS)[number];
const LIMITS = { weight: [30, 300], energy: [0, 60_000], protein: [0, 2000], carbs: [0, 3000], fat: [0, 2000] } as const;
const SWEDISH = { weight: "vikt", energy: "kalorier", protein: "protein", carbs: "kolhydrater", fat: "fett" } as const;

/** Weight by local time ("2026-12-18T07:12"), nutrients by day ("2026-12-18"). */
type Series = Record<string, number>;
export type Log = Record<"weight" | Nutrient, Series>;
interface Stored {
  updatedAt: string;
  log: Log;
}
const emptyLog = (): Log => ({ weight: {}, energy: {}, protein: {}, carbs: {}, fat: {} });

// ---- Receiving data from the phone ----

const reply = (status: number, text: string) =>
  new Response(text, { status, headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" } });

/** Compares hashes, so the time taken says nothing about how much of the key was right. */
async function sameKey(a: string, b: string): Promise<boolean> {
  const hash = async (s: string) => new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)));
  const [x, y] = await Promise.all([hash(a), hash(b)]);
  return x.reduce((diff, byte, i) => diff | (byte ^ y[i]!), 0) === 0;
}

const MONTHS = ["jan", "feb", "mar", "apr", "ma", "jun", "jul", "aug", "sep", "o", "nov", "dec"]; // "maj"/"may", "okt"/"oct"

/** "2026-12-18T07:12…", "2026-12-18 07:12" or "18 dec. 2026 kl. 07:12" → "2026-12-18T07:12". */
export function parseTime(s: string): string | undefined {
  let m = /^(\d{4})-(\d{2})-(\d{2})(?:[T ,]+(?:kl\.? ?)?(\d{1,2})[:.](\d{2}))?/.exec(s);
  let day: string | undefined = m ? `${m[1]}-${m[2]}-${m[3]}` : undefined;
  if (!m) {
    m = /^(\d{1,2}) ([a-zåäö]+)\.? (\d{4})(?:\D*?(\d{1,2})[:.](\d{2}))?/i.exec(s);
    const month = m ? MONTHS.findIndex((p) => m![2]!.toLowerCase().startsWith(p)) + 1 : 0;
    if (month) day = `${m![3]}-${String(month).padStart(2, "0")}-${m![1]!.padStart(2, "0")}`;
  }
  if (!day || Number.isNaN(Date.parse(day))) return undefined;
  return m![4] ? `${day}T${m![4]!.padStart(2, "0")}:${m![5]}` : day;
}

/** "91,7", "2 345,6" or "91.7 kg" → number. */
export function parseNumber(s: string): number {
  const m = /^(\d[\d\s\u00a0\u202f]*(?:[.,]\d+)?)\s*(?:[a-z]+)?$/i.exec(s);
  return m ? Number(m[1]!.replace(/[\s\u00a0\u202f]/g, "").replace(",", ".")) : NaN;
}

/**
 * One kind of data from the Shortcut: all dates, a line with only "|", then all values in the same
 * order. "date|value" lines work too. Values on the same day are added up, except weight.
 */
export function parseSeries(kind: keyof Log, text: string): { series: Series; error?: string } {
  const lines = text.split(/\r?\n/).map((l) => l.trim());
  const split = lines.indexOf("|");
  let pairs: [string, string][];
  if (split >= 0) {
    const dates = lines.slice(0, split).filter(Boolean);
    const values = lines.slice(split + 1).filter(Boolean);
    if (dates.length !== values.length) return { series: {}, error: `${dates.length} datum men ${values.length} värden` };
    pairs = dates.map((d, i) => [d, values[i]!]);
  } else {
    pairs = lines.filter(Boolean).map((l) => [l.split("|")[0]!.trim(), (l.split("|")[1] ?? "").trim()]);
  }

  const series: Series = {};
  const [min, max] = LIMITS[kind];
  for (const [d, v] of pairs) {
    const time = parseTime(d);
    const value = parseNumber(v);
    if (!time || !(value >= min && value <= max)) return { series: {}, error: `kunde inte tolka "${`${d} | ${v}`.slice(0, 60)}"` };
    if (kind === "weight") series[time] = Math.round(value * 100) / 100;
    else series[time.slice(0, 10)] = (series[time.slice(0, 10)] ?? 0) + value;
  }
  for (const t of Object.keys(series)) series[t] = Math.round(series[t]! * 10 ** (kind === "weight" ? 2 : 1)) / 10 ** (kind === "weight" ? 2 : 1);
  return { series };
}

/** The phone is right about the period it sent: anything deleted from Apple Health disappears here too. */
export function mergeSeries(old: Series, sent: Series): Series {
  const times = Object.keys(sent).sort();
  if (!times.length) return old;
  const kept = Object.entries(old).filter(([t]) => t < times[0]! || t > times.at(-1)!);
  return Object.fromEntries([...kept, ...Object.entries(sent)].sort(([a], [b]) => (a < b ? -1 : 1)));
}

const median = (a: number[]) => a.sort((x, y) => x - y)[Math.floor(a.length / 2)];

/** A phone set to kilojoules sends about 4.2 times too much. The macros give it away. */
function looksLikeKilojoules(log: Log): boolean {
  const ratios = Object.entries(log.energy).flatMap(([d, e]) => {
    const fromMacros = 4 * (log.protein[d] ?? 0) + 4 * (log.carbs[d] ?? 0) + 9 * (log.fat[d] ?? 0);
    return fromMacros > 400 ? [e / fromMacros] : [];
  });
  return ratios.length > 0 && median(ratios)! > 2.5;
}

const load = async (env: Env): Promise<Stored | null> => env.OAUTH_KV.get<Stored>(KV_KEY, "json");

/** POST /health with JSON {key, weight, energy, protein, carbs, fat}. Answers in Swedish: the owner reads it in Shortcuts. */
export async function receiveHealth(request: Request, env: Env): Promise<Response> {
  if (request.method !== "POST") return reply(405, "Fel: metoden måste vara POST.");
  const key = env.HEALTH_KEY?.trim() ?? "";
  if (key.length < MIN_KEY_LENGTH) return reply(503, `Fel: lägg in HEALTH_KEY i Cloudflare (minst ${MIN_KEY_LENGTH} tecken).`);

  if (Number(request.headers.get("Content-Length") ?? 0) > MAX_BODY) return reply(413, "Fel: för mycket data på en gång.");
  const body = await request.text();
  if (body.length > MAX_BODY) return reply(413, "Fel: för mycket data på en gång.");
  let json: Record<string, unknown>;
  try {
    json = JSON.parse(body) ?? {};
  } catch {
    return reply(400, "Fel: innehållet måste vara JSON.");
  }
  if (typeof json.key !== "string" || !(await sameKey(json.key.trim(), key))) {
    return reply(401, "Fel: nyckeln stämmer inte med HEALTH_KEY i Cloudflare.");
  }

  const sent = emptyLog();
  const problems: string[] = [];
  for (const kind of Object.keys(sent) as (keyof Log)[]) {
    const { series, error } = parseSeries(kind, typeof json[kind] === "string" ? (json[kind] as string) : "");
    sent[kind] = series;
    if (error) problems.push(`${SWEDISH[kind]}: ${error}`);
  }
  const kilojoules = looksLikeKilojoules(sent);
  if (kilojoules) for (const d of Object.keys(sent.energy)) sent.energy[d] = Math.round(sent.energy[d]! / 4.184);

  const counts = (Object.keys(sent) as (keyof Log)[]).map((k) => `${SWEDISH[k]} ${Object.keys(sent[k]).length}`).join(", ");
  if (problems.length) return reply(400, `Fel: ${problems.join("; ")}. Inget sparades.`);
  if (!Object.values(sent).some((s) => Object.keys(s).length)) {
    return reply(400, "Fel: genvägen hittade ingen data. Kontrollera att Genvägar får läsa vikt och näring i appen Hälsa.");
  }

  const old = (await load(env))?.log ?? emptyLog();
  const merged = emptyLog();
  for (const kind of Object.keys(merged) as (keyof Log)[]) merged[kind] = mergeSeries(old[kind], sent[kind]);
  // Storage allows a limited number of writes a day, so only write when something changed.
  const changed = JSON.stringify(merged) !== JSON.stringify(old);
  if (changed) await env.OAUTH_KV.put(KV_KEY, JSON.stringify({ updatedAt: new Date().toISOString(), log: merged } satisfies Stored));
  return reply(200, `OK: ${counts}.${kilojoules ? " Energin räknades om från kJ." : ""}${changed ? " Sparat." : " Inget nytt."}`);
}

// ---- Trend weight and expenditure ----

const KCAL_PER_KG = 7700;
const dayNumber = (d: string) => Date.parse(`${d}T00:00:00Z`) / DAY_MS;
const dayString = (n: number) => new Date(n * DAY_MS).toISOString().slice(0, 10);
const round = (n: number, d = 0) => Math.round(n * 10 ** d) / 10 ** d;

export interface Day {
  date: string;
  kcal?: number;
  protein?: number;
  carbs?: number;
  fat?: number;
  /** The first weigh-in of the day. */
  kg?: number;
  trendKg?: number;
  expenditure?: number;
  /** Today isn't over, so its calories don't count yet. */
  partial?: true;
  /** Calories were quick-added without macros, so protein, carbs and fat are too low this day. */
  macrosIncomplete?: true;
}

/** In the owner's log, days with full macros match their calories within 5% and days with a quick add are at least 11% off. */
const MACRO_GAP = 0.08;
const macrosIncomplete = (kcal: number, protein = 0, carbs = 0, fat = 0) =>
  kcal > 0 && Math.abs(kcal - (4 * protein + 4 * carbs + 9 * fat)) > MACRO_GAP * kcal;

/**
 * Follows two hidden numbers day by day: real weight and daily expenditure (a Kalman filter).
 * Each day the weight should move by (eaten − burned) / 7700 kg. When the scale keeps disagreeing,
 * expenditure is adjusted; a single odd weigh-in (salt, water) hardly moves it.
 */
export function analyse(log: Log, today: string): { days: Day[]; uncertainty?: number } {
  const firstWeighIn = new Map<string, number>();
  for (const t of Object.keys(log.weight).sort()) if (!firstWeighIn.has(t.slice(0, 10))) firstWeighIn.set(t.slice(0, 10), log.weight[t]!);
  const dates = [...firstWeighIn.keys(), ...Object.keys(log.energy)].sort();
  if (!dates.length) return { days: [] };

  const logged = (d: string) => (d !== today && (log.energy[d] ?? 0) > 0 ? log.energy[d] : undefined);
  let w = 0; // kg
  let e = 0; // kcal a day
  let pww = 0; // how unsure we are about w, about both together, and about e
  let pwe = 0;
  let pee = 0;
  let started = false;
  const days: Day[] = [];

  for (let n = dayNumber(dates[0]!); n <= dayNumber(dates.at(-1)!); n++) {
    const date = dayString(n);
    const kg = firstWeighIn.get(date);
    if (!started && kg !== undefined) {
      // First guess: people eat roughly what they burn. Very unsure (± 500 kcal) until the scale has spoken.
      const early = Object.keys(log.energy).filter((d) => logged(d) && dayNumber(d) >= n && dayNumber(d) < n + 14).map((d) => log.energy[d]!);
      [w, e, pww, pwe, pee, started] = [kg, early.length ? early.reduce((a, b) => a + b, 0) / early.length : 31 * kg, 0.6 ** 2, 0, 500 ** 2, true];
    } else if (started) {
      // Yesterday's food moves today's weight. A day without a log counts as balanced, but uncertain.
      const eaten = logged(dayString(n - 1));
      if (eaten !== undefined) {
        w += (eaten - e) / KCAL_PER_KG;
        pww += (-2 * pwe) / KCAL_PER_KG + pee / KCAL_PER_KG ** 2;
        pwe -= pee / KCAL_PER_KG;
      } else pww += (400 / KCAL_PER_KG) ** 2;
      pww += 0.05 ** 2;
      pee += 20 ** 2;
      if (kg !== undefined) {
        const s = pww + 0.7 ** 2;
        const [gw, ge, miss] = [pww / s, pwe / s, kg - w];
        w += gw * miss;
        e += ge * miss;
        pee -= ge * pwe;
        pwe -= gw * pwe;
        pww -= gw * pww;
      }
    }
    const kcal = log.energy[date];
    if (kcal === undefined && kg === undefined) continue;
    days.push({
      date,
      ...(kcal !== undefined ? { kcal: round(kcal) } : {}),
      ...(log.protein[date] !== undefined ? { protein: round(log.protein[date]!) } : {}),
      ...(log.carbs[date] !== undefined ? { carbs: round(log.carbs[date]!) } : {}),
      ...(log.fat[date] !== undefined ? { fat: round(log.fat[date]!) } : {}),
      ...(kg !== undefined ? { kg } : {}),
      ...(started ? { trendKg: round(w, 2), expenditure: round(e) } : {}),
      ...(date === today ? { partial: true as const } : {}),
      ...(kcal !== undefined && macrosIncomplete(kcal, log.protein[date], log.carbs[date], log.fat[date]) ? { macrosIncomplete: true as const } : {}),
    });
  }
  return { days, uncertainty: started ? round(Math.sqrt(pee)) : undefined };
}

// ---- Reading it from Claude ----

const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD");

export function registerHealth(server: McpServer, env: Env): void {
  server.registerTool(
    "get_weight_and_nutrition",
    {
      description:
        "The user's weigh-ins, calories and macros per day (from their scale and MacroFactor, via Apple Health), plus trend weight and " +
        "energy expenditure (total kcal burned per day) calculated by this server from intake and weight change. Use it for any question " +
        "about weight, eating, macros, calorie balance or expenditure. trendKg and expenditure are this server's own estimates, not " +
        "MacroFactor's figures, so say so when it matters. Days that are logged only in part pull expenditure down. " +
        "On days marked macrosIncomplete the user quick-added calories without macros (eating out): trust their kcal, but never use their " +
        "protein, carbs or fat. " +
        `Defaults to the last ${DEFAULT_DAYS} days.`,
      inputSchema: {
        startDate: date.optional().describe(`First day, inclusive (YYYY-MM-DD). Default: ${DEFAULT_DAYS} days up to endDate`),
        endDate: date.optional().describe("Last day, inclusive (YYYY-MM-DD). Default: today"),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async (args) => {
      const text = (t: string, isError = false) => ({ content: [{ type: "text" as const, text: t }], isError });
      try {
        const stored = await load(env);
        if (!stored) return text("Nothing received yet. The iPhone Shortcut has to run once first.", true);
        const today = new Intl.DateTimeFormat("sv-SE", { timeZone: TIME_ZONE }).format(new Date());
        const endDate = args.endDate ?? today;
        const startDate = args.startDate ?? dayString(dayNumber(endDate) - DEFAULT_DAYS + 1);
        if (endDate < startDate) return text("endDate must be on or after startDate.", true);

        const { days: all, uncertainty } = analyse(stored.log, today);
        const days = all.filter((d) => d.date >= startDate && d.date <= endDate);
        const complete = days.filter((d) => d.kcal && !d.partial);
        const withMacros = complete.filter((d) => !d.macrosIncomplete);
        const average = (k: "kcal" | "protein" | "carbs" | "fat", from: Day[]) =>
          from.length ? round(from.reduce((a, d) => a + (d[k] ?? 0), 0) / from.length) : undefined;
        const trend = days.filter((d) => d.trendKg !== undefined);
        const [first, last] = [trend[0], trend.at(-1)];
        const span = first && last ? dayNumber(last.date) - dayNumber(first.date) : 0;

        // Expenditure needs a few weeks of both food and weigh-ins before it means anything.
        const recent = all.filter((d) => dayNumber(d.date) > dayNumber(today) - 28);
        const loggedDays = recent.filter((d) => d.kcal && !d.partial).length;
        const weighIns = recent.filter((d) => d.kg !== undefined).length;
        const reliable = loggedDays >= 14 && weighIns >= 8;
        const now = all.filter((d) => d.expenditure !== undefined).at(-1);

        return text(
          JSON.stringify(
            {
              units: "kcal, grams, kg",
              today,
              lastNewDataReceived: stored.updatedAt,
              now: {
                trendKg: now?.trendKg,
                expenditure: reliable ? now?.expenditure : undefined,
                expenditureUncertainty: reliable ? uncertainty : undefined,
                note: reliable ? undefined : "Too little data in the last 28 days for a trustworthy expenditure (needs 14 logged days and 8 weigh-ins).",
                last28Days: { loggedDays, weighIns },
              },
              range: { startDate, endDate },
              averages: {
                completeLoggedDays: complete.length,
                kcal: average("kcal", complete),
                daysWithFullMacros: withMacros.length,
                protein: average("protein", withMacros),
                carbs: average("carbs", withMacros),
                fat: average("fat", withMacros),
                note:
                  "kcal is averaged over all complete logged days, protein/carbs/fat only over days with full macros, so they need not add up. " +
                  "Days marked macrosIncomplete have quick-added calories without macros (eating out): trust their kcal, ignore their protein, carbs and fat.",
              },
              trendChangeKg: first && last && span ? round(last.trendKg! - first.trendKg!, 2) : undefined,
              trendPerWeekKg: first && last && span >= 7 ? round(((last.trendKg! - first.trendKg!) / span) * 7, 2) : undefined,
              days: reliable ? days : days.map(({ expenditure: _, ...d }) => d),
            },
            null,
            1,
          ),
        );
      } catch {
        return text("Unexpected error while reading the health log.", true);
      }
    },
  );
}
