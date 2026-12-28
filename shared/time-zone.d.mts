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
export function localParts(instant: number | Date, timeZone: string): LocalParts;
export function addCalendarDays(parts: LocalTime, days: number): LocalParts;
export function localToInstant(parts: LocalTime, timeZone: string): number;
export function dayStart(instant: number | Date, timeZone: string): number;
