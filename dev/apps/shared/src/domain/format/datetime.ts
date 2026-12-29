import { monthFormat } from "./intl";

const twoDigits = (value: number) => String(value % 100).padStart(2, "0");

/**
 * An ISO-8601 timestamp for the UI, in the device time zone: `28/Dec/26 22:58`.
 * The day comes first and the hour is of 24 in every locale; the month is its
 * first three letters in `locale`, so no one takes it for the day.
 */
export function formatIsoDate(iso: string, locale: string): string {
  const parsed = Date.parse(iso);
  if (!Number.isFinite(parsed)) return iso;
  const date = new Date(parsed);
  const month = monthFormat(locale).format(date).slice(0, 3);
  const day = `${twoDigits(date.getDate())}/${month}/${twoDigits(date.getFullYear())}`;
  return `${day} ${twoDigits(date.getHours())}:${twoDigits(date.getMinutes())}`;
}
