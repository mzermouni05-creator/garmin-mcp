import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { Env } from "./env";

// Planned Runna workouts, read from Runna's calendar feed (an .ics file). Read-only.
// The feed address is the secret RUNNA_ICS_URL. Anyone who has it can read the whole feed, so it
// must never be committed to the repo, returned to Claude or written to the logs.
//
// The feed also holds completed runs with GPS positions and place names. Only events marked
// UPCOMING are used, and only the fields listed in PlannedWorkout are passed on.

const DEFAULT_DAYS = 14;
const TIMEOUT_MS = 15_000;
const DAY_MS = 86_400_000;

export interface PlannedWorkout {
  date: string;
  startTime?: string;
  title: string;
  type?: string;
  distanceKm?: number;
  estimatedTime?: string;
  details: string;
}

class RunnaError extends Error {}

function feedUrl(env: Env): URL {
  const raw = env.RUNNA_ICS_URL?.trim().replace(/^webcals?:\/\//i, "https://");
  if (!raw) throw new RunnaError("The RUNNA_ICS_URL secret is not set in Cloudflare.");
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new RunnaError("RUNNA_ICS_URL is not a valid address.");
  }
  if (url.protocol !== "https:" || !url.hostname.endsWith(".runna.com")) {
    throw new RunnaError("RUNNA_ICS_URL must be an https address on runna.com.");
  }
  return url;
}

const unescapeText = (s: string) => s.replace(/\\([\\;,nN])/g, (_, c: string) => (c === "n" || c === "N" ? "\n" : c));

/** Read the upcoming plan workouts out of an iCalendar file, oldest first. */
export function parsePlan(ics: string): PlannedWorkout[] {
  const workouts: PlannedWorkout[] = [];
  // Most of the feed is completed runs. Skipping them before parsing keeps CPU time low.
  for (const block of ics.split("BEGIN:VEVENT").slice(1)) {
    if (!block.includes("UID:UPCOMING")) continue;
    const event: Record<string, string> = {};
    const lines = block.split("END:VEVENT")[0]!.replace(/\r\n?/g, "\n").replace(/\n[ \t]/g, "").split("\n");
    for (const line of lines) {
      const m = /^([A-Z-]+)(?:;[^:]*)?:(.*)$/.exec(line);
      if (m) event[m[1]!] = m[2]!;
    }
    const workout = toWorkout(event);
    if (workout) workouts.push(workout);
  }
  const key = (w: PlannedWorkout) => w.date + (w.startTime ?? "");
  return workouts.sort((a, b) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0));
}

function toWorkout(event: Record<string, string>): PlannedWorkout | undefined {
  if (!event.UID?.startsWith("UPCOMING")) return undefined;
  const start = /^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2}))?/.exec(event.DTSTART ?? "");
  if (!start) return undefined;

  // Description: "Tempo • 8km • 35m - 45m", a blank line, the steps, then a link to the app.
  const description = unescapeText(event.DESCRIPTION ?? "")
    .split("\n")
    .filter((l) => !/https?:\/\//.test(l))
    .join("\n")
    .trim();
  const [overview = "", ...steps] = description.split("\n");
  const parts = overview.split("•").map((p) => p.trim());
  const hasOverview = parts.length > 1;
  const km = parts.map((p) => /^(\d+(?:\.\d+)?) ?km$/i.exec(p)?.[1]).find(Boolean);
  const time = parts.find((p) => /^\d+(h|m)/.test(p) && !/km$/i.test(p));

  return {
    date: `${start[1]}-${start[2]}-${start[3]}`,
    ...(start[4] ? { startTime: `${start[4]}:${start[5]}` } : {}),
    title: unescapeText(event.SUMMARY ?? "")
      .replace(/^[^\p{L}\p{N}]+/u, "")
      .trim(),
    ...(hasOverview && parts[0] ? { type: parts[0] } : {}),
    ...(km ? { distanceKm: Number(km) } : {}),
    ...(time ? { estimatedTime: time } : {}),
    details: (hasOverview ? steps.join("\n") : description).trim(),
  };
}

/** Today's date where the plan's owner is (the feed says which time zone). */
function today(ics: string): string {
  const timeZone = /^X-USER-TIMEZONE:(\S+)/m.exec(ics)?.[1] ?? "UTC";
  try {
    return new Intl.DateTimeFormat("sv-SE", { timeZone }).format(new Date());
  } catch {
    return new Date().toISOString().slice(0, 10);
  }
}

const addDays = (d: string, n: number) => new Date(Date.parse(`${d}T00:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);

async function getPlan(env: Env, args: { startDate?: string; endDate?: string }) {
  let res: Response;
  try {
    res = await fetch(feedUrl(env), { redirect: "manual", signal: AbortSignal.timeout(TIMEOUT_MS) });
  } catch (err) {
    if (err instanceof RunnaError) throw err;
    throw new RunnaError("Could not reach Runna's calendar feed. Try again in a moment.");
  }
  if (!res.ok) {
    throw new RunnaError(`Runna's calendar feed answered ${res.status}. If calendar syncing was turned off in Runna, the address may have changed.`);
  }
  const ics = await res.text();
  if (!ics.includes("BEGIN:VCALENDAR")) throw new RunnaError("Runna's calendar feed did not return a calendar.");

  const now = today(ics);
  const startDate = args.startDate ?? now;
  const endDate = args.endDate ?? addDays(startDate, DEFAULT_DAYS - 1);
  if (endDate < startDate) throw new RunnaError("endDate must be on or after startDate.");

  const all = parsePlan(ics);
  const left = all.filter((w) => w.date >= now);
  const workouts = all.filter((w) => w.date >= startDate && w.date <= endDate);
  return {
    today: now,
    feedUpdated: res.headers.get("Last-Modified") ?? undefined,
    range: { startDate, endDate },
    totalKm: Math.round(workouts.reduce((sum, w) => sum + (w.distanceKm ?? 0), 0) * 10) / 10,
    workouts,
    plan: {
      workoutsLeft: left.length,
      lastDate: left.at(-1)?.date,
      races: left.filter((w) => w.type === "Race").map((w) => ({ date: w.date, title: w.title, details: w.details })),
    },
  };
}

const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD");

export function registerRunna(server: McpServer, env: Env): void {
  server.registerTool(
    "get_runna_plan",
    {
      description:
        "Planned (upcoming) running workouts from the user's Runna training plan: date, type, distance, estimated time, and the full steps " +
        "with intervals, rest and pace targets, plus how much of the plan is left and the goal race. Use for questions about the next run, " +
        `this week's training or the plan ahead. Defaults to the next ${DEFAULT_DAYS} days. Completed runs are not included: use search_activities.`,
      inputSchema: {
        startDate: date.optional().describe("First day, inclusive (YYYY-MM-DD). Default: today"),
        endDate: date.optional().describe(`Last day, inclusive (YYYY-MM-DD). Default: ${DEFAULT_DAYS} days including the first. Any length is fine.`),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async (args) => {
      try {
        return { content: [{ type: "text" as const, text: JSON.stringify(await getPlan(env, args), null, 1) }] };
      } catch (err) {
        const text = err instanceof RunnaError ? err.message : "Unexpected error while reading the Runna plan.";
        return { content: [{ type: "text" as const, text }], isError: true };
      }
    },
  );
}
