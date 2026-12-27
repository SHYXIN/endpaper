import { isIsoDate, parseIsoDate } from './date.js';

export interface CalendarMonthGrid {
  year: number;
  /** Calendar month from 1 to 12. */
  month: number;
  /** Empty Monday-first cells before the first day of the month. */
  leadingBlanks: number;
  /** ISO date-only strings for each day of the month, in order. */
  days: string[];
}

function pad(value: number, width: number): string {
  return String(value).padStart(width, '0');
}

function isoDate(year: number, month: number, day: number): string {
  return `${pad(year, 4)}-${pad(month, 2)}-${pad(day, 2)}`;
}

function daysInMonth(year: number, month: number): number {
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  return [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];
}

/** Move a one-based month index by whole months, including across year boundaries. */
export function shiftCalendarMonth(year: number, month: number, delta: number): { year: number; month: number } {
  const total = year * 12 + (month - 1) + Math.trunc(delta);
  const nextYear = Math.floor(total / 12);
  const nextMonth = (((total % 12) + 12) % 12) + 1;
  return { year: nextYear, month: nextMonth };
}

export function monthOfIsoDate(value: unknown): { year: number; month: number } | null {
  const parts = parseIsoDate(value);
  return parts ? { year: parts.year, month: parts.month } : null;
}

/** The earliest valid date-only value, or null when there is none. */
export function earliestIsoDate(values: readonly unknown[]): string | null {
  let earliest: string | null = null;
  for (const value of values) {
    if (!isIsoDate(value)) continue;
    if (earliest === null || value < earliest) earliest = value;
  }
  return earliest;
}

/**
 * Build the Monday-first calendar days for a month. Callers render leading
 * blanks and enough trailing blanks to finish the week grid.
 */
export function getCalendarMonthGrid(year: number, month: number): CalendarMonthGrid {
  const normalized = shiftCalendarMonth(year, month, 0);
  year = normalized.year;
  month = normalized.month;
  const first = new Date(0);
  first.setUTCHours(0, 0, 0, 0);
  first.setUTCFullYear(year, month - 1, 1);
  const leadingBlanks = (first.getUTCDay() + 6) % 7;
  const count = daysInMonth(year, month);
  return {
    year,
    month,
    leadingBlanks,
    days: Array.from({ length: count }, (_, index) => isoDate(year, month, index + 1)),
  };
}
