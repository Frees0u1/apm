export function hostTimeZone(): string;
export function resolveTimeZone(value?: unknown): { timeZone: string; source: "settings" | "host-zone"; warning?: string };
export interface LocalTime {
  year: number;
  month: number;
  day: number;
  hour?: number;
  minute?: number;
  second?: number;
  millisecond?: number;
}
export type LocalParts = Required<LocalTime> & { weekday: number };
export function localParts(instant: number | Date, timeZone?: string): LocalParts;
export function addCalendarDays(parts: LocalTime, days: number): LocalParts;
export function localToInstant(parts: LocalTime, timeZone: string): number;
export function hhmm(instant: number | Date, timeZone?: string): string;
export function sameLocalDay(a: number | Date, b: number | Date, timeZone?: string): boolean;
export function localDate(iso: string, timeZone?: string): string;
export function localDateTime(iso: string, timeZone?: string): string;
export function nextDayAt(now: number | Date, timeZone: string | undefined, hour: number, minute?: number): number;
export function dayStart(instant: number | Date, timeZone: string): number;
