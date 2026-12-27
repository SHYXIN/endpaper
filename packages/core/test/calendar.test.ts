import { describe, expect, it } from 'vitest';
import {
  earliestIsoDate,
  getCalendarMonthGrid,
  monthOfIsoDate,
  shiftCalendarMonth,
} from '../src/index.js';

describe('calendar month helpers', () => {
  it('builds Monday-first month grids with real day counts and leap years', () => {
    const october = getCalendarMonthGrid(2026, 10);
    expect(october.year).toBe(2026);
    expect(october.month).toBe(10);
    expect(october.leadingBlanks).toBe(3);
    expect(october.days).toHaveLength(31);
    expect(october.days[0]).toBe('2026-10-01');
    expect(october.days.at(-1)).toBe('2026-10-31');

    const leapFebruary = getCalendarMonthGrid(2024, 2);
    expect(leapFebruary.leadingBlanks).toBe(3);
    expect(leapFebruary.days).toHaveLength(29);
    expect(leapFebruary.days.at(-1)).toBe('2024-02-29');

    const february = getCalendarMonthGrid(2026, 2);
    expect(february.leadingBlanks).toBe(6);
    expect(february.days).toHaveLength(28);

    const september = getCalendarMonthGrid(2026, 9);
    expect(september.leadingBlanks).toBe(1);
    expect(september.days).toHaveLength(30);
  });

  it('moves months across year boundaries and normalizes out-of-range months', () => {
    expect(shiftCalendarMonth(2026, 12, 1)).toEqual({ year: 2027, month: 1 });
    expect(shiftCalendarMonth(2026, 1, -1)).toEqual({ year: 2025, month: 12 });
    expect(shiftCalendarMonth(2026, 10, 4)).toEqual({ year: 2027, month: 2 });
    const normalized = getCalendarMonthGrid(2026, 13);
    expect(normalized.year).toBe(2027);
    expect(normalized.month).toBe(1);
    expect(normalized.days[0]).toBe('2027-01-01');
  });

  it('extracts the earliest valid date and ignores empty or invalid values', () => {
    expect(monthOfIsoDate('2026-10-22')).toEqual({ year: 2026, month: 10 });
    expect(monthOfIsoDate('')).toBeNull();
    expect(monthOfIsoDate('2026-02-30')).toBeNull();
    expect(
      earliestIsoDate(['2026-10-22', '', '2025-01-02', '2026-02-30', null, '2025-12-31', 42]),
    ).toBe('2025-01-02');
    expect(earliestIsoDate([])).toBeNull();
    expect(earliestIsoDate(['', 'nope', null, undefined])).toBeNull();
  });
});
