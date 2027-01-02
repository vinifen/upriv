import { monthFormat } from "./intl";

/** How an hour is written: of 24 (`22:58`), or of 12 with AM and PM (`10:58 PM`). The default first. */
export const TIME_FORMATS = ["24h", "12h"] as const;
export type TimeFormat = (typeof TIME_FORMATS)[number];

/** What a date starts with. The default first. */
export const DATE_ORDERS = ["day", "month", "year"] as const;
export type DateOrder = (typeof DATE_ORDERS)[number];

/**
 * How the UI writes a date: the language its month is in, and the two choices
 * of App settings. What Upriv keeps (logs, records, file names) never
 * goes through it.
 */
export interface DateFormat {
  locale: string;
  timeFormat: TimeFormat;
  dateOrder: DateOrder;
}

const twoDigits = (value: number) => String(value).padStart(2, "0");

const monthInWords = (date: Date, locale: string) => monthFormat(locale).format(date).slice(0, 3);
const monthInNumbers = (date: Date) => twoDigits(date.getMonth() + 1);

function dayText(date: Date, format: DateFormat, monthText: typeof monthInWords): string {
  const day = twoDigits(date.getDate());
  const month = monthText(date, format.locale);
  const year = String(date.getFullYear());
  const parts = { day: [day, month, year], month: [month, day, year], year: [year, month, day] };
  return parts[format.dateOrder].join("/");
}

function hourText(date: Date, { timeFormat }: DateFormat): string {
  const hours = date.getHours();
  const minutes = twoDigits(date.getMinutes());
  if (timeFormat === "24h") return `${twoDigits(hours)}:${minutes}`;
  return `${hours % 12 || 12}:${minutes} ${hours < 12 ? "AM" : "PM"}`;
}

function dateText(iso: string, format: DateFormat, monthText: typeof monthInWords): string {
  const parsed = Date.parse(iso);
  if (!Number.isFinite(parsed)) return iso;
  const date = new Date(parsed);
  return `${dayText(date, format, monthText)} ${hourText(date, format)}`;
}

/**
 * An ISO-8601 timestamp for the UI, in the device time zone: `28/Dec/2026
 * 22:58`. The month is its first three letters in the UI language, so no one
 * takes it for the day.
 */
export function formatIsoDate(iso: string, format: DateFormat): string {
  return dateText(iso, format, monthInWords);
}

/** The same date in numbers alone (`28/12/2026 22:58`), for a line with little room. */
export function formatIsoDateInNumbers(iso: string, format: DateFormat): string {
  return dateText(iso, format, monthInNumbers);
}

/** What a date and an hour look like in `format`, each on its own: App settings show it beside each choice. */
export function dateFormatSample(format: DateFormat): { date: string; hour: string } {
  const sample = new Date(2026, 11, 28, 22, 58);
  return { date: dayText(sample, format, monthInWords), hour: hourText(sample, format) };
}
