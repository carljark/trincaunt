import React, { useCallback, useEffect, useState } from 'react';
import { CheckIcon, ChevronLeftIcon, ChevronRightIcon, PencilIcon, PlusIcon, TrashIcon } from './icons';
import BudgetForecast from './BudgetForecast';
import BudgetHistory from './BudgetHistory';
import BudgetScenario from './BudgetScenario';
import BudgetMovementDialog, { BudgetMovementValues } from './BudgetMovementDialog';
import RecurringItemDialog from './RecurringItemDialog';
import ConfirmationModal from './ConfirmationModal';
import BudgetCarryover from './BudgetCarryover';
import CategoryLimits from './CategoryLimits';
import Dialog from './Dialog';
import { CarryoverDestino, FRECUENCIA_LABELS, IBudgetLine, ILimiteCategoria, IBudgetReminder, IBudgetSummary, IRecurringItem, RecurringTipo } from '../types/budget';
import { budgetApi, RecurringItemInput } from '../utils/budgetApi';
import { addDays, formatEuros, formatShortDate, todayYmd } from '../utils/format';
import './BudgetTab.scss';

interface BudgetTabProps {
  groupId: string;
  token: string;
  // Cambia cuando la página recarga los gastos (socket, FAB...), para recalcular
  refreshKey?: number;
  // Tras pagar o deshacer una factura: los gastos del grupo han cambiado
  onExpensesChanged?: () => void;
  // Con él, los límites por categoría se editan desde aquí (lápiz junto al título)
  onSaveLimits?: (limites: ILimiteCategoria[]) => Promise<boolean>;
  // Categorías del grupo, como sugerencias al añadir un límite
  categories?: string[];
}

type BillLine = IBudgetLine<'pagada' | 'pendiente'>;
type IncomeLine = IBudgetLine<'recibido' | 'previsto'>;

type DialogState =
  | { kind: 'confirm'; line: BillLine | IncomeLine; tipo: RecurringTipo }
  | { kind: 'income' }
  | { kind: 'item'; item?: IRecurringItem; tipo: RecurringTipo }
  | { kind: 'undo'; line: BillLine | IncomeLine; tipo: RecurringTipo }
  | { kind: 'limits' }
  | null;

// La pestaña se parte en vistas para no apilar todas las tarjetas
type View = 'ciclo' | 'futuro' | 'historial' | 'partidas';

const VIEWS: { id: View; label: string }[] = [
  { id: 'ciclo', label: 'Ciclo' },
  { id: 'futuro', label: 'Futuro' },
  { id: 'historial', label: 'Historial' },
  { id: 'partidas', label: 'Partidas' }
];

type SectionId = 'cuenta' | 'limites' | 'saldos' | 'facturas' | 'huchas' | 'ingresos' | 'otros';

interface SectionProps {
  id: SectionId;
  title: string;
  // Lo que se ve con la sección cerrada
  resumen: string;
  tono?: 'warning' | 'negative';
  // Si hay algo que hacer, empieza abierta
  atencion?: boolean;
  action?: React.ReactNode;
  children: React.ReactNode;
}

// Una hucha que aún no ha empezado dice desde cuándo
const huchaLabel = (desde?: string) =>
  desde && desde.slice(0, 10) > todayYmd() ? ` · hucha desde el ${formatShortDate(desde)}` : ' · con hucha';

const cycleLabel = (summary: IBudgetSummary) => {
  const { inicio, fin, offset } = summary.ciclo;
  const range = `${formatShortDate(inicio)} – ${formatShortDate(addDays(fin, -1))}`;
  if (offset === 0) return { title: 'Ciclo actual', range };
  if (offset === -1) return { title: 'Ciclo anterior', range };
  if (offset === 1) return { title: 'Próximo ciclo', range };
  return { title: range, range: '' };
};

const BudgetTab: React.FC<BudgetTabProps> = ({ groupId, token, refreshKey = 0, onExpensesChanged, onSaveLimits, categories = [] }) => {
  const [offset, setOffset] = useState(0);
  const [summary, setSummary] = useState<IBudgetSummary | null>(null);
  const [items, setItems] = useState<IRecurringItem[]>([]);
  const [reminders, setReminders] = useState<IBudgetReminder[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [dialog, setDialog] = useState<DialogState>(null);
  // Sube con cada cambio hecho aquí, para que la previsión y el ensayo recalculen
  const [changeKey, setChangeKey] = useState(0);
  const [view, setView] = useState<View>('ciclo');
  // Lo que el usuario ha abierto o cerrado a mano; el resto sigue a «atencion»
  const [opened, setOpened] = useState<Partial<Record<SectionId, boolean>>>({});

  const load = useCallback(async () => {
    try {
      const [s, list, todo] = await Promise.all([
        budgetApi.getSummary(token, groupId, offset),
        budgetApi.listRecurringItems(token, groupId),
        // Los recordatorios no deben impedir ver el presupuesto si fallan
        offset === 0 ? budgetApi.getReminders(token, groupId).catch(() => []) : Promise.resolve([])
      ]);
      setSummary(s);
      setItems(list);
      // El del saldo del ciclo anterior tiene su propio aviso, con sus botones
      setReminders((todo ?? []).filter(r => r.tipo !== 'arrastre'));
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'No se pudo cargar el presupuesto.');
    }
  }, [token, groupId, offset]);

  useEffect(() => {
    void load();
  }, [load, refreshKey]);

  // Ejecuta una acción de un diálogo, cierra y recarga (los errores los muestra el diálogo)
  const afterChange = async (action: () => Promise<unknown>, expensesChanged = false) => {
    await action();
    setDialog(null);
    await load();
    setChangeKey(k => k + 1);
    if (expensesChanged) onExpensesChanged?.();
  };

  if (error && !summary) {
    return (
      <div className="budget">
        <p className="budget__error" role="alert">{error}</p>
        <button type="button" className="budget__button budget__button--secondary" onClick={() => void load()}>Reintentar</button>
      </div>
    );
  }
  if (!summary) return <p className="budget__status">Cargando presupuesto…</p>;

  const isCurrent = summary.ciclo.offset === 0;
  const isPast = summary.ciclo.offset < 0;
  const today = todayYmd();
  const label = cycleLabel(summary);
  const negative = summary.disponible < 0;
  const spentRatio = summary.presupuestoGastable > 0 ? Math.min(1, Math.max(0, summary.gastado / summary.presupuestoGastable)) : 1;
  const isEmpty = items.length === 0 && summary.ingresos.lineas.length === 0;

  const heroLabel = isPast ? (negative ? 'Te pasaste' : 'Te sobró') : negative ? 'Te has pasado' : 'Te quedan';
  // Fecha propuesta al confirmar: la prevista si ya ha llegado; si no, hoy
  const defaultDate = (line: { fecha: string }) => (line.fecha <= today ? line.fecha : today);

  const confirm = (values: BudgetMovementValues) => {
    if (dialog?.kind !== 'confirm' || !dialog.line.recurrente_id) return Promise.resolve();
    const { line, tipo } = dialog;
    return afterChange(
      () => budgetApi.confirmRecurringItem(token, line.recurrente_id!, { monto: values.monto, fecha: values.fecha }),
      tipo === 'factura'
    );
  };

  const undo = () => {
    if (dialog?.kind !== 'undo' || !dialog.line.movimiento_id) return;
    const { line, tipo } = dialog;
    void afterChange(
      () => (tipo === 'factura' ? budgetApi.deleteExpense(token, line.movimiento_id!) : budgetApi.deleteIncome(token, line.movimiento_id!)),
      tipo === 'factura'
    ).catch(err => {
      setDialog(null);
      setError(err instanceof Error ? err.message : 'No se pudo deshacer.');
    });
  };

  const markDone = (reminder: IBudgetReminder) => {
    setReminders(prev => prev.filter(r => r.clave !== reminder.clave));
    budgetApi.markReminderDone(token, groupId, reminder.clave).catch(err => {
      setReminders(prev => [...prev, reminder].sort((a, b) => a.fecha.localeCompare(b.fecha)));
      setError(err instanceof Error ? err.message : 'No se pudo marcar como hecho.');
    });
  };

  const decideCarryover = async (destino: CarryoverDestino | null) => {
    await budgetApi.setCarryover(token, groupId, destino);
    await load();
    setChangeKey(k => k + 1);
  };

  // Marca un gasto como pagado con el saldo asignado o lo devuelve a la cuenta (lo normal)
  const togglePaidWithFund = async (expenseId: string, conSaldo: boolean) => {
    try {
      await budgetApi.setPaidWithFund(token, expenseId, conSaldo ? true : null);
      await load();
      setChangeKey(k => k + 1);
      onExpensesChanged?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'No se pudo cambiar el gasto.');
    }
  };

  const saveItem = (data: RecurringItemInput) => {
    if (dialog?.kind !== 'item') return Promise.resolve();
    const { item } = dialog;
    return afterChange(() => (item
      ? budgetApi.updateRecurringItem(token, item._id, data)
      : budgetApi.createRecurringItem(token, groupId, data)));
  };

  const renderLine = (line: BillLine | IncomeLine, tipo: RecurringTipo) => {
    const done = line.estado === 'pagada' || line.estado === 'recibido';
    const overdue = !done && line.fecha < today;
    return (
      <li key={`${line.recurrente_id ?? line.movimiento_id}-${line.fecha}`} className={`budget__line ${done ? 'budget__line--done' : ''}`}>
        <span className={`budget__line-icon ${done ? 'budget__line-icon--done' : ''}`} aria-hidden="true">
          {done ? <CheckIcon /> : null}
        </span>
        <span className="budget__line-text">
          <span className="budget__line-name">{line.nombre}</span>
          <span className={`budget__line-meta ${overdue ? 'budget__line-meta--overdue' : ''}`}>
            {formatShortDate(line.fecha)} · {done ? (tipo === 'factura' ? 'Pagada' : 'Cobrado') : overdue ? 'Sin confirmar' : (tipo === 'factura' ? 'Pendiente' : 'Previsto')}
            {line.deHucha ? ` · ${formatEuros(line.deHucha)} de la hucha` : ''}
            {line.extra ? ` · ${formatEuros(line.extra)} extra` : ''}
          </span>
        </span>
        <span className="budget__line-amount">{formatEuros(line.importe)}</span>
        {done ? (
          <button
            type="button"
            className="budget__icon-button budget__icon-button--muted"
            onClick={() => setDialog({ kind: 'undo', line, tipo })}
            aria-label={`Deshacer ${line.nombre}`}
            title="Deshacer"
          >
            <TrashIcon />
          </button>
        ) : (
          <button
            type="button"
            className="budget__line-action"
            onClick={() => setDialog({ kind: 'confirm', line, tipo })}
            aria-label={`${tipo === 'factura' ? 'Pagar' : 'Cobrar'} ${line.nombre}`}
          >
            {tipo === 'factura' ? 'Pagar' : 'Cobrar'}
          </button>
        )}
      </li>
    );
  };

  const incomeItems = items.filter(i => i.tipo === 'ingreso');
  const billItems = items.filter(i => i.tipo === 'factura');

  const renderSection = ({ id, title, resumen, tono, atencion = false, action, children }: SectionProps) => {
    const open = opened[id] ?? atencion;
    const bodyId = `budget-section-${id}`;
    return (
      <section className="budget__card" aria-label={title}>
        <div className="budget__header">
          <h3 className="budget__title budget__title--toggle">
            <button
              type="button"
              className="budget__toggle"
              aria-expanded={open}
              aria-controls={bodyId}
              onClick={() => setOpened(prev => ({ ...prev, [id]: !open }))}
            >
              <span className="budget__toggle-text">
                <span className="budget__toggle-title">{title}</span>{' '}
                <span className={`budget__toggle-summary ${tono ? `budget__toggle-summary--${tono}` : ''}`}>{resumen}</span>
              </span>
              <ChevronRightIcon className={`budget__toggle-chevron ${open ? 'budget__toggle-chevron--open' : ''}`} />
            </button>
          </h3>
          {action}
        </div>
        {open && <div id={bodyId} className="budget__section-body">{children}</div>}
      </section>
    );
  };

  const limites = summary.limitesCategoria ?? [];
  const limitesPasados = limites.filter(l => l.restante < 0).length;
  const limitesCerca = limites.filter(l => l.restante >= 0 && l.porcentaje >= 80).length;
  const facturasPendientes = summary.facturas.lineas.filter(l => l.estado === 'pendiente');
  const ingresosPrevistos = summary.ingresos.lineas.filter(l => l.estado === 'previsto');
  const saldos = summary.saldosAsignados?.lineas ?? [];
  const saldosPorCobrar = saldos.flatMap(f => f.lineas).filter(l => l.estado === 'previsto');

  return (
    <div className="budget">
      <div className="budget__views" role="group" aria-label="Partes del presupuesto">
        {VIEWS.map(v => (
          <button
            key={v.id}
            type="button"
            className={`budget__view ${view === v.id ? 'budget__view--active' : ''}`}
            aria-pressed={view === v.id}
            onClick={() => setView(v.id)}
          >
            {v.label}
          </button>
        ))}
      </div>

      {error && <p className="budget__error" role="alert">{error}</p>}

      {view === 'ciclo' && (
        <>
          <nav className="budget__cycle" aria-label="Cambiar de ciclo">
            <button type="button" className="budget__icon-button" onClick={() => setOffset(o => o - 1)} aria-label="Ciclo anterior">
              <ChevronLeftIcon />
            </button>
            <span className="budget__cycle-text">
              <span className="budget__cycle-title">{label.title}</span>
              {label.range && <span className="budget__cycle-range">{label.range}</span>}
            </span>
            <button type="button" className="budget__icon-button" onClick={() => setOffset(o => o + 1)} aria-label="Ciclo siguiente">
              <ChevronRightIcon />
            </button>
          </nav>
          {!isCurrent && (
            <button type="button" className="budget__today" onClick={() => setOffset(0)}>Volver al ciclo actual</button>
          )}

          <section className={`budget__hero ${negative ? 'budget__hero--negative' : ''}`} aria-label="Lo que puedes gastar">
            <span className="budget__hero-label">{heroLabel}</span>
            <span className="budget__hero-amount">{formatEuros(Math.abs(summary.disponible))}</span>
            <span className="budget__hero-sub">
              Llevas {formatEuros(summary.gastado)} de {formatEuros(summary.presupuestoGastable)} para el día a día
            </span>
            <div
              className="budget__progress"
              role="progressbar"
              aria-label="Gastado del presupuesto"
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={Math.round(spentRatio * 100)}
            >
              <span className="budget__progress-bar" style={{ width: `${spentRatio * 100}%` }} />
            </div>
            {summary.porDia !== null && summary.porSemana !== null && (
              <dl className="budget__rates">
                <div className="budget__rate">
                  <dt className="budget__rate-label">{summary.ciclo.diasRestantes >= 7 ? 'Por semana' : 'Hasta fin de ciclo'}</dt>
                  <dd className="budget__rate-value">{formatEuros(Math.max(0, summary.porSemana))}</dd>
                </div>
                <div className="budget__rate">
                  <dt className="budget__rate-label">Al día</dt>
                  <dd className="budget__rate-value">{formatEuros(Math.max(0, summary.porDia))}</dd>
                </div>
                <div className="budget__rate">
                  <dt className="budget__rate-label">Quedan</dt>
                  <dd className="budget__rate-value">{summary.ciclo.diasRestantes} {summary.ciclo.diasRestantes === 1 ? 'día' : 'días'}</dd>
                </div>
              </dl>
            )}
            {summary.ritmo && Math.abs(summary.ritmo.desviacion) >= 1 && (
              <p className={`budget__pace ${summary.ritmo.desviacion > 0 ? 'budget__pace--over' : 'budget__pace--under'}`}>
                {summary.ritmo.desviacion > 0
                  ? `Vas ${formatEuros(summary.ritmo.desviacion)} por encima de lo previsto a estas alturas.`
                  : `Vas ${formatEuros(-summary.ritmo.desviacion)} por debajo de lo previsto. ¡Bien!`}
              </p>
            )}
          </section>

          {isCurrent && summary.arrastre && (
            <BudgetCarryover arrastre={summary.arrastre} onDecide={decideCarryover} />
          )}

          {isCurrent && reminders.length > 0 && (
            <section className="budget__card" aria-label="Por hacer en el banco">
              <h3 className="budget__title">
                Por hacer en el banco <span className="budget__badge">{reminders.length}</span>
              </h3>
              <ul className="budget__lines">
                {reminders.map(reminder => (
                  <li key={reminder.clave} className="budget__line">
                    <span className="budget__line-text">
                      <span className="budget__line-name budget__line-name--wrap">{reminder.titulo}</span>
                      <span className="budget__line-meta budget__line-meta--wrap">{reminder.detalle}</span>
                    </span>
                    <button
                      type="button"
                      className="budget__line-action"
                      onClick={() => markDone(reminder)}
                      aria-label={`Hecho: ${reminder.titulo}`}
                    >
                      Hecho
                    </button>
                  </li>
                ))}
              </ul>
            </section>
          )}

          {isEmpty && (
            <section className="budget__card budget__card--intro">
              <h3 className="budget__title">Empieza por aquí</h3>
              <p className="budget__text">
                Añade tu nómina y tus facturas fijas (alquiler, luz, suscripciones…). Con eso calculo cuánto te queda para
                el día a día cada ciclo, que empieza el día que cobras.
              </p>
              <div className="budget__intro-actions">
                <button type="button" className="budget__button budget__button--primary" onClick={() => setDialog({ kind: 'item', tipo: 'ingreso' })}>
                  Añadir nómina
                </button>
                <button type="button" className="budget__button budget__button--secondary" onClick={() => setDialog({ kind: 'item', tipo: 'factura' })}>
                  Añadir factura
                </button>
              </div>
            </section>
          )}

          {renderSection({
            id: 'cuenta',
            title: 'Cómo sale la cuenta',
            resumen: `Ingresos ${formatEuros(summary.ingresos.total)} · facturas ${formatEuros(summary.facturas.total)}`,
            children: (
              <dl className="budget__breakdown">
                <div className="budget__breakdown-row">
                  <dt>Ingresos{summary.ingresos.previstos > 0 ? ' (con previstos)' : ''}</dt>
                  <dd className="budget__breakdown-amount budget__breakdown-amount--positive">+{formatEuros(summary.ingresos.total)}</dd>
                </div>
                <div className="budget__breakdown-row">
                  <dt>
                    Facturas{summary.facturas.pendientes > 0 ? ' (con pendientes)' : ''}
                    {summary.facturas.deHucha > 0 ? ', sin lo que paga la hucha' : ''}
                  </dt>
                  <dd className="budget__breakdown-amount">−{formatEuros(summary.facturas.total)}</dd>
                </div>
                {summary.reservas.total > 0 && (
                  <div className="budget__breakdown-row">
                    <dt>Apartado en huchas</dt>
                    <dd className="budget__breakdown-amount">−{formatEuros(summary.reservas.total)}</dd>
                  </div>
                )}
                {summary.ahorroObjetivo > 0 && (
                  <div className="budget__breakdown-row">
                    <dt>Ahorro</dt>
                    <dd className="budget__breakdown-amount">−{formatEuros(summary.ahorroObjetivo)}</dd>
                  </div>
                )}
                {summary.arrastre && (summary.arrastre.importe !== 0 || summary.arrastre.destino !== null) && (
                  <div className="budget__breakdown-row">
                    <dt>
                      {summary.arrastre.destino === 'ahorro'
                        ? `Del ciclo anterior: ${summary.arrastre.saldo < 0 ? 'cubierto con ahorro' : 'al ahorro'}`
                        : `Del ciclo anterior${summary.arrastre.destino === null ? ' (sin decidir)' : ''}`}
                      {isCurrent && summary.arrastre.destino !== null && (
                        <button
                          type="button"
                          className="budget__breakdown-action"
                          onClick={() => void decideCarryover(null).catch(err =>
                            setError(err instanceof Error ? err.message : 'No se pudo cambiar.'))}
                        >
                          Cambiar
                        </button>
                      )}
                    </dt>
                    <dd className={`budget__breakdown-amount ${summary.arrastre.importe > 0 ? 'budget__breakdown-amount--positive' : ''}`}>
                      {summary.arrastre.importe > 0 ? '+' : summary.arrastre.importe < 0 ? '−' : ''}{formatEuros(Math.abs(summary.arrastre.importe))}
                    </dd>
                  </div>
                )}
                <div className="budget__breakdown-row">
                  <dt>Gastos del día a día</dt>
                  <dd className="budget__breakdown-amount">−{formatEuros(summary.gastosVariables)}</dd>
                </div>
                {summary.otrosGrupos && (
                  <div className="budget__breakdown-row">
                    <dt>Tu parte en otros grupos</dt>
                    <dd className="budget__breakdown-amount">−{formatEuros(summary.otrosGrupos.total)}</dd>
                  </div>
                )}
                {(summary.saldosAsignados?.cubierto ?? 0) > 0 && (
                  <div className="budget__breakdown-row">
                    <dt>Pagado con saldos asignados ({saldos.filter(f => f.gastado > 0).map(f => f.nombre).join(', ')})</dt>
                    <dd className="budget__breakdown-amount budget__breakdown-amount--positive">
                      +{formatEuros(summary.saldosAsignados!.cubierto)}
                    </dd>
                  </div>
                )}
                <div className="budget__breakdown-row budget__breakdown-row--total">
                  <dt>{summary.disponible < 0 ? 'Te has pasado' : 'Disponible'}</dt>
                  <dd className={`budget__breakdown-amount ${negative ? 'budget__breakdown-amount--negative' : ''}`}>
                    {formatEuros(summary.disponible)}
                  </dd>
                </div>
              </dl>
            )
          })}

          {(limites.length > 0 || onSaveLimits) && renderSection({
            id: 'limites',
            title: 'Límites por categoría',
            resumen: limites.length === 0 ? 'Ninguno' : limitesPasados + limitesCerca === 0
              ? 'Todo dentro del límite'
              : [
                limitesPasados > 0 ? `${limitesPasados} ${limitesPasados === 1 ? 'pasado' : 'pasados'}` : '',
                limitesCerca > 0 ? `${limitesCerca} cerca del límite` : ''
              ].filter(Boolean).join(' · '),
            tono: limitesPasados > 0 ? 'negative' : limitesCerca > 0 ? 'warning' : undefined,
            atencion: limitesPasados + limitesCerca > 0,
            action: onSaveLimits && (
              <button
                type="button"
                className="budget__icon-button"
                onClick={() => setDialog({ kind: 'limits' })}
                aria-label="Editar límites por categoría"
                title="Editar límites"
              >
                <PencilIcon />
              </button>
            ),
            children: limites.length === 0 ? (
              <p className="budget__text">
                Pon un tope de gasto por ciclo a lo que quieras vigilar (ocio, restaurantes…) con el lápiz.
              </p>
            ) : (
              <ul className="budget__limits">
                {limites.map(l => {
                  const level = l.restante < 0 ? 'over' : l.porcentaje >= 80 ? 'warning' : 'ok';
                  return (
                    <li key={l.categoria} className="budget__limit">
                      <div className="budget__limit-header">
                        <span className="budget__limit-name">{l.categoria}</span>
                        <span className={`budget__limit-left budget__limit-left--${level}`}>
                          {l.restante < 0 ? `Te pasas ${formatEuros(-l.restante)}` : `Quedan ${formatEuros(l.restante)}`}
                        </span>
                      </div>
                      <div
                        className="budget__limit-track"
                        role="progressbar"
                        aria-label={`Gastado en ${l.categoria}`}
                        aria-valuemin={0}
                        aria-valuemax={100}
                        aria-valuenow={Math.min(100, l.porcentaje)}
                      >
                        <span className={`budget__limit-bar budget__limit-bar--${level}`} style={{ width: `${Math.min(100, l.porcentaje)}%` }} />
                      </div>
                      <span className="budget__limit-detail">
                        {formatEuros(l.gastado)} de {formatEuros(l.limite)} · {l.porcentaje} %
                      </span>
                    </li>
                  );
                })}
              </ul>
            )
          })}

          {saldos.length > 0 && renderSection({
            id: 'saldos',
            title: 'Saldos asignados',
            resumen: saldos.map(f => `${f.nombre}: quedan ${formatEuros(f.restante)}`).join(' · '),
            tono: saldosPorCobrar.some(l => l.fecha < today) ? 'warning' : undefined,
            atencion: saldosPorCobrar.length > 0,
            children: (
              <ul className="budget__limits">
                {saldos.map(f => {
                  // De cobro a cobro, no por ciclo del presupuesto
                  const cobrado = f.periodo?.importe ?? f.recibido;
                  const gastado = f.periodo?.gastado ?? f.gastado;
                  const porcentaje = cobrado > 0 ? Math.round(gastado / cobrado * 100) : 0;
                  const level = cobrado > 0 && f.restante <= 0 ? 'warning' : 'ok';
                  const porCobrar = f.lineas.find(l => l.estado === 'previsto');
                  return (
                    <li key={f.recurrente_id} className="budget__limit">
                      <div className="budget__limit-header">
                        <span className="budget__limit-name">{f.nombre} · {f.categoria}</span>
                        <span className={`budget__limit-left budget__limit-left--${level}`}>Quedan {formatEuros(f.restante)}</span>
                      </div>
                      <div
                        className="budget__limit-track"
                        role="progressbar"
                        aria-label={`Gastado de ${f.nombre}`}
                        aria-valuemin={0}
                        aria-valuemax={100}
                        aria-valuenow={Math.min(100, porcentaje)}
                      >
                        <span className={`budget__limit-bar budget__limit-bar--${level}`} style={{ width: `${Math.min(100, porcentaje)}%` }} />
                      </div>
                      <span className="budget__limit-detail">
                        {formatEuros(cobrado)}{f.periodo ? ` del ${formatShortDate(f.periodo.desde)}` : ''} · gastado {formatEuros(gastado)} · queda {formatEuros(f.restante)}
                        {porCobrar ? ` · ${formatEuros(f.previsto)} llegan el ${formatShortDate(porCobrar.fecha)}` : ''}
                      </span>
                      <ul className="budget__lines">
                        {f.lineas.map(line => renderLine(line, 'ingreso'))}
                        {f.gastos.map(g => (
                          <li key={g._id} className="budget__line">
                            <span className="budget__line-text">
                              <span className="budget__line-name">{g.descripcion}</span>
                              <span className="budget__line-meta">
                                {formatShortDate(g.fecha)} · {formatEuros(g.importe)}
                                {g.cubierto === 0
                                  ? ` · sin saldo de ${f.nombre} ese día: de la cuenta`
                                  : g.cubierto < g.importe
                                    ? ` · ${formatEuros(g.cubierto)} de ${f.nombre}, el resto de la cuenta`
                                    : ''}
                              </span>
                            </span>
                            <label className="budget__fund-check">
                              <input
                                className="budget__fund-checkbox"
                                type="checkbox"
                                checked={g.pagadoConSaldo}
                                onChange={e => void togglePaidWithFund(g._id, e.target.checked)}
                                aria-label={`${g.descripcion} pagado con ${f.nombre}`}
                              />
                              <span>{f.nombre}</span>
                            </label>
                          </li>
                        ))}
                      </ul>
                      {f.gastos.length === 0 && (
                        <span className="budget__limit-detail">Aún no hay gastos pagados con {f.nombre} en este ciclo. Márcalo al añadir o editar un gasto de {f.categoria}.</span>
                      )}
                      {f.gastos.length > 0 && (
                        <span className="budget__limit-detail">Solo salen los gastos marcados como pagados con {f.nombre}; el resto de {f.categoria} sale de la cuenta.</span>
                      )}
                    </li>
                  );
                })}
              </ul>
            )
          })}

          {renderSection({
            id: 'facturas',
            title: 'Facturas',
            resumen: summary.facturas.pendientes > 0
              ? `${formatEuros(summary.facturas.pendientes)} pendientes`
              : summary.facturas.lineas.length > 0 ? 'Todas pagadas' : 'Ninguna en este ciclo',
            tono: facturasPendientes.some(l => l.fecha < today) ? 'warning' : undefined,
            atencion: facturasPendientes.length > 0,
            children: summary.facturas.lineas.length > 0 ? (
              <ul className="budget__lines">{summary.facturas.lineas.map(line => renderLine(line, 'factura'))}</ul>
            ) : (
              <p className="budget__text">No hay facturas en este ciclo.</p>
            )
          })}

          {summary.reservas.lineas.length > 0 && renderSection({
            id: 'huchas',
            title: 'Huchas',
            resumen: summary.reservas.total > 0 ? `Apartas ${formatEuros(summary.reservas.total)}` : 'Nada que apartar',
            children: (
              <ul className="budget__limits">
                {summary.reservas.lineas.map(r => {
                  const pago = r.proximoPago;
                  const porcentaje = pago ? Math.round(pago.cubierto / pago.importe * 100) : 100;
                  return (
                    <li key={r.recurrente_id} className="budget__limit">
                      <div className="budget__limit-header">
                        <span className="budget__limit-name">{r.nombre}</span>
                        <span className="budget__limit-left budget__limit-left--ok">
                          {r.cuota > 0 ? `Apartas ${formatEuros(r.cuota)}` : 'Nada que apartar'}
                        </span>
                      </div>
                      {pago && (
                        <div
                          className="budget__limit-track"
                          role="progressbar"
                          aria-label={`Apartado para ${r.nombre}`}
                          aria-valuemin={0}
                          aria-valuemax={100}
                          aria-valuenow={porcentaje}
                        >
                          <span className="budget__limit-bar budget__limit-bar--ok" style={{ width: `${porcentaje}%` }} />
                        </div>
                      )}
                      <span className="budget__limit-detail">
                        {pago
                          ? `${formatEuros(pago.cubierto)} de ${formatEuros(pago.importe)} para el ${formatShortDate(pago.fecha)}`
                          : `Sin más pagos · quedan ${formatEuros(r.saldo)} en la hucha`}
                      </span>
                    </li>
                  );
                })}
              </ul>
            )
          })}

          {renderSection({
            id: 'ingresos',
            title: 'Ingresos',
            resumen: summary.ingresos.previstos > 0
              ? `${formatEuros(summary.ingresos.previstos)} por cobrar`
              : summary.ingresos.lineas.length > 0 ? `${formatEuros(summary.ingresos.recibidos)} cobrados` : 'Ninguno en este ciclo',
            tono: ingresosPrevistos.some(l => l.fecha < today) ? 'warning' : undefined,
            atencion: ingresosPrevistos.length > 0,
            action: (
              <button
                type="button"
                className="budget__icon-button"
                onClick={() => setDialog({ kind: 'income' })}
                aria-label="Añadir ingreso suelto"
                title="Añadir ingreso suelto"
              >
                <PlusIcon />
              </button>
            ),
            children: summary.ingresos.lineas.length > 0 ? (
              <ul className="budget__lines">{summary.ingresos.lineas.map(line => renderLine(line, 'ingreso'))}</ul>
            ) : (
              <p className="budget__text">No hay ingresos en este ciclo.</p>
            )
          })}

          {summary.otrosGrupos && renderSection({
            id: 'otros',
            title: 'Tu parte en otros grupos',
            resumen: formatEuros(summary.otrosGrupos.total),
            children: summary.otrosGrupos.grupos.length > 0 ? (
              <ul className="budget__lines">
                {summary.otrosGrupos.grupos.map(g => (
                  <li key={g._id} className="budget__line">
                    <span className="budget__line-text">
                      <span className="budget__line-name">{g.nombre}</span>
                    </span>
                    <span className="budget__line-amount">{formatEuros(g.total)}</span>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="budget__text">No tienes gastos en otros grupos en este ciclo.</p>
            )
          })}
        </>
      )}

      {view === 'futuro' && (
        <>
          <BudgetForecast groupId={groupId} token={token} refreshKey={refreshKey + changeKey} />
          <BudgetScenario
            groupId={groupId}
            token={token}
            items={items}
            refreshKey={refreshKey + changeKey}
            onApplied={() => afterChange(() => Promise.resolve())}
          />
        </>
      )}

      {view === 'historial' && <BudgetHistory groupId={groupId} token={token} refreshKey={refreshKey} />}

      {view === 'partidas' && (
        <section className="budget__card">
          <div className="budget__header">
            <h3 className="budget__title">Partidas fijas</h3>
            <button
              type="button"
              className="budget__icon-button"
              onClick={() => setDialog({ kind: 'item', tipo: 'factura' })}
              aria-label="Añadir partida fija"
              title="Añadir partida fija"
            >
              <PlusIcon />
            </button>
          </div>
          {items.length === 0 ? (
            <p className="budget__text">Aún no tienes partidas fijas.</p>
          ) : (
            [{ title: 'Ingresos', list: incomeItems }, { title: 'Facturas y gastos fijos', list: billItems }]
              .filter(group => group.list.length > 0)
              .map(group => (
                <div key={group.title} className="budget__items">
                  <h4 className="budget__subtitle">{group.title}</h4>
                  <ul className="budget__lines">
                    {group.list.map(item => (
                      <li key={item._id} className={`budget__line ${item.activo ? '' : 'budget__line--inactive'}`}>
                        <button
                          type="button"
                          className="budget__item-button"
                          onClick={() => setDialog({ kind: 'item', item, tipo: item.tipo })}
                          aria-label={`Editar ${item.nombre}`}
                        >
                          <span className="budget__line-text">
                            <span className="budget__line-name">{item.nombre}</span>
                            <span className="budget__line-meta">
                              {FRECUENCIA_LABELS[item.frecuencia]} · día {Number(item.fechaInicio.slice(8, 10))}
                              {item.prorratear ? huchaLabel(item.prorrateoDesde) : ''}
                              {item.categoriaDestino ? ` · para ${item.categoriaDestino}` : ''}
                              {item.pagosEspeciales?.length
                                ? ` · ${item.pagosEspeciales.length} ${item.pagosEspeciales.length === 1 ? 'pago especial' : 'pagos especiales'}`
                                : ''}
                              {item.activo ? '' : ' · desactivada'}
                            </span>
                          </span>
                          <span className="budget__line-amount">{formatEuros(item.importe)}</span>
                          <ChevronRightIcon className="budget__chevron" />
                        </button>
                      </li>
                    ))}
                  </ul>
                </div>
              ))
          )}
        </section>
      )}

      {dialog?.kind === 'confirm' && (
        <BudgetMovementDialog
          title={dialog.tipo === 'factura' ? `Pagar ${dialog.line.nombre}` : `Cobrar ${dialog.line.nombre}`}
          submitLabel={dialog.tipo === 'factura' ? 'Marcar pagada' : 'Marcar cobrado'}
          hint={dialog.tipo === 'factura'
            ? 'Se apuntará como gasto del grupo. Cambia el importe si no ha sido el previsto.'
            : 'Cambia el importe si no ha sido el previsto.'}
          initial={{ monto: dialog.line.importe, fecha: defaultDate(dialog.line) }}
          onSubmit={confirm}
          onClose={() => setDialog(null)}
        />
      )}

      {dialog?.kind === 'income' && (
        <BudgetMovementDialog
          title="Añadir ingreso"
          submitLabel="Añadir"
          askDescription
          initial={{ fecha: isCurrent ? today : summary.ciclo.inicio }}
          onSubmit={values => afterChange(() => budgetApi.createIncome(token, groupId, values))}
          onClose={() => setDialog(null)}
        />
      )}

      {dialog?.kind === 'item' && (
        <RecurringItemDialog
          token={token}
          item={dialog.item}
          defaultTipo={dialog.tipo}
          onSave={saveItem}
          onDelete={dialog.item ? () => afterChange(() => budgetApi.deleteRecurringItem(token, dialog.item!._id)) : undefined}
          onClose={() => setDialog(null)}
        />
      )}

      {dialog?.kind === 'limits' && onSaveLimits && (
        <Dialog title="Límites por categoría" onClose={() => setDialog(null)}>
          <CategoryLimits
            embedded
            limites={summary.configuracion.limitesCategoria ?? []}
            categories={categories}
            isOwner
            onSave={async limitesCategoria => {
              const ok = await onSaveLimits(limitesCategoria);
              if (ok) {
                setDialog(null);
                await load();
                setChangeKey(k => k + 1);
              }
              return ok;
            }}
          />
        </Dialog>
      )}

      {dialog?.kind === 'undo' && (
        <ConfirmationModal
          title={dialog.tipo === 'factura' ? 'Deshacer el pago' : 'Borrar el ingreso'}
          message={dialog.tipo === 'factura'
            ? `Se borrará el gasto «${dialog.line.nombre}» de ${formatEuros(dialog.line.importe)} y la factura volverá a quedar pendiente.`
            : `Se borrará el ingreso «${dialog.line.nombre}» de ${formatEuros(dialog.line.importe)}.`}
          confirmLabel={dialog.tipo === 'factura' ? 'Deshacer' : 'Borrar'}
          onConfirm={undo}
          onCancel={() => setDialog(null)}
        />
      )}
    </div>
  );
};

export default BudgetTab;
