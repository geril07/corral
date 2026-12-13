import { expect, test } from "vite-plus/test";
import { formatMessageTime, formatMessageTimeTooltip } from "./chat-timestamp.ts";

/** A local wall-clock time on the day `offset` days from today, so the day rule is what is tested. */
function localDay(offset: number, hour = 14, minute = 32): Date {
  const now = new Date();
  return new Date(now.getFullYear(), now.getMonth(), now.getDate() + offset, hour, minute);
}

function formatWith(date: Date, options: Intl.DateTimeFormatOptions): string {
  return new Intl.DateTimeFormat(undefined, options).format(date);
}

const TIME: Intl.DateTimeFormatOptions = { hour: "numeric", minute: "2-digit" };

test("a message from today shows only its time", () => {
  const at = localDay(0);
  expect(formatMessageTime(at.getTime(), Date.now())).toBe(formatWith(at, TIME));
});

test("a message from yesterday names the day and keeps its time", () => {
  const at = localDay(-1);
  expect(formatMessageTime(at.getTime(), Date.now())).toBe(`yesterday at ${formatWith(at, TIME)}`);
});

test("an older message shows its date and time, and another year adds the year", () => {
  const now = Date.now();
  const earlier = localDay(-8);
  expect(formatMessageTime(earlier.getTime(), now)).toBe(
    `${formatWith(earlier, { month: "numeric", day: "numeric" })} ${formatWith(earlier, TIME)}`,
  );

  const differentYear = new Date(new Date().getFullYear() - 1, 11, 9, 14, 32);
  expect(formatMessageTime(differentYear.getTime(), now)).toBe(
    `${formatWith(differentYear, { year: "numeric", month: "numeric", day: "numeric" })} ${formatWith(differentYear, TIME)}`,
  );
});

test("the tooltip carries the full date beside the time", () => {
  const at = localDay(0);
  const tooltip = formatMessageTimeTooltip(at.getTime());
  expect(tooltip).toContain(formatWith(at, { month: "long" }));
  expect(tooltip).toContain(String(at.getFullYear()));
  expect(tooltip).toContain(formatWith(at, TIME));
});
