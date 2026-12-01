// Periodos de la pestaña Gastos y la media diaria de los gastos filtrados.
// Todo en fechas locales de calendario, como el resto de filtros de esa pestaña.

const MS_PER_DAY = 24 * 60 * 60 * 1000;

const daysInMonth = (year: number, month: number) => new Date(year, month + 1, 0).getDate();

/** Día `day` del mes `month` (puede desbordar de año); si el mes es más corto, su último día. */
const dateOn = (year: number, month: number, day: number) => {
  const first = new Date(year, month, 1);
  const y = first.getFullYear();
  const m = first.getMonth();
  return new Date(y, m, Math.min(day, daysInMonth(y, m)));
};

/**
 * Ciclo de presupuesto que contiene `today` cuando empieza el día `diaInicio` de cada mes:
 * del día de cobro (incluido) al día antes del siguiente cobro (incluido).
 * Igual que cycleContaining en la API.
 */
export const currentCycleRange = (today: Date, diaInicio: number): { from: Date; to: Date } => {
  const y = today.getFullYear();
  const m = today.getMonth();
  const day = new Date(y, m, today.getDate());
  const startMonth = day < dateOn(y, m, diaInicio) ? m - 1 : m;
  const from = dateOn(y, startMonth, diaInicio);
  const next = dateOn(y, startMonth + 1, diaInicio);
  return { from, to: new Date(next.getFullYear(), next.getMonth(), next.getDate() - 1) };
};

/**
 * Media diaria: el total entre los días que van del primer día con gastos al último
 * (ambos incluidos), aunque en medio haya días sin gastos.
 */
export const averagePerDay = (expenses: { fecha: string | Date; monto: number }[]): number => {
  if (expenses.length === 0) return 0;
  const days = expenses.map(e => {
    const d = new Date(e.fecha);
    return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  });
  const span = Math.round((Math.max(...days) - Math.min(...days)) / MS_PER_DAY) + 1;
  const total = expenses.reduce((sum, e) => sum + e.monto, 0);
  return total / span;
};
