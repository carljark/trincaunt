import { describe, it, expect } from 'vitest';
import { averagePerDay, currentCycleRange } from './expensePeriod';

const ymd = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

describe('currentCycleRange', () => {
  it('runs from the pay day to the day before the next one', () => {
    const { from, to } = currentCycleRange(new Date(2026, 11, 1), 28);
    expect(ymd(from)).toBe('2026-11-28');
    expect(ymd(to)).toBe('2026-12-27');
  });

  it('starts on the pay day itself', () => {
    const { from, to } = currentCycleRange(new Date(2026, 10, 28), 28);
    expect(ymd(from)).toBe('2026-11-28');
    expect(ymd(to)).toBe('2026-12-27');
  });

  it('crosses the year and uses the last day of shorter months', () => {
    expect(ymd(currentCycleRange(new Date(2027, 0, 10), 28).from)).toBe('2026-12-28');
    const { from, to } = currentCycleRange(new Date(2027, 1, 28), 31);
    expect(ymd(from)).toBe('2027-02-28');
    expect(ymd(to)).toBe('2027-03-30');
  });

  it('is the calendar month when the cycle starts on the 1st', () => {
    const { from, to } = currentCycleRange(new Date(2026, 11, 15), 1);
    expect(ymd(from)).toBe('2026-12-01');
    expect(ymd(to)).toBe('2026-12-31');
  });
});

describe('averagePerDay', () => {
  const on = (day: number, monto: number) => ({ fecha: new Date(2026, 10, day, 12), monto });

  it('divides by the days from the first to the last day with expenses', () => {
    // lunes, martes y miércoles
    expect(averagePerDay([on(23, 10), on(24, 20), on(25, 30)])).toBe(20);
  });

  it('counts the days without expenses in between', () => {
    // lunes, miércoles y jueves: 4 días
    expect(averagePerDay([on(23, 10), on(25, 10), on(26, 20)])).toBe(10);
  });

  it('uses one day for a single day and zero without expenses', () => {
    expect(averagePerDay([on(23, 5), on(23, 7)])).toBe(12);
    expect(averagePerDay([])).toBe(0);
  });
});
