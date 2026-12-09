export class ValidationError extends Error {}

const maxDepth = 64;

export function checkDepth(value: unknown, depth = 1): void {
  if (value === null || typeof value !== "object") return;
  if (depth > maxDepth) throw new ValidationError("JSON containers are nested too deeply");
  for (const child of Object.values(value)) checkDepth(child, depth + 1);
}

const leapDays = new Set([
  "1972-06-30",
  "1972-12-31",
  "1973-12-31",
  "1974-12-31",
  "1975-12-31",
  "1976-12-31",
  "1977-12-31",
  "1978-12-31",
  "1979-12-31",
  "1981-06-30",
  "1982-06-30",
  "1983-06-30",
  "1985-06-30",
  "1987-12-31",
  "1989-12-31",
  "1990-12-31",
  "1992-06-30",
  "1993-06-30",
  "1994-06-30",
  "1995-12-31",
  "1997-06-30",
  "1998-12-31",
  "2005-12-31",
  "2008-12-31",
  "2012-06-30",
  "2015-06-30",
  "2016-12-31",
]);

const timestamp =
  /^(\d{4})-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])[Tt]([01]\d|2[0-3]):([0-5]\d):([0-5]\d|60)(?:\.\d+)?([Zz]|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/;

export function isEventTime(value: unknown): value is string {
  if (typeof value !== "string" || Buffer.byteLength(value) > 35) return false;
  const match = timestamp.exec(value);
  if (!match) return false;
  const [, year, month, day, hour, minute, second, offset] = match;
  const date = year + "-" + month + "-" + day;
  if (!new Date(date + "T00:00:00Z").toISOString().startsWith(date)) return false;
  if (second !== "60") return true;
  const utc = new Date(
    date + "T" + hour + ":" + minute + ":59" + offset.toUpperCase(),
  ).toISOString();
  return utc.endsWith("T23:59:59.000Z") && leapDays.has(utc.slice(0, 10));
}
