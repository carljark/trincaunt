import { CarryoverDestino, IBudgetConfig, IBudgetForecast, IBudgetScenario, IBudgetHistory, IBudgetReminder, IBudgetSummary, IExpenseFund, IIncome, IPagoEspecial, IRecurringItem } from '../types/budget';

const apiHost = import.meta.env.VITE_API_HOST;
const apiBaseUrl = import.meta.env.VITE_API_BASE_URL || '/api/v1';

const request = async <T>(token: string, path: string, init: RequestInit = {}): Promise<T> => {
  const res = await fetch(`${apiHost}${apiBaseUrl}${path}`, {
    ...init,
    headers: {
      'Authorization': `Bearer ${token}`,
      ...(init.body ? { 'Content-Type': 'application/json' } : {}),
      ...init.headers
    }
  });
  if (res.status === 204) return undefined as T;
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.message || 'Algo ha fallado. Inténtalo de nuevo.');
  return body.data as T;
};

const json = (method: string, data: unknown): RequestInit => ({ method, body: JSON.stringify(data) });

export type RecurringItemInput = Omit<IRecurringItem, '_id' | 'grupo_id' | 'fechaFin' | 'prorrateoDesde' | 'aviso' | 'pagosEspeciales' | 'categoriaDestino'> & {
  categoriaDestino?: string | null; // vacío o null lo quita
  pagosEspeciales?: IPagoEspecial[] | null; // la lista entera; null la quita
  aviso?: string | null; // vacío o null lo quita
  fechaFin?: string | null;
  prorrateoDesde?: string | null; // sin ella, la hucha empieza hoy; null la vuelve a hoy
};

export const budgetApi = {
  getSummary: (token: string, groupId: string, offset = 0) =>
    request<IBudgetSummary>(token, `/groups/${groupId}/budget?offset=${offset}`),
  getHistory: (token: string, groupId: string, ciclos = 6) =>
    request<IBudgetHistory>(token, `/groups/${groupId}/budget/history?ciclos=${ciclos}`),
  getForecast: (token: string, groupId: string, ciclos = 6) =>
    request<IBudgetForecast>(token, `/groups/${groupId}/budget/forecast?ciclos=${ciclos}`),
  simulateForecast: (token: string, groupId: string, ciclos: number, scenario: IBudgetScenario) =>
    request<IBudgetForecast>(token, `/groups/${groupId}/budget/forecast/simulate`, json('POST', { ciclos, ...scenario })),
  getReminders: (token: string, groupId: string) =>
    request<IBudgetReminder[]>(token, `/groups/${groupId}/budget/reminders`),
  markReminderDone: (token: string, groupId: string, clave: string) =>
    request<void>(token, `/groups/${groupId}/budget/reminders/done`, json('POST', { clave })),
  // null: borra la decisión y vuelve a quedar pendiente
  setCarryover: (token: string, groupId: string, destino: CarryoverDestino | null) =>
    request<IBudgetSummary>(token, `/groups/${groupId}/budget/carryover`, destino === null ? { method: 'DELETE' } : json('PUT', { destino })),

  listRecurringItems: (token: string, groupId: string) =>
    request<IRecurringItem[]>(token, `/groups/${groupId}/recurring-items`),
  createRecurringItem: (token: string, groupId: string, data: RecurringItemInput) =>
    request<IRecurringItem>(token, `/groups/${groupId}/recurring-items`, json('POST', data)),
  updateRecurringItem: (token: string, itemId: string, data: Partial<RecurringItemInput>) =>
    request<IRecurringItem>(token, `/recurring-items/${itemId}`, json('PUT', data)),
  deleteRecurringItem: (token: string, itemId: string) =>
    request<void>(token, `/recurring-items/${itemId}`, { method: 'DELETE' }),
  confirmRecurringItem: (token: string, itemId: string, data: { monto: number; fecha: string }) =>
    request<unknown>(token, `/recurring-items/${itemId}/confirm`, json('POST', data)),

  createIncome: (token: string, groupId: string, data: { descripcion: string; monto: number; fecha: string }) =>
    request<IIncome>(token, `/groups/${groupId}/incomes`, json('POST', data)),
  deleteIncome: (token: string, incomeId: string) =>
    request<void>(token, `/incomes/${incomeId}`, { method: 'DELETE' }),

  deleteExpense: (token: string, expenseId: string) =>
    request<void>(token, `/expenses/${expenseId}`, { method: 'DELETE' }),
  // true: el gasto se pagó con el ingreso asignado a su categoría; null: con la cuenta (lo normal)
  // Ingresos asignados a una categoría que pueden pagar los gastos de este grupo
  getExpenseFunds: (token: string, groupId: string) =>
    request<IExpenseFund[]>(token, `/groups/${groupId}/expense-funds`),
  setPaidWithFund: (token: string, expenseId: string, pagadoConSaldo: true | null) =>
    request<unknown>(token, `/expenses/${expenseId}`, json('PUT', { pagadoConSaldo })),

  updateGroup: (token: string, groupId: string, data: { tipo?: 'compartido' | 'personal'; presupuesto?: Partial<IBudgetConfig> }) =>
    request<unknown>(token, `/groups/${groupId}`, json('PUT', data))
};
