// Records contribution activity as one line per day in log.jsonl. Runs from a
// scheduled GitHub Actions workflow, see .github/workflows/daily.yml.
//
// A scheduled run is not guaranteed to happen, and when it does happen it can be
// hours late: no run was created at all for 2026-12-01. A run that writes only
// "today" leaves a hole behind it, and that hole stays in the file. So each run
// writes today and then fills every date between the newest line and today that
// has no line, from the per-day counts the API reports for the last year.
//
// Re-running is safe. A date already on file is kept as it is, today is replaced
// rather than appended, and a filled date is on file for the next run, so a
// second run in the same day adds nothing.
//
// Each line also records that day's own count, taken from the same per-day
// series. It is the one fact the API reports about a single day, so it is what
// scripts/check-log.mjs can revisit on every line rather than only the newest.

import { readFile, writeFile } from "node:fs/promises";

const USER = "houtaroudes";
const FILE = "log.jsonl";
const ENDPOINT = `https://github-contributions-api.jogruber.de/v4/${USER}?y=last`;

const today = new Date().toISOString().slice(0, 10);

/** Move a YYYY-MM-DD date by whole days, staying in UTC like the dates around it. */
function shift(date, days) {
  const cursor = new Date(`${date}T00:00:00Z`);
  cursor.setUTCDate(cursor.getUTCDate() + days);
  return cursor.toISOString().slice(0, 10);
}

/** Length of the run of active days ending on date. */
function streakEndingAt(counts, date) {
  let streak = 0;
  let cursor = date;
  while ((counts.get(cursor) ?? 0) > 0) {
    streak += 1;
    cursor = shift(cursor, -1);
  }
  return streak;
}

/** Today may simply be young, so an empty today does not break a streak that is alive. */
function currentStreak(counts) {
  const start = (counts.get(today) ?? 0) > 0 ? today : shift(today, -1);
  return streakEndingAt(counts, start);
}

async function readEntries() {
  try {
    const text = await readFile(FILE, "utf8");
    return text
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean);
  } catch {
    return [];
  }
}

/**
 * One entry per date, with the last line for a date winning. scripts/check-log.mjs
 * asks a person to resolve a duplicate the same way by hand.
 */
function entriesByDate(lines) {
  const entries = new Map();
  for (const line of lines) {
    let entry;
    try {
      entry = JSON.parse(line);
    } catch (error) {
      throw new Error(`${FILE} has a line that is not JSON (${error.message}). Fix it, then run this again.`);
    }
    if (typeof entry.date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(entry.date)) {
      throw new Error(`${FILE} has a line without a YYYY-MM-DD date: ${line}`);
    }
    entries.set(entry.date, entry);
  }
  return entries;
}

/**
 * What to record when the API could not answer: the last totals it did give,
 * tagged with the date they came from. Writing zeros instead would draw a
 * collapse in the graph that never happened. There is no count either, since
 * nothing was read that day.
 */
function carriedForward(entries) {
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const last = entries[i];
    if (typeof last.total !== "number") continue;
    return {
      date: today,
      total: last.total,
      activeDays: last.activeDays ?? 0,
      streak: last.streak ?? 0,
      source: "unavailable",
      carriedFrom: last.date,
    };
  }
  return { date: today, total: 0, activeDays: 0, streak: 0, source: "unavailable" };
}

/**
 * A line for a day no run recorded. The API still reports that day's own count,
 * so the streak is exact. The running totals advance from the line before it by
 * that count, because the API only reports the window ending today and the total
 * as it stood on a past day is no longer on offer.
 */
function backfilledEntry(date, previous, counts) {
  const count = counts.get(date) ?? 0;
  return {
    date,
    total: (typeof previous?.total === "number" ? previous.total : 0) + count,
    activeDays: (typeof previous?.activeDays === "number" ? previous.activeDays : 0) + (count > 0 ? 1 : 0),
    streak: streakEndingAt(counts, date),
    count,
    source: "api",
    backfilled: true,
  };
}

async function main() {
  const entries = entriesByDate(await readEntries());
  // Today is still collecting contributions, so its line is always written again.
  entries.delete(today);

  let data = null;
  let failure = null;
  try {
    const response = await fetch(ENDPOINT);
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    data = await response.json();
  } catch (error) {
    failure = error;
  }

  const counts = new Map();
  for (const day of data?.contributions ?? []) counts.set(day.date, day.count);

  const known = [...entries.keys()].sort();
  const start = known[0] ?? today;
  const out = [];
  const filled = [];
  const uncovered = [];
  let previous = null;

  for (let date = start; date < today; date = shift(date, 1)) {
    const onFile = entries.get(date);
    if (onFile) {
      out.push(onFile);
      previous = onFile;
      continue;
    }
    if (!counts.has(date)) {
      // Older than the window the API covers, so there is no count to advance from.
      uncovered.push(date);
      continue;
    }
    const entry = backfilledEntry(date, previous, counts);
    out.push(entry);
    previous = entry;
    filled.push(date);
  }

  let entry;
  if (failure) {
    entry = carriedForward(out);
    console.error(`Activity API unavailable: ${failure.message}`);
  } else {
    entry = {
      date: today,
      total: data.total?.lastYear ?? 0,
      activeDays: [...counts.values()].filter((count) => count > 0).length,
      streak: currentStreak(counts),
      count: counts.get(today) ?? 0,
      source: "api",
    };
  }
  out.push(entry);

  // A date after today only comes from a clock that was wrong somewhere. It is
  // kept rather than dropped, after today, because the file runs oldest first.
  for (const date of known.filter((date) => date > today)) out.push(entries.get(date));

  await writeFile(FILE, out.map((line) => JSON.stringify(line)).join("\n") + "\n");
  console.log(JSON.stringify(entry));
  if (filled.length > 0) {
    console.log(`Filled ${filled.length} missed ${filled.length === 1 ? "day" : "days"}: ${filled.join(", ")}`);
  }
  if (uncovered.length > 0) {
    console.error(`No counts for ${uncovered.join(", ")}, so no line was written for ${uncovered.length === 1 ? "that day" : "those days"}.`);
  }
}

await main();
