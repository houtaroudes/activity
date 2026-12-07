// Checks log.jsonl before the workflow commits it: one line per date, no day
// missing from the run of dates, every field a line promises, and a newest total
// that the API series agrees with. The workflow runs it between writing and
// committing, so a bad line never reaches the branch the graph reads from.
//
// A total that falls is not a fault on its own: the yearly total is a rolling
// window, so it drops when the days leaving the window carry more than the days
// entering it. Those are printed as notes. A line is only refused when the API
// says its total should be different, which is bad data rather than a quirk of
// the window.
//
// The newest line is the one the API can confirm, because the endpoint reports
// the window that ends today. A line written earlier the same day can be short by
// the contributions that arrived since, so today's own count is the allowance.
// A carried-forward line for an outage is skipped instead: it repeats the last
// reading rather than claiming a fresh one, so there is nothing to compare.
//
// Run it by hand with `node scripts/check-log.mjs`, or name another file:
// `node scripts/check-log.mjs path/to/log.jsonl`.

import { readFile } from "node:fs/promises";

const USER = "houtaroudes";
const FILE = process.argv[2] ?? "log.jsonl";
const ENDPOINT = `https://github-contributions-api.jogruber.de/v4/${USER}?y=last`;

const DAY = 86400000;
const isDay = (value) => typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value);
const isCount = (value) => Number.isInteger(value) && value >= 0;

/** Move a YYYY-MM-DD date by whole days, staying in UTC like the dates around it. */
function shift(date, days) {
  const cursor = new Date(`${date}T00:00:00Z`);
  cursor.setUTCDate(cursor.getUTCDate() + days);
  return cursor.toISOString().slice(0, 10);
}

let text;
try {
  text = await readFile(FILE, "utf8");
} catch (error) {
  console.error(`${FILE} could not be read: ${error.message}`);
  process.exit(1);
}

// First line number that claimed each date, so the message can name both.
const seen = new Map();
const entries = [];
const problems = [];
const duplicates = [];
const falls = [];

text.split("\n").forEach((raw, index) => {
  const line = raw.trim();
  if (!line) return;

  const where = `line ${index + 1}`;
  let entry;
  try {
    entry = JSON.parse(line);
  } catch (error) {
    // A line that will not parse could be hiding any date, so it cannot be
    // skipped: the checks are only as good as the lines they can read.
    problems.push(`${where} is not JSON: ${error.message}`);
    return;
  }

  if (!isDay(entry.date)) {
    problems.push(`${where} has no YYYY-MM-DD date`);
    return;
  }

  if (seen.has(entry.date)) {
    duplicates.push(entry.date);
    problems.push(`${entry.date} is on line ${seen.get(entry.date)} and again on ${where}`);
    return;
  }

  seen.set(entry.date, index + 1);
  entries.push({ where, entry });

  const wrong = [];
  if (!isCount(entry.total)) wrong.push("total is not a whole number of contributions");
  if (!isCount(entry.activeDays)) wrong.push("activeDays is not a whole number of days");
  if (!isCount(entry.streak)) wrong.push("streak is not a whole number of days");
  if (entry.source !== "api" && entry.source !== "unavailable") {
    wrong.push(`source is ${JSON.stringify(entry.source)}, not "api" or "unavailable"`);
  }
  if (entry.source === "unavailable" && entry.carriedFrom === undefined) {
    wrong.push("source is unavailable but carriedFrom is missing");
  }
  if (entry.carriedFrom !== undefined && !isDay(entry.carriedFrom)) {
    wrong.push("carriedFrom is not a YYYY-MM-DD date");
  }
  if (entry.backfilled !== undefined && typeof entry.backfilled !== "boolean") {
    wrong.push("backfilled is not true or false");
  }
  if (wrong.length > 0) problems.push(`${where} ${entry.date} is malformed: ${wrong.join("; ")}`);
});

// Dates are checked in file order, so a gap and a line filed in the wrong place
// are both caught rather than one hiding the other.
for (let i = 1; i < entries.length; i += 1) {
  const before = entries[i - 1];
  const after = entries[i];
  const step =
    (Date.parse(`${after.entry.date}T00:00:00Z`) - Date.parse(`${before.entry.date}T00:00:00Z`)) / DAY;

  if (step <= 0) {
    problems.push(`${after.where} ${after.entry.date} comes after ${before.entry.date}, so the file is out of order`);
    continue;
  }

  if (step > 1) {
    const missing = [];
    for (let date = shift(before.entry.date, 1); date < after.entry.date; date = shift(date, 1)) {
      missing.push(date);
    }
    const named =
      missing.length > 5
        ? `${missing.slice(0, 5).join(", ")} and ${missing.length - 5} more`
        : missing.join(", ");
    problems.push(`${after.where} ${before.entry.date} to ${after.entry.date} skips ${named}`);
  }

  if (typeof before.entry.total !== "number" || typeof after.entry.total !== "number") continue;
  if (after.entry.total < before.entry.total) {
    falls.push(
      `${after.entry.date}: total fell from ${before.entry.total} to ${after.entry.total}, which the yearly window can do when the days leaving it carry more than the days entering it`,
    );
  }
}

// Attribution runs only when the file itself is sound, because a broken line
// cannot be compared with the series in any useful way.
let checked = false;
if (problems.length === 0 && entries.length > 0) {
  const newest = entries.at(-1);

  if (newest.entry.source === "unavailable") {
    console.log(
      `note: ${newest.entry.date} is a carried-forward line for an outage, not a reading, so its total was not checked against the API`,
    );
  } else {
    let series = null;
    try {
      const response = await fetch(ENDPOINT);
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      series = await response.json();
    } catch (error) {
      console.log(`note: the newest total was not checked against the API (${error.message})`);
    }

    const lastDay = series?.contributions?.at(-1)?.date;
    const expected = series?.total?.lastYear;

    if (series && newest.entry.date !== lastDay) {
      console.log(`note: ${newest.entry.date} is not the newest day the API reports (${lastDay}), so its total was not checked`);
    } else if (series && typeof expected === "number") {
      const arrived = series.contributions.find((day) => day.date === newest.entry.date)?.count ?? 0;
      if (newest.entry.total > expected || newest.entry.total < expected - arrived) {
        problems.push(
          `${newest.where} ${newest.entry.date}: total is ${newest.entry.total}, but the API reports ${expected} for the same window, and at most ${arrived} of that can have arrived since the line was written`,
        );
      } else {
        checked = true;
      }
    }
  }
}

if (problems.length > 0) {
  console.error(`${FILE} has ${problems.length} problem${problems.length === 1 ? "" : "s"}:`);
  for (const problem of problems) console.error(`  ${problem}`);
  console.error("");
  if (duplicates.length > 0) {
    console.error("One line per date: remove the extra line for that date, keeping the one");
    console.error("that came last.");
  }
  console.error("Fix the named line or day, then re-run this check before committing.");
  process.exit(1);
}

for (const note of falls) console.log(`note: ${note}`);
console.log(
  `${FILE}: ${seen.size} dates, one line each, no missing day${checked ? ", newest total matches the API" : ""}.`,
);
