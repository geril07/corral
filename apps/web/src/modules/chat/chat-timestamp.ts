/**
 * A message's clock, as T3 reads one (`timestampFormat.ts`): the device's own zone and locale,
 * today's message showing only the time, yesterday's naming the day, an earlier one adding its
 * short date and a message from another year adding the year. `now` is an argument so the day
 * boundary is testable instead of read from a clock the caller cannot move.
 */
export function formatMessageTime(epochMs: number, now: number = Date.now()): string {
  const date = new Date(epochMs);
  const time = timeFormat().format(date);
  const dayDiff = calendarDay(now) - calendarDay(epochMs);
  if (dayDiff <= 0) return time;
  if (dayDiff === 1) return `yesterday at ${time}`;
  const sameYear = new Date(now).getFullYear() === date.getFullYear();
  return `${(sameYear ? shortDateFormat() : shortDateWithYearFormat()).format(date)} ${time}`;
}

/**
 * The hover tooltip's words: the time and the full date, never only the short form the row shows.
 * A time nobody recorded has no tooltip, so callers pass a marker they actually have.
 */
export function formatMessageTimeTooltip(epochMs: number): string {
  return fullFormat().format(new Date(epochMs));
}

/** A local calendar day as a whole-day index, so a DST shift does not read as a day. */
function calendarDay(epochMs: number): number {
  const date = new Date(epochMs);
  return Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / 86_400_000;
}

/**
 * The formatters are built once per zone and locale: a transcript renders a clock on every
 * message, and `Intl.DateTimeFormat` construction is the expensive part of formatting.
 */
let time: Intl.DateTimeFormat | undefined;

function timeFormat(): Intl.DateTimeFormat {
  time ??= new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });
  return time;
}

let shortDate: Intl.DateTimeFormat | undefined;

function shortDateFormat(): Intl.DateTimeFormat {
  shortDate ??= new Intl.DateTimeFormat(undefined, { month: "numeric", day: "numeric" });
  return shortDate;
}

let shortDateWithYear: Intl.DateTimeFormat | undefined;

function shortDateWithYearFormat(): Intl.DateTimeFormat {
  shortDateWithYear ??= new Intl.DateTimeFormat(undefined, {
    year: "numeric",
    month: "numeric",
    day: "numeric",
  });
  return shortDateWithYear;
}

let full: Intl.DateTimeFormat | undefined;

function fullFormat(): Intl.DateTimeFormat {
  full ??= new Intl.DateTimeFormat(undefined, { dateStyle: "long", timeStyle: "short" });
  return full;
}
