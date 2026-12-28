import mongoose from 'mongoose';
import Group, { IGroup, IGroupPresupuesto, ILimiteCategoria, PRESUPUESTO_POR_DEFECTO } from '../models/Group';
import CategoryAlias from '../models/CategoryAlias';
import Expense, { IExpense } from '../models/Expense';
import Income, { IIncome } from '../models/Income';
import RecurringItem, { IPagoEspecial, IRecurringItem } from '../models/RecurringItem';
import BudgetCarryover, { CarryoverDestino } from '../models/BudgetCarryover';
import { AppError } from '../utils/AppError';
import {
  Cycle,
  FRECUENCIAS,
  PAGO_ESPECIAL_TIPOS,
  cycleAt,
  cycleContaining,
  cycleIndex,
  daysBetween,
  occurrencesInRange,
  paymentOn,
  shiftMonths,
  toCalendarDate,
  todayIn
} from '../utils/budgetCycle';

const round2 = (n: number) => Math.round(n * 100) / 100;
const sum = (values: number[]) => round2(values.reduce((acc, v) => acc + v, 0));
const idOf = (value: unknown) => String((value as any)?._id ?? value);

/** Parte de un gasto que le corresponde a `userId` (misma regla que la vista global). */
export const userShareOf = (expense: Pick<IExpense, 'monto' | 'pagado_por' | 'participantes' | 'asume_gasto'>, userId: string): number => {
  const payers = (Array.isArray(expense.pagado_por) ? expense.pagado_por : [expense.pagado_por]).map(idOf);
  const participants = (expense.participantes ?? []).map(idOf);
  if (expense.asume_gasto) {
    return payers.includes(userId) ? expense.monto / payers.length : 0;
  }
  if (!participants.includes(userId)) return 0;
  return expense.monto / participants.length;
};

export type BillEstado = 'pagada' | 'pendiente';
export type IncomeEstado = 'recibido' | 'previsto';

export interface BudgetLine<E> {
  recurrente_id?: string;
  nombre: string;
  fecha: string;      // YYYY-MM-DD
  importe: number;
  estado: E;
  movimiento_id?: string; // Gasto o ingreso real, si existe
  deHucha?: number;       // Parte de la factura que se paga con lo apartado (factura prorrateada)
  extra?: number;         // Parte del importe que son pagos extra (pagos especiales)
}

/** Hucha de una factura prorrateada en un ciclo. */
export interface ReserveLine {
  recurrente_id: string;
  nombre: string;
  cuota: number;  // lo que se aparta en este ciclo
  saldo: number;  // lo que hay en la hucha al acabar el ciclo, ya descontados sus pagos
  // Siguiente pago aún sin hacer (puede ser de este ciclo) y cuánto de él cubre ya la hucha
  proximoPago: { fecha: string; importe: number; cubierto: number } | null;
}

export interface CategoryLimitStatus {
  categoria: string;
  limite: number;
  gastado: number;
  restante: number;   // negativo si te has pasado
  porcentaje: number; // gastado / limite * 100, redondeado
}

/** Un gasto de la categoría de un saldo asignado y cuánto de él pagó ese saldo. */
export interface AssignedFundExpense {
  _id: string;
  grupo_id: string;
  descripcion: string;
  fecha: string;          // YYYY-MM-DD
  importe: number;        // tu parte
  cubierto: number;       // lo que pagó este saldo
  pagadoConSaldo: boolean; // true: se marcó como pagado con este saldo
}

/**
 * Ingreso asignado a una categoría (p. ej. Cobee → Fiesta): no entra en el disponible general.
 * Paga los gastos de esa categoría marcados como pagados con él (pagadoConSaldo), solo con lo
 * ya cobrado y solo los gastos del día en que entró o posteriores; lo que sobrepasa sale de la
 * cuenta. Cada cobro vale hasta que entra el siguiente, aunque entre medias empiece otro ciclo
 * del presupuesto; lo que quede entonces se pierde.
 */
export interface AssignedFund {
  recurrente_id: string;
  nombre: string;
  categoria: string;
  importe: number;   // recibido + previsto (informativo: lo previsto aún no paga nada)
  recibido: number;
  previsto: number;
  gastado: number;   // lo que han pagado con él los gastos del ciclo
  restante: number;  // lo que queda del último cobro (periodo.importe - periodo.gastado)
  // El último cobro, que puede ser de un ciclo anterior, y lo gastado desde que entró
  periodo: { desde: string; importe: number; gastado: number } | null;
  lineas: BudgetLine<IncomeEstado>[];
  gastos: AssignedFundExpense[];
}

const CARRYOVER_DESTINOS: CarryoverDestino[] = ['siguiente', 'ahorro'];

/** Lo que sobró o faltó en el ciclo anterior y qué se hace con ello en este. */
export interface CarryoverStatus {
  ciclo: { inicio: string; fin: string }; // el ciclo anterior (fin excluido)
  saldo: number;                // lo que sobró (+) o faltó (−); si ya se decidió, el de ese momento
  saldoActual?: number;         // solo en el ciclo actual, si ha cambiado desde que se decidió
  destino: CarryoverDestino | null; // null: falta decidir
  importe: number;              // lo que suma (o resta) a este ciclo
}

export interface BudgetSummary {
  ciclo: {
    inicio: string;
    fin: string; // excluido
    offset: number;
    diasTotales: number;
    diasTranscurridos: number; // incluye hoy en el ciclo actual
    diasRestantes: number;     // incluye hoy en el ciclo actual
  };
  configuracion: IGroupPresupuesto;
  // Sin los ingresos asignados a una categoría, que van en saldosAsignados
  ingresos: { recibidos: number; previstos: number; total: number; lineas: BudgetLine<IncomeEstado>[] };
  saldosAsignados: { cubierto: number; lineas: AssignedFund[] };
  // Importes netos: sin la parte que se paga con las huchas (deHucha)
  facturas: { pagadas: number; pendientes: number; total: number; deHucha: number; lineas: BudgetLine<BillEstado>[] };
  reservas: { total: number; lineas: ReserveLine[] };
  ahorroObjetivo: number;
  gastosVariables: number;
  otrosGrupos: { total: number; grupos: { _id: string; nombre: string; total: number }[] } | null;
  arrastre: CarryoverStatus | null;
  presupuestoGastable: number; // ingresos - facturas - reservas - ahorro + arrastre
  gastado: number;             // gastos variables + otros grupos - lo pagado con saldos asignados
  disponible: number;          // presupuestoGastable - gastado
  porDia: number | null;
  porSemana: number | null;
  ritmo: { gastoIdeal: number; desviacion: number } | null; // desviacion > 0: vas por encima
  limitesCategoria: CategoryLimitStatus[]; // solo con lo pagado con la cuenta
}

export interface CycleHistoryEntry {
  inicio: string;
  fin: string; // excluido
  offset: number;
  enCurso: boolean;
  ingresos: number;        // cobrados, sin los asignados a una categoría
  facturas: number;        // pagadas (tu parte)
  gastosVariables: number;
  otrosGrupos: number;     // 0 si no se cuentan
  pagadoConSaldos: number; // lo que pagaron los ingresos asignados a una categoría
  gastado: number;         // facturas + variables + otros grupos - pagadoConSaldos
  sobrante: number;        // ingresos - gastado (negativo: te pasaste)
}

export interface BudgetHistory {
  ahorroObjetivo: number;
  ciclos: CycleHistoryEntry[];      // del más antiguo al actual
  mediaSobrante: number | null;     // de los ciclos terminados
}

export const MAX_CICLOS_HISTORICO = 24;

export interface ForecastBill {
  recurrente_id: string;
  nombre: string;
  fecha: string;
  importe: number;
  estado: BillEstado;
  ultima: boolean;   // no vuelve a tocar después de este ciclo
  nueva: boolean;    // empieza en este ciclo (nunca en el ciclo en curso)
  deHucha?: number;  // lo que se paga con lo apartado en su hucha
  extra?: number;    // parte del importe que son pagos extra
  simulada?: boolean; // partida inventada en un escenario, no existe de verdad
}

export interface CycleForecastEntry {
  inicio: string;
  fin: string; // excluido
  offset: number;
  enCurso: boolean;
  ingresos: number;            // cobrados + previstos
  facturas: number;            // pagadas + pendientes, sin lo que sale de las huchas
  reservas: number;            // lo que se aparta en las huchas
  presupuestoGastable: number; // ingresos - facturas - reservas - ahorro
  gastado: number;             // lo que ya llevas (casi siempre 0 en ciclos futuros)
  disponible: number;          // presupuestoGastable - gastado
  partidas: ForecastBill[];    // todas las facturas del ciclo, por fecha
  temporales: ForecastBill[];  // las que tienen fecha de fin (préstamos, aplazamientos...)
}

export interface BudgetForecast {
  ahorroObjetivo: number;
  ciclos: CycleForecastEntry[]; // del actual en adelante
}

// El actual y los 12 siguientes: un año vista
export const MAX_CICLOS_PREVISION = 25;

/**
 * Un «¿y si…?» sobre la previsión: partidas que se quitan (por id), partidas inventadas
 * que se añaden y partidas que se retocan: su importe multiplicado por `escala` y sus fechas
 * movidas `meses` meses. No se guarda nada.
 */
export interface BudgetScenario {
  quitar?: unknown;
  nuevas?: unknown;
  cambiar?: unknown;
}

export interface ScenarioChange {
  escala: number;
  meses: number;
}

interface ResolvedScenario {
  quitar: Set<string>;
  nuevas: IRecurringItem[];
  cambiar: Map<string, ScenarioChange>;
}

export const MAX_ESCALA_ESCENARIO = 10;
export const MAX_MESES_ESCENARIO = 60;

export const MAX_PARTIDAS_ESCENARIO = 50;
const SCENARIO_FIELDS = ['tipo', 'nombre', 'importe', 'frecuencia', 'fechaInicio', 'fechaFin'] as const;

const normalize = (value: string) => value.trim().toLocaleLowerCase('es');

const RECURRING_FIELDS = ['tipo', 'nombre', 'importe', 'frecuencia', 'fechaInicio', 'fechaFin', 'categoria', 'activo', 'prorratear', 'prorrateoDesde', 'aviso', 'avisoDiasAntes', 'pagosEspeciales', 'categoriaDestino'] as const;
const INCOME_FIELDS = ['descripcion', 'monto', 'fecha'] as const;

const ymd = (date: Date) => date.toISOString().slice(0, 10);

/** Lo que pesa una factura en el ciclo: su importe menos lo que sale de la hucha. */
const netOf = (line: BudgetLine<BillEstado>) => round2(line.importe - (line.deHucha ?? 0));

/**
 * Se puede prorratear una factura no mensual (se reparte cada pago entre los ciclos hasta él)
 * o una mensual con fecha de fin, como un aplazamiento en cuotas (se reparte lo que queda del
 * plan entre los ciclos hasta la última cuota). Una mensual sin fin ya cae igual cada ciclo.
 */
export const canProrate = (item: { tipo?: unknown; frecuencia?: unknown; fechaFin?: unknown }) =>
  item.tipo === 'factura' && ((item.frecuencia ?? 'mensual') !== 'mensual' || !!item.fechaFin);

const CATEGORIA_DESTINO_ERROR = 'Solo un ingreso se puede asignar a una categoría';
const PRORRATEO_ERROR = 'Solo se pueden prorratear facturas que no sean mensuales o mensuales con fecha de fin';

/** Una factura se prorratea si lo pide, está activa y se puede prorratear. */
export const isProrated = (item: Pick<IRecurringItem, 'tipo' | 'frecuencia' | 'fechaFin' | 'activo' | 'prorratear' | 'prorrateoDesde'>) =>
  item.activo && !!item.prorratear && !!item.prorrateoDesde && canProrate(item);

type Movement = { _id: string; recurrente_id?: string; nombre: string; fecha: Date; importe: number };

/** Gastos que pagan una factura fija, con tu parte como importe. */
const billMovements = (expenses: IExpense[], userId: string): Movement[] =>
  expenses.filter(e => e.recurrente_id).map(e => ({
    _id: idOf(e._id), recurrente_id: idOf(e.recurrente_id), nombre: e.descripcion, fecha: e.fecha, importe: userShareOf(e, userId)
  }));
const inCycle = (date: Date, cycle: Cycle) => date >= cycle.inicio && date < cycle.fin;

/** El objetivo de ahorro que valía en ese ciclo: cambiarlo no toca los ciclos anteriores. */
const savingsGoalOn = (config: IGroupPresupuesto, cycle: Cycle): number =>
  [...(config.ahorroAnterior ?? [])]
    .sort((a, b) => a.hasta.localeCompare(b.hasta))
    .find(a => ymd(cycle.inicio) < a.hasta)?.importe ?? config.ahorroObjetivo;

/** Ingresos fijos asignados a una categoría, por id. */
const fundItemsOf = (items: IRecurringItem[]) =>
  new Map(items.filter(i => i.tipo === 'ingreso' && i.categoriaDestino?.trim()).map(i => [idOf(i._id), i]));

// Lo cobrado de un saldo asignado: cada entrada paga gastos desde su fecha (YYYY-MM-DD) hasta la de la siguiente
type FundInput = { recurrente_id: string; categoria: string; entradas: { fecha: string; importe: number }[] };
const dayOf = (date: Date | string) => ymd(toCalendarDate(date));

export class BudgetService {
  constructor(private readonly now: () => Date = () => new Date()) {}

  // ---------- Acceso ----------

  /** Grupo personal del que `userId` es miembro; si no, error. */
  private async getBudgetGroup(groupId: string, userId: string): Promise<IGroup> {
    if (!mongoose.isValidObjectId(groupId)) throw new AppError('Grupo no válido', 400);
    const group = await Group.findById(groupId);
    if (!group) throw new AppError('Grupo no encontrado', 404);
    if (!group.miembros.some(m => m.toString() === userId)) {
      throw new AppError('No perteneces a este grupo', 403);
    }
    if (group.tipo !== 'personal') {
      throw new AppError('El presupuesto solo está disponible en grupos personales', 400);
    }
    return group;
  }

  private async getOwnedRecurringItem(itemId: string, userId: string) {
    if (!mongoose.isValidObjectId(itemId)) throw new AppError('Partida no válida', 400);
    const item = await RecurringItem.findById(itemId);
    if (!item) throw new AppError('Partida recurrente no encontrada', 404);
    const group = await this.getBudgetGroup(item.grupo_id.toString(), userId);
    return { item, group };
  }

  private async getOwnedIncome(incomeId: string, userId: string) {
    if (!mongoose.isValidObjectId(incomeId)) throw new AppError('Ingreso no válido', 400);
    const income = await Income.findById(incomeId);
    if (!income) throw new AppError('Ingreso no encontrado', 404);
    await this.getBudgetGroup(income.grupo_id.toString(), userId);
    return income;
  }

  // ---------- Resumen del ciclo ----------

  async getSummary(groupId: string, userId: string, offset = 0, scenario?: ResolvedScenario, live = true): Promise<BudgetSummary> {
    if (!Number.isInteger(offset) || Math.abs(offset) > 120) throw new AppError('Ciclo no válido', 400);
    const group = await this.getBudgetGroup(groupId, userId);
    const config: IGroupPresupuesto = { ...PRESUPUESTO_POR_DEFECTO, ...(group.presupuesto ? JSON.parse(JSON.stringify(group.presupuesto)) : {}) };

    const today = todayIn('Europe/Madrid', this.now());
    const cycle = cycleContaining(today, config.diaInicioCiclo, offset);
    const fechaEnCiclo = { $gte: cycle.inicio, $lt: cycle.fin };

    const [stored, expenses, incomes] = await Promise.all([
      RecurringItem.find({ grupo_id: groupId }),
      Expense.find({ grupo_id: groupId, fecha: fechaEnCiclo }),
      Income.find({ grupo_id: groupId, fecha: fechaEnCiclo })
    ]);

    const items = scenario ? this.applyScenario(stored, scenario) : stored;
    const arrastre = await this.carryoverInto(groupId, userId, config, today, offset, live);

    const facturas = this.buildLines(items.filter(i => i.tipo === 'factura'), billMovements(expenses, userId), cycle, 'pagada', 'pendiente');
    const reservas = await this.applySinkingFunds(items, facturas, userId, config.diaInicioCiclo, cycle);

    const fundItems = fundItemsOf(items);
    const todosIngresos = this.buildLines(
      items.filter(i => i.tipo === 'ingreso'),
      incomes.map(i => ({
        _id: idOf(i._id), recurrente_id: i.recurrente_id ? idOf(i.recurrente_id) : undefined, nombre: i.descripcion, fecha: i.fecha, importe: i.monto
      })),
      cycle,
      'recibido',
      'previsto'
    );
    // En un ciclo futuro no se sabe qué quedará: antes puede entrar otro cobro
    const previo = await this.fundsBefore(groupId, userId, cycle.inicio <= today ? [...fundItems.keys()] : [], cycle.inicio, config.incluirOtrosGrupos);
    const isFundLine = (l: BudgetLine<IncomeEstado>) => !!l.recurrente_id && fundItems.has(l.recurrente_id);
    const ingresos = todosIngresos.filter(l => !isFundLine(l));
    const fundSources = [...fundItems.values()]
      .map(item => ({
        item,
        lineas: todosIngresos.filter(l => l.recurrente_id === idOf(item._id)),
        previas: previo.entradas.get(idOf(item._id)) ?? []
      }))
      .filter(f => f.lineas.length > 0 || f.previas.length > 0);

    const variables = expenses.filter(e => !e.recurrente_id);
    const gastosVariables = sum(variables.map(e => userShareOf(e, userId)));
    const otros = config.incluirOtrosGrupos ? await this.otherGroupsShare(groupId, userId, cycle) : null;
    const otrosGrupos = otros && { total: otros.total, grupos: otros.grupos };
    const candidates = [...variables, ...(otros?.expenses ?? [])];
    const categories = config.limitesCategoria.length || fundSources.length
      ? await this.expandCategories([...previo.gastos, ...candidates])
      : new Map();
    const funds = this.applyFunds(
      fundSources.map(({ item, lineas, previas }) => ({
        recurrente_id: idOf(item._id),
        categoria: item.categoriaDestino!.trim(),
        entradas: [...previas, ...lineas.filter(l => l.estado === 'recibido').map(l => ({ fecha: l.fecha, importe: l.importe }))]
      })),
      [...previo.gastos, ...candidates],
      categories,
      userId
    );
    const cubierto = sum(candidates.map(e => funds.covered.get(e) ?? 0));
    const saldosAsignados = {
      cubierto,
      lineas: fundSources.map(({ item, lineas }, i): AssignedFund => {
        const { periodo } = funds.saldos[i];
        const gastos = funds.saldos[i].gastos.filter(g => g.fecha >= ymd(cycle.inicio));
        const recibido = sum(lineas.filter(l => l.estado === 'recibido').map(l => l.importe));
        const previsto = sum(lineas.filter(l => l.estado === 'previsto').map(l => l.importe));
        return {
          recurrente_id: idOf(item._id),
          nombre: item.nombre,
          categoria: item.categoriaDestino!.trim(),
          importe: round2(recibido + previsto),
          recibido,
          previsto,
          gastado: sum(gastos.map(g => g.cubierto)),
          restante: periodo ? round2(periodo.importe - periodo.gastado) : 0,
          periodo,
          lineas,
          gastos
        };
      })
    };
    const limitesCategoria = this.categoryLimits(config.limitesCategoria, candidates, categories, funds.covered, userId);

    const ingresosTotal = sum(ingresos.map(l => l.importe));
    const facturasTotal = sum(facturas.map(netOf));
    const reservasTotal = sum(reservas.map(r => r.cuota));
    const ahorroObjetivo = savingsGoalOn(config, cycle);
    const presupuestoGastable = round2(ingresosTotal - facturasTotal - reservasTotal - ahorroObjetivo + (arrastre?.importe ?? 0));
    const gastado = round2(gastosVariables + (otrosGrupos?.total ?? 0) - cubierto);
    const disponible = round2(presupuestoGastable - gastado);

    const diasTotales = daysBetween(cycle.inicio, cycle.fin);
    const diasTranscurridos = Math.min(diasTotales, Math.max(0, daysBetween(cycle.inicio, today) + 1));
    const diasRestantes = diasTotales - diasTranscurridos + (diasTranscurridos > 0 && inCycle(today, cycle) ? 1 : 0);
    const isCurrent = inCycle(today, cycle);

    const porDia = diasRestantes > 0 ? round2(disponible / diasRestantes) : null;
    const porSemana = diasRestantes > 0 ? round2(disponible * Math.min(7, diasRestantes) / diasRestantes) : null;
    const gastoIdeal = round2(presupuestoGastable * diasTranscurridos / diasTotales);

    return {
      ciclo: { inicio: ymd(cycle.inicio), fin: ymd(cycle.fin), offset, diasTotales, diasTranscurridos, diasRestantes },
      configuracion: config,
      ingresos: {
        recibidos: sum(ingresos.filter(l => l.estado === 'recibido').map(l => l.importe)),
        previstos: sum(ingresos.filter(l => l.estado === 'previsto').map(l => l.importe)),
        total: ingresosTotal,
        lineas: ingresos
      },
      saldosAsignados,
      facturas: {
        pagadas: sum(facturas.filter(l => l.estado === 'pagada').map(netOf)),
        pendientes: sum(facturas.filter(l => l.estado === 'pendiente').map(netOf)),
        total: facturasTotal,
        deHucha: sum(facturas.map(l => l.deHucha ?? 0)),
        lineas: facturas
      },
      reservas: { total: reservasTotal, lineas: reservas },
      ahorroObjetivo,
      gastosVariables,
      otrosGrupos,
      arrastre,
      presupuestoGastable,
      gastado,
      disponible,
      porDia,
      porSemana,
      ritmo: isCurrent ? { gastoIdeal, desviacion: round2(gastado - gastoIdeal) } : null,
      limitesCategoria
    };
  }

  /**
   * Arrastre del ciclo anterior al ciclo `offset`. Si ya se decidió, cuenta lo guardado: pasar
   * al siguiente suma (o resta) lo que sobró; dejarlo en el ahorro, nada. En el ciclo actual
   * (`live`), si falta decidir y el ciclo anterior tuvo movimientos, sale pendiente: lo que
   * faltó se descuenta ya (ese dinero está gastado) y lo que sobró espera a que se decida.
   * El ciclo anterior se calcula sin `live`, así que solo mira su decisión guardada.
   */
  private async carryoverInto(
    groupId: string,
    userId: string,
    config: IGroupPresupuesto,
    today: Date,
    offset: number,
    live: boolean
  ): Promise<CarryoverStatus | null> {
    if (offset > 0) return null; // el ciclo anterior aún no ha acabado
    const prev = cycleContaining(today, config.diaInicioCiclo, offset - 1);
    const ciclo = { inicio: ymd(prev.inicio), fin: ymd(prev.fin) };
    const saved = await BudgetCarryover.findOne({ grupo_id: groupId, ciclo: ciclo.inicio });
    const current = live && offset === 0;

    if (saved) {
      const status: CarryoverStatus = {
        ciclo,
        saldo: saved.importe,
        destino: saved.destino,
        importe: saved.destino === 'siguiente' ? saved.importe : 0
      };
      if (current) {
        const now = (await this.getSummary(groupId, userId, offset - 1, undefined, false)).disponible;
        if (Math.abs(now - saved.importe) >= 0.01) status.saldoActual = now;
      }
      return status;
    }

    if (!current || config.arrastre === false) return null;
    const range = { $gte: prev.inicio, $lt: prev.fin };
    const [anyExpense, anyIncome] = await Promise.all([
      Expense.exists({ grupo_id: groupId, fecha: range }),
      Income.exists({ grupo_id: groupId, fecha: range })
    ]);
    if (!anyExpense && !anyIncome) return null; // aún no usabas el presupuesto
    const saldo = (await this.getSummary(groupId, userId, offset - 1, undefined, false)).disponible;
    if (Math.abs(saldo) < 0.01) return null;
    return { ciclo, saldo, destino: null, importe: saldo < 0 ? saldo : 0 };
  }

  /**
   * Decide qué hacer con lo que sobró o faltó en el ciclo anterior: 'siguiente' lo pasa al
   * ciclo actual (si faltó, lo descuenta) y 'ahorro' lo deja fuera (si sobró, se queda
   * ahorrado; si faltó, se cubre con ahorro). Guarda el saldo de ahora; repetirlo lo
   * actualiza. Con null se borra la decisión y vuelve a quedar pendiente.
   */
  async setCarryover(groupId: string, userId: string, destino: unknown): Promise<BudgetSummary> {
    const group = await this.getBudgetGroup(groupId, userId);
    const config: IGroupPresupuesto = { ...PRESUPUESTO_POR_DEFECTO, ...(group.presupuesto ? JSON.parse(JSON.stringify(group.presupuesto)) : {}) };
    const prev = cycleContaining(todayIn('Europe/Madrid', this.now()), config.diaInicioCiclo, -1);
    const filter = { grupo_id: groupId, ciclo: ymd(prev.inicio) };

    if (destino === null) {
      await BudgetCarryover.deleteOne(filter);
    } else {
      if (!CARRYOVER_DESTINOS.includes(destino as CarryoverDestino)) {
        throw new AppError(`destino debe ser ${CARRYOVER_DESTINOS.join(' o ')}`, 400);
      }
      const { disponible } = await this.getSummary(groupId, userId, -1, undefined, false);
      await BudgetCarryover.updateOne(
        filter,
        { $set: { importe: disponible, destino, fecha: this.now() } },
        { upsert: true }
      );
    }
    return this.getSummary(groupId, userId, 0);
  }

  /**
   * Los últimos `ciclos` ciclos (el actual incluido) con lo que pasó de verdad: lo cobrado,
   * las facturas pagadas y lo gastado. Lo previsto sin confirmar no cuenta. Se quitan los
   * ciclos iniciales sin ningún movimiento (antes de empezar a usar el presupuesto).
   */
  async getHistory(groupId: string, userId: string, ciclos = 6): Promise<BudgetHistory> {
    if (!Number.isInteger(ciclos) || ciclos < 1 || ciclos > MAX_CICLOS_HISTORICO) {
      throw new AppError(`El histórico admite de 1 a ${MAX_CICLOS_HISTORICO} ciclos`, 400);
    }
    const group = await this.getBudgetGroup(groupId, userId);
    const config: IGroupPresupuesto = { ...PRESUPUESTO_POR_DEFECTO, ...(group.presupuesto ? JSON.parse(JSON.stringify(group.presupuesto)) : {}) };

    const today = todayIn('Europe/Madrid', this.now());
    const cycles = Array.from({ length: ciclos }, (_, i) => cycleContaining(today, config.diaInicioCiclo, i - ciclos + 1));
    const range = { $gte: cycles[0].inicio, $lt: cycles[cycles.length - 1].fin };

    const otherGroups = config.incluirOtrosGrupos
      ? await Group.find({ miembros: userId, _id: { $ne: groupId }, tipo: { $ne: 'personal' } })
      : [];
    const [expenses, incomes, otherExpenses, incomeItems] = await Promise.all([
      Expense.find({ grupo_id: groupId, fecha: range }),
      Income.find({ grupo_id: groupId, fecha: range }),
      otherGroups.length ? Expense.find({ grupo_id: { $in: otherGroups.map(g => g._id) }, fecha: range }) : Promise.resolve([] as IExpense[]),
      RecurringItem.find({ grupo_id: groupId, tipo: 'ingreso' })
    ]);
    const fundItems = fundItemsOf(incomeItems ?? []);
    const fundOf = (income: IIncome) => (income.recurrente_id ? fundItems.get(idOf(income.recurrente_id)) : undefined);
    const variablesAll = [...expenses.filter(e => !e.recurrente_id), ...otherExpenses];
    const previo = await this.fundsBefore(groupId, userId, [...fundItems.keys()], cycles[0].inicio, config.incluirOtrosGrupos);
    // Solo lo cobrado de verdad en cada saldo asignado paga gastos. Se calcula con todos los ciclos
    // a la vez: un cobro puede pagar gastos del ciclo siguiente
    const funds = [...fundItems.values()].map(item => ({
      recurrente_id: idOf(item._id),
      categoria: item.categoriaDestino!.trim(),
      entradas: [
        ...(previo.entradas.get(idOf(item._id)) ?? []),
        ...incomes.filter(e => fundOf(e) === item).map(e => ({ fecha: dayOf(e.fecha), importe: e.monto }))
      ]
    })).filter(f => f.entradas.length > 0);
    const conSaldo = [...previo.gastos, ...variablesAll];
    const { covered } = this.applyFunds(funds, conSaldo, funds.length ? await this.expandCategories(conSaldo) : new Map(), userId);

    const entries = cycles.map((cycle, i): CycleHistoryEntry & { vacio: boolean } => {
      const mine = expenses.filter(e => inCycle(e.fecha, cycle));
      const others = otherExpenses.filter(e => inCycle(e.fecha, cycle));
      const cobrado = incomes.filter(e => inCycle(e.fecha, cycle));
      const facturas = sum(mine.filter(e => e.recurrente_id).map(e => userShareOf(e, userId)));
      const variables = mine.filter(e => !e.recurrente_id);
      const gastosVariables = sum(variables.map(e => userShareOf(e, userId)));
      const otrosGrupos = sum(others.map(e => userShareOf(e, userId)));
      const ingresos = sum(cobrado.filter(e => !fundOf(e)).map(e => e.monto));
      const pagadoConSaldos = sum([...variables, ...others].map(e => covered.get(e) ?? 0));
      const gastado = round2(facturas + gastosVariables + otrosGrupos - pagadoConSaldos);
      return {
        inicio: ymd(cycle.inicio),
        fin: ymd(cycle.fin),
        offset: i - ciclos + 1,
        enCurso: inCycle(today, cycle),
        ingresos,
        facturas,
        gastosVariables,
        otrosGrupos,
        pagadoConSaldos,
        gastado,
        sobrante: round2(ingresos - gastado),
        vacio: mine.length === 0 && cobrado.length === 0 && others.length === 0
      };
    });

    const first = entries.findIndex(e => !e.vacio || e.enCurso);
    const visible = entries.slice(first).map(({ vacio, ...entry }) => entry);
    const terminados = visible.filter(e => !e.enCurso);
    return {
      ahorroObjetivo: config.ahorroObjetivo,
      ciclos: visible,
      mediaSobrante: terminados.length ? round2(sum(terminados.map(e => e.sobrante)) / terminados.length) : null
    };
  }

  /**
   * El ciclo actual y los `ciclos - 1` siguientes con lo que toca según las partidas fijas:
   * cuánto te quedará para gastar en cada uno. Es el mismo cálculo que el resumen de cada
   * ciclo. Las facturas con fecha de fin se listan aparte para ver cuándo se acaban.
   */
  async getForecast(groupId: string, userId: string, ciclos = 6, scenario?: BudgetScenario): Promise<BudgetForecast> {
    if (!Number.isInteger(ciclos) || ciclos < 1 || ciclos > MAX_CICLOS_PREVISION) {
      throw new AppError(`La previsión admite de 1 a ${MAX_CICLOS_PREVISION} ciclos`, 400);
    }
    await this.getBudgetGroup(groupId, userId);
    // Las partidas inventadas se crean una vez, con el mismo id en todos los ciclos
    const resolved = scenario ? this.resolveScenario(scenario) : undefined;
    const [stored, summaries] = await Promise.all([
      RecurringItem.find({ grupo_id: groupId, tipo: 'factura' }),
      Promise.all(Array.from({ length: ciclos }, (_, offset) => this.getSummary(groupId, userId, offset, resolved)))
    ]);
    const items = resolved ? this.applyScenario(stored, resolved) : stored;
    const byId = new Map(items.map(i => [idOf(i._id), i]));
    const simuladas = new Set((resolved?.nuevas ?? []).map(i => idOf(i._id)));

    return {
      ahorroObjetivo: summaries[0].ahorroObjetivo,
      ciclos: summaries.map(s => {
        const cycleStart = toCalendarDate(s.ciclo.inicio);
        const cycleEnd = toCalendarDate(s.ciclo.fin);
        const enCurso = s.ciclo.offset === 0;
        const partidas = s.facturas.lineas.map(l => {
          const item = l.recurrente_id ? byId.get(l.recurrente_id) : undefined;
          let ultima = false;
          if (item?.fechaFin) {
            const afterEnd = new Date(toCalendarDate(item.fechaFin).getTime() + 24 * 60 * 60 * 1000);
            ultima = afterEnd <= cycleEnd || occurrencesInRange(item, { inicio: cycleEnd, fin: afterEnd }).length === 0;
          }
          const nueva = !enCurso && !!item?.fechaInicio && toCalendarDate(item.fechaInicio) >= cycleStart;
          return {
            recurrente_id: l.recurrente_id ?? '',
            nombre: l.nombre,
            fecha: l.fecha,
            importe: l.importe,
            estado: l.estado,
            ultima,
            nueva,
            ...(l.deHucha ? { deHucha: l.deHucha } : {}),
            ...(l.extra ? { extra: l.extra } : {}),
            ...(l.recurrente_id && simuladas.has(l.recurrente_id) ? { simulada: true } : {}),
            temporal: !!item?.fechaFin
          };
        });
        return {
          inicio: s.ciclo.inicio,
          fin: s.ciclo.fin,
          offset: s.ciclo.offset,
          enCurso,
          ingresos: s.ingresos.total,
          facturas: s.facturas.total,
          reservas: s.reservas.total,
          presupuestoGastable: s.presupuestoGastable,
          gastado: s.gastado,
          disponible: s.disponible,
          partidas: partidas.map(({ temporal, ...p }) => p),
          temporales: partidas.filter(p => p.temporal).map(({ temporal, ...p }) => p)
        };
      })
    };
  }

  /**
   * Valida un escenario: los ids a quitar y las partidas inventadas (tipo, nombre, importe,
   * frecuencia y fechas, sin hucha ni recordatorio), que se crean en memoria con un id nuevo.
   */
  private resolveScenario(scenario: BudgetScenario): ResolvedScenario {
    const { quitar = [], nuevas = [], cambiar = [] } = scenario;
    if (!Array.isArray(quitar) || !quitar.every(q => typeof q === 'string')) throw new AppError('quitar debe ser una lista de ids', 400);
    if (!Array.isArray(nuevas)) throw new AppError('nuevas debe ser una lista de partidas', 400);
    if (!Array.isArray(cambiar)) throw new AppError('cambiar debe ser una lista de cambios', 400);
    if (quitar.length > MAX_PARTIDAS_ESCENARIO || nuevas.length > MAX_PARTIDAS_ESCENARIO || cambiar.length > MAX_PARTIDAS_ESCENARIO) {
      throw new AppError(`Un escenario admite hasta ${MAX_PARTIDAS_ESCENARIO} partidas`, 400);
    }
    return {
      quitar: new Set(quitar),
      cambiar: new Map(cambiar.map(raw => {
        const { id, escala = 1, meses = 0 } = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
        if (typeof id !== 'string' || !id) throw new AppError('Cada cambio necesita el id de la partida', 400);
        if (typeof escala !== 'number' || !Number.isFinite(escala) || escala <= 0 || escala > MAX_ESCALA_ESCENARIO) {
          throw new AppError(`escala debe ser un número mayor que 0 y hasta ${MAX_ESCALA_ESCENARIO}`, 400);
        }
        if (!Number.isInteger(meses) || Math.abs(meses as number) > MAX_MESES_ESCENARIO) {
          throw new AppError(`meses debe ser un número entero entre -${MAX_MESES_ESCENARIO} y ${MAX_MESES_ESCENARIO}`, 400);
        }
        return [id, { escala, meses: meses as number }];
      })),
      nuevas: nuevas.map(raw => {
        const data: Record<string, unknown> = {};
        for (const key of SCENARIO_FIELDS) if (raw && typeof raw === 'object' && key in raw) data[key] = (raw as Record<string, unknown>)[key];
        const clean = this.validateRecurring(data, false);
        if (clean.fechaFin && (clean.fechaFin as Date) < (clean.fechaInicio as Date)) {
          throw new AppError('La fecha de fin no puede ser anterior a la de inicio', 400);
        }
        return {
          _id: new mongoose.Types.ObjectId(),
          frecuencia: 'mensual',
          ...clean,
          categoria: [],
          activo: true,
          prorratear: false
        } as unknown as IRecurringItem;
      })
    };
  }

  /**
   * Las partidas guardadas con el escenario aplicado: las quitadas, como inactivas; las
   * retocadas, con el importe escalado (también el de sus pagos especiales) y las fechas movidas.
   */
  private applyScenario(items: IRecurringItem[], scenario: ResolvedScenario): IRecurringItem[] {
    const kept = items.map(item => {
      const id = idOf(item._id);
      const cambio = scenario.cambiar.get(id);
      if (!scenario.quitar.has(id) && !cambio) return item;
      const plain = typeof item.toObject === 'function' ? item.toObject() : { ...item };
      if (scenario.quitar.has(id)) return { ...plain, activo: false } as IRecurringItem;
      const { escala, meses } = cambio!;
      const scale = (n: number) => round2(n * escala);
      const move = (date: Date) => shiftMonths(date, meses);
      return {
        ...plain,
        importe: scale(plain.importe),
        fechaInicio: move(plain.fechaInicio),
        fechaFin: plain.fechaFin ? move(plain.fechaFin) : plain.fechaFin,
        pagosEspeciales: plain.pagosEspeciales?.map((p: IPagoEspecial) => ({ ...p, importe: scale(p.importe), desde: move(p.desde), hasta: move(p.hasta) }))
      } as IRecurringItem;
    });
    return [...kept, ...scenario.nuevas];
  }

  /**
   * Las categorías de cada gasto, ya normalizadas: las suyas y, por cada alias suyo (del
   * mismo grupo o global), las principales de ese alias.
   */
  private async expandCategories(expenses: IExpense[]): Promise<Map<IExpense, Set<string>>> {
    const groupIds = [...new Set(expenses.map(e => idOf(e.grupo_id)))];
    const aliases = groupIds.length
      ? await CategoryAlias.find({ $or: [{ grupo_id: { $in: groupIds } }, { grupo_id: null }] }).lean()
      : [];
    return new Map(expenses.map(expense => {
      const own = new Set((expense.categoria ?? []).map(normalize));
      const cats = new Set(own);
      for (const alias of aliases) {
        if (alias.grupo_id && idOf(alias.grupo_id) !== idOf(expense.grupo_id)) continue;
        if (own.has(normalize(alias.alias))) alias.mainCategories.forEach(c => cats.add(normalize(c)));
      }
      return [expense, cats];
    }));
  }

  /**
   * Lo que puede quedar de los saldos asignados al llegar a `inicio`: el último cobro anterior de
   * cada uno (de hasta un año antes) y los gastos marcados desde entonces, que ya gastaron parte.
   */
  private async fundsBefore(groupId: string, userId: string, fundIds: string[], inicio: Date, incluirOtrosGrupos: boolean) {
    const entradas = new Map<string, FundInput['entradas']>();
    if (!fundIds.length) return { entradas, gastos: [] as IExpense[] };

    const cobros = (await Income.find({ grupo_id: groupId, recurrente_id: { $in: fundIds }, fecha: { $gte: shiftMonths(inicio, -12), $lt: inicio } }))
      .filter(i => i.recurrente_id && i.fecha < inicio);
    for (const id of fundIds) {
      const suyos = cobros.filter(i => idOf(i.recurrente_id) === id).map(i => ({ fecha: dayOf(i.fecha), importe: i.monto }));
      const ultimo = suyos.map(e => e.fecha).sort().pop();
      if (ultimo) entradas.set(id, suyos.filter(e => e.fecha === ultimo));
    }
    if (!entradas.size) return { entradas, gastos: [] as IExpense[] };

    const desde = toCalendarDate([...entradas.values()].map(e => e[0].fecha).sort()[0]);
    const otros = incluirOtrosGrupos
      ? await Group.find({ miembros: userId, _id: { $ne: groupId }, tipo: { $ne: 'personal' } })
      : [];
    const gastos = (await Expense.find({
      grupo_id: { $in: [groupId, ...otros.map(g => g._id)] },
      pagadoConSaldo: true,
      fecha: { $gte: desde, $lt: inicio }
    })).filter(e => e.pagadoConSaldo === true && e.fecha >= desde && e.fecha < inicio
      && !(e.recurrente_id && idOf(e.grupo_id) === groupId));
    return { entradas, gastos };
  }

  /**
   * Paga con los saldos asignados los gastos de su categoría marcados como pagados con ellos
   * (pagadoConSaldo true), por fecha. Cada gasto solo puede usar lo que queda del último cobro
   * que ya había entrado ese día; lo que sobrepasa sale de la cuenta. Solo se listan los marcados:
   * los demás gastos de la categoría salen de la cuenta como cualquier otro. Si un gasto cae en varios
   * saldos, va del primero al siguiente.
   */
  private applyFunds(funds: FundInput[], expenses: IExpense[], categories: Map<IExpense, Set<string>>, userId: string) {
    const covered = new Map<IExpense, number>();
    // Un periodo por cobro, del más antiguo al más reciente (los del mismo día van juntos)
    const saldos = funds.map(fund => {
      const periodos = [...new Set(fund.entradas.map(e => e.fecha))].sort().map(desde => ({
        desde,
        importe: sum(fund.entradas.filter(e => e.fecha === desde).map(e => e.importe)),
        gastado: 0
      }));
      return { periodos, periodo: periodos[periodos.length - 1] ?? null, gastos: [] as AssignedFundExpense[] };
    });
    if (!funds.length) return { covered, saldos };

    const sorted = [...expenses].sort((a, b) => new Date(a.fecha).getTime() - new Date(b.fecha).getTime());
    for (const expense of sorted) {
      if (expense.pagadoConSaldo !== true) continue;
      const share = round2(userShareOf(expense, userId));
      if (!share) continue;
      const cats = categories.get(expense) ?? new Set<string>();
      const dia = dayOf(expense.fecha);
      let left = share;
      let listed = false;
      funds.forEach((fund, i) => {
        if (!cats.has(normalize(fund.categoria))) return;
        const saldo = saldos[i];
        const periodo = saldo.periodos.filter(p => p.desde <= dia).pop();
        const take = periodo ? round2(Math.min(left, Math.max(0, periodo.importe - periodo.gastado))) : 0;
        // Cada gasto sale en el primer saldo de su categoría y en los demás que lo paguen
        if (listed && !take) return;
        listed = true;
        if (periodo) periodo.gastado = round2(periodo.gastado + take);
        left = round2(left - take);
        saldo.gastos.push({
          _id: idOf(expense._id),
          grupo_id: idOf(expense.grupo_id),
          descripcion: expense.descripcion,
          fecha: dia,
          importe: share,
          cubierto: take,
          pagadoConSaldo: true
        });
      });
      if (left < share) covered.set(expense, round2(share - left));
    }
    return { covered, saldos };
  }

  /**
   * Lo gastado del ciclo en cada categoría con límite: tus gastos variables (no las
   * facturas) y, si está activado, tu parte de los de otros grupos. Un gasto cuenta en
   * una categoría si la lleva o si lleva un alias suyo (del mismo grupo o global). Lo que
   * pagó un saldo asignado no cuenta: el límite es para el dinero de la cuenta.
   */
  private categoryLimits(
    limits: ILimiteCategoria[],
    expenses: IExpense[],
    categories: Map<IExpense, Set<string>>,
    covered: Map<IExpense, number>,
    userId: string
  ): CategoryLimitStatus[] {
    if (!limits.length) return [];

    const spent = new Map<string, number>(limits.map(l => [normalize(l.categoria), 0]));
    for (const expense of expenses) {
      const share = userShareOf(expense, userId) - (covered.get(expense) ?? 0);
      if (share <= 0) continue;
      for (const key of categories.get(expense) ?? []) if (spent.has(key)) spent.set(key, spent.get(key)! + share);
    }

    return limits.map(({ categoria, limite }) => {
      const gastado = round2(spent.get(normalize(categoria)) ?? 0);
      return { categoria, limite, gastado, restante: round2(limite - gastado), porcentaje: Math.round(gastado / limite * 100) };
    });
  }

  /**
   * Huchas de las facturas prorrateadas en `cycle`: marca en cada línea de factura cuánto se
   * paga con lo apartado (deHucha) y devuelve lo que se aparta este ciclo en cada hucha.
   */
  private async applySinkingFunds(
    items: IRecurringItem[],
    facturas: BudgetLine<BillEstado>[],
    userId: string,
    diaInicio: number,
    cycle: Cycle
  ): Promise<ReserveLine[]> {
    const prorated = items.filter(isProrated);
    if (!prorated.length) return [];

    const desde = new Date(Math.min(...prorated.map(i => cycleContaining(i.prorrateoDesde!, diaInicio).inicio.getTime())));
    if (desde >= cycle.fin) return [];
    const expenses = await Expense.find({
      recurrente_id: { $in: prorated.map(i => i._id) },
      fecha: { $gte: desde, $lt: cycle.fin }
    });
    const movements = billMovements(expenses, userId);

    return prorated.flatMap(item => {
      const fund = this.sinkingFund(item, movements, diaInicio, cycle);
      if (!fund) return [];
      facturas
        .filter(l => l.recurrente_id === idOf(item._id))
        .forEach((line, i) => { if (fund.cubiertos[i]) line.deHucha = fund.cubiertos[i]; });
      // Plan terminado y hucha vacía: ya no hay nada que enseñar
      if (!fund.proximoPago && !fund.cuota && !fund.saldo) return [];
      return [{ recurrente_id: idOf(item._id), nombre: item.nombre, cuota: fund.cuota, saldo: fund.saldo, proximoPago: fund.proximoPago }];
    });
  }

  /**
   * Recorre la hucha de una factura desde el ciclo en que se activó el prorrateo hasta
   * `target`. En cada ciclo aparta lo que falta para el próximo pago (importe estimado
   * menos lo que ya hay) repartido entre los ciclos que quedan hasta él, incluido el del
   * pago; así, si se activa tarde, se pone al día, y si un pago real sale más barato, lo
   * que sobra rebaja las cuotas siguientes. Los pagos (reales o, si no, el estimado) salen
   * de la hucha hasta donde llegue; el resto pesa en su ciclo como una factura normal.
   *
   * Una mensual con fecha de fin (cuotas de un aplazamiento) no mira solo el próximo pago:
   * reparte lo que queda del plan entre los ciclos hasta la última cuota, así que desde que
   * se activa aparta lo mismo cada ciclo y cada cuota sale entera de la hucha.
   */
  private sinkingFund(item: IRecurringItem, movements: Movement[], diaInicio: number, target: Cycle) {
    const first = cycleIndex(item.prorrateoDesde!, diaInicio);
    const last = cycleIndex(target.inicio, diaInicio);
    if (last < first) return null;

    const own = movements.filter(m => m.recurrente_id === idOf(item._id));
    const plan = item.frecuencia === 'mensual';
    // Hasta un año después del objetivo (el paso más largo es anual) o, en un plan, hasta su fin
    const horizon = plan && item.fechaFin ? Math.max(last + 13, cycleIndex(item.fechaFin, diaInicio) + 1) : last + 13;
    const dates = occurrencesInRange(item, { inicio: cycleAt(first, diaInicio).inicio, fin: cycleAt(horizon, diaInicio).inicio });
    const dateCycles = dates.map(d => cycleIndex(d, diaInicio));

    let saldo = 0;
    let cuota = 0;
    let lines: BudgetLine<BillEstado>[] = [];
    let cubiertos: number[] = [];
    for (let k = first; k <= last; k++) {
      const cycle = cycleAt(k, diaInicio);
      const next = dateCycles.findIndex(c => c >= k);
      if (next === -1) cuota = 0;
      else if (plan) {
        const restante = dates.slice(next).reduce((acc, d) => acc + paymentOn(item, d).importe, 0);
        cuota = Math.max(0, round2((restante - saldo) / (dateCycles[dateCycles.length - 1] - k + 1)));
      } else cuota = Math.max(0, round2((paymentOn(item, dates[next]).importe - saldo) / (dateCycles[next] - k + 1)));
      saldo = round2(saldo + cuota);
      lines = this.buildLines([item], own.filter(m => inCycle(m.fecha, cycle)), cycle, 'pagada', 'pendiente');
      cubiertos = lines.map(line => {
        const covered = round2(Math.min(saldo, line.importe));
        saldo = round2(saldo - covered);
        return covered;
      });
    }

    const pending = lines.findIndex(l => l.estado === 'pendiente');
    const after = dates.find((_, i) => dateCycles[i] > last);
    const proximoPago = pending !== -1
      ? { fecha: lines[pending].fecha, importe: lines[pending].importe, cubierto: cubiertos[pending] }
      : after ? { fecha: ymd(after), importe: round2(paymentOn(item, after).importe), cubierto: Math.min(saldo, round2(paymentOn(item, after).importe)) } : null;
    return { cuota, saldo, cubiertos, proximoPago };
  }

  /**
   * Mezcla lo que toca en el ciclo según las partidas activas con los movimientos
   * reales enlazados. Cada movimiento real "cubre" una fecha prevista de su partida;
   * las fechas que quedan sin cubrir salen como pendientes con el importe estimado.
   * Los movimientos reales cuentan aunque la partida ya no exista o esté inactiva.
   */
  private buildLines<E extends string>(
    items: IRecurringItem[],
    movements: Movement[],
    cycle: Cycle,
    doneState: E,
    pendingState: E
  ): BudgetLine<E>[] {
    // Lo ya pagado o cobrado sale con el nombre actual de su partida (si aún existe), no con
    // la descripción que se le puso al confirmarlo: así un cambio de nombre se ve en todo el ciclo
    const names = new Map(items.map(i => [idOf(i._id), i.nombre]));
    const lines: BudgetLine<E>[] = movements.map(m => ({
      recurrente_id: m.recurrente_id,
      nombre: (m.recurrente_id && names.get(m.recurrente_id)) || m.nombre,
      fecha: ymd(toCalendarDate(m.fecha)),
      importe: round2(m.importe),
      estado: doneState,
      movimiento_id: m._id
    }));

    for (const item of items.filter(i => i.activo)) {
      const covered = movements.filter(m => m.recurrente_id === idOf(item._id)).length;
      occurrencesInRange(item, cycle).slice(covered).forEach(date => {
        const { importe, extra } = paymentOn(item, date);
        lines.push({
          recurrente_id: idOf(item._id), nombre: item.nombre, fecha: ymd(date), importe: round2(importe), estado: pendingState, ...(extra ? { extra } : {})
        });
      });
    }

    return lines.sort((a, b) => a.fecha.localeCompare(b.fecha) || a.nombre.localeCompare(b.nombre));
  }

  /** Tu parte de los gastos del ciclo en tus grupos compartidos (no en otros personales). */
  private async otherGroupsShare(groupId: string, userId: string, cycle: Cycle) {
    const groups = await Group.find({ miembros: userId, _id: { $ne: groupId }, tipo: { $ne: 'personal' } });
    if (groups.length === 0) return { total: 0, grupos: [], expenses: [] };

    const expenses = await Expense.find({
      grupo_id: { $in: groups.map(g => g._id) },
      fecha: { $gte: cycle.inicio, $lt: cycle.fin }
    });

    const grupos = groups
      .map(g => ({
        _id: idOf(g._id),
        nombre: g.nombre,
        total: sum(expenses.filter(e => idOf(e.grupo_id) === idOf(g._id)).map(e => userShareOf(e, userId)))
      }))
      .filter(g => g.total > 0);

    return { total: sum(grupos.map(g => g.total)), grupos, expenses };
  }

  // ---------- Partidas recurrentes ----------

  private validateRecurring(data: Record<string, unknown>, partial: boolean) {
    const clean: Record<string, unknown> = {};
    for (const key of RECURRING_FIELDS) if (data[key] !== undefined) clean[key] = data[key];

    if (!partial) {
      for (const key of ['tipo', 'nombre', 'importe', 'fechaInicio'] as const) {
        if (clean[key] === undefined || clean[key] === '') throw new AppError(`Falta el campo ${key}`, 400);
      }
    }
    if (clean.tipo !== undefined && !['ingreso', 'factura'].includes(clean.tipo as string)) {
      throw new AppError('El tipo debe ser ingreso o factura', 400);
    }
    if (clean.importe !== undefined && !(Number(clean.importe) > 0)) throw new AppError('El importe debe ser mayor a 0', 400);
    if (clean.frecuencia !== undefined && !FRECUENCIAS.includes(clean.frecuencia as any)) {
      throw new AppError(`La frecuencia debe ser una de: ${FRECUENCIAS.join(', ')}`, 400);
    }
    for (const key of ['fechaInicio', 'fechaFin', 'prorrateoDesde'] as const) {
      if (clean[key] === null && key !== 'fechaInicio') continue; // null borra la fecha de fin, o la de la hucha (empieza hoy)
      if (clean[key] !== undefined) {
        if (Number.isNaN(new Date(clean[key] as string).getTime())) throw new AppError(`Fecha no válida en ${key}`, 400);
        clean[key] = toCalendarDate(clean[key] as string);
      }
    }
    if (clean.importe !== undefined) clean.importe = round2(Number(clean.importe));
    if (clean.categoria !== undefined && !Array.isArray(clean.categoria)) clean.categoria = [clean.categoria];
    if (clean.prorratear !== undefined) clean.prorratear = clean.prorratear === true || clean.prorratear === 'true';
    if (clean.aviso !== undefined) {
      clean.aviso = typeof clean.aviso === 'string' ? clean.aviso.trim() : ''; // vacío o null lo quita
      if ((clean.aviso as string).length > 200) throw new AppError('El recordatorio no puede pasar de 200 caracteres', 400);
    }
    if (clean.avisoDiasAntes !== undefined) {
      const dias = Number(clean.avisoDiasAntes);
      if (!Number.isInteger(dias) || dias < 0 || dias > 31) throw new AppError('Los días de antelación deben estar entre 0 y 31', 400);
      clean.avisoDiasAntes = dias;
    }
    if (clean.pagosEspeciales !== undefined) clean.pagosEspeciales = this.validateSpecials(clean.pagosEspeciales);
    if (clean.categoriaDestino !== undefined) {
      if (clean.categoriaDestino !== null && typeof clean.categoriaDestino !== 'string') {
        throw new AppError('categoriaDestino debe ser el nombre de una categoría', 400);
      }
      clean.categoriaDestino = ((clean.categoriaDestino as string | null) ?? '').trim(); // vacío o null lo quita
      if ((clean.categoriaDestino as string).length > 50) throw new AppError('La categoría no puede pasar de 50 caracteres', 400);
    }
    return clean;
  }

  /**
   * Pagos especiales: la lista entera (null o [] los quita). Cada tramo dice si cambia la
   * cuota, suma un extra o se salta el pago, entre qué fechas (incluidas), cuánto y, si hace
   * falta, su aviso.
   */
  private validateSpecials(value: unknown) {
    if (value === null) return [];
    if (!Array.isArray(value)) throw new AppError('pagosEspeciales debe ser una lista', 400);
    if (value.length > 50) throw new AppError('Una partida admite hasta 50 pagos especiales', 400);
    return value.map((raw, i) => {
      const p = (raw ?? {}) as Record<string, unknown>;
      const n = i + 1;
      if (!PAGO_ESPECIAL_TIPOS.includes(p.tipo as any)) throw new AppError(`Pago especial ${n}: el tipo debe ser cuota, extra o salto`, 400);
      const desde = new Date(p.desde as string);
      const hasta = new Date((p.hasta ?? p.desde) as string);
      if (Number.isNaN(desde.getTime()) || Number.isNaN(hasta.getTime())) throw new AppError(`Pago especial ${n}: fecha no válida`, 400);
      if (hasta < desde) throw new AppError(`Pago especial ${n}: la fecha final no puede ser anterior a la inicial`, 400);
      // Un «sin pago» no tiene importe ni aviso: ese día no hay nada que pagar ni recordar
      const salto = p.tipo === 'salto';
      if (!salto && !(Number(p.importe) > 0)) throw new AppError(`Pago especial ${n}: el importe debe ser mayor a 0`, 400);
      const aviso = !salto && typeof p.aviso === 'string' ? p.aviso.trim() : '';
      if (aviso.length > 200) throw new AppError(`Pago especial ${n}: el aviso no puede pasar de 200 caracteres`, 400);
      const dias = p.avisoDiasAntes === undefined || p.avisoDiasAntes === null ? undefined : Number(p.avisoDiasAntes);
      if (dias !== undefined && (!Number.isInteger(dias) || dias < 0 || dias > 31)) {
        throw new AppError(`Pago especial ${n}: los días de antelación deben estar entre 0 y 31`, 400);
      }
      return {
        tipo: p.tipo,
        desde: toCalendarDate(p.desde as string),
        hasta: toCalendarDate((p.hasta ?? p.desde) as string),
        importe: salto ? 0 : round2(Number(p.importe)),
        ...(aviso ? { aviso, ...(dias !== undefined ? { avisoDiasAntes: dias } : {}) } : {})
      };
    }).sort((a, b) => a.desde.getTime() - b.desde.getTime());
  }

  /**
   * Prorratear solo vale para facturas no mensuales o mensuales con fecha de fin (ver
   * canProrate). Al activarlo, la hucha empieza en el ciclo de hoy o en la fecha que se
   * pida (prorrateoDesde), que no puede ser pasada: no se puede haber apartado antes de
   * hoy. Sin cambios, se queda la fecha que tenía; al quitarlo se olvida.
   */
  private prorrateoStart(
    item: { tipo?: unknown; frecuencia?: unknown; fechaFin?: unknown; prorratear?: unknown; prorrateoDesde?: Date },
    wasProrated: boolean,
    requested?: Date | null
  ): Date | undefined {
    if (item.prorratear && !canProrate(item)) throw new AppError(PRORRATEO_ERROR, 400);
    if (!item.prorratear) return undefined;
    const today = todayIn('Europe/Madrid', this.now());
    const current = wasProrated ? item.prorrateoDesde : undefined;
    if (requested && requested.getTime() !== current?.getTime()) {
      if (requested < today) throw new AppError('La hucha no puede empezar antes de hoy', 400);
      return requested;
    }
    return requested === null || !current ? today : current;
  }

  /**
   * Los ingresos asignados a una categoría que pueden pagar los gastos que apuntes en este
   * grupo: los de tus presupuestos personales que cuentan este grupo (el mismo grupo personal,
   * o un compartido si ese presupuesto incluye otros grupos). Para cada uno, las categorías
   * (normalizadas) que caen en él: la suya y los alias de este grupo o globales que la tienen
   * como principal. Sirve para ofrecer «pagado con Cobee» al apuntar un gasto.
   */
  async fundsForExpenses(groupId: string, userId: string) {
    if (!mongoose.isValidObjectId(groupId)) throw new AppError('Grupo no válido', 400);
    const group = await Group.findById(groupId);
    if (!group) throw new AppError('Grupo no encontrado', 404);
    if (!group.miembros.some(m => m.toString() === userId)) throw new AppError('No perteneces a este grupo', 403);

    const budgets = group.tipo === 'personal'
      ? [group]
      : (await Group.find({ miembros: userId, tipo: 'personal' }))
        .filter(g => ({ ...PRESUPUESTO_POR_DEFECTO, ...(g.presupuesto ? JSON.parse(JSON.stringify(g.presupuesto)) : {}) }).incluirOtrosGrupos);
    if (!budgets.length) return [];

    const funds = (await RecurringItem.find({ grupo_id: { $in: budgets.map(g => g._id) }, tipo: 'ingreso' }))
      .filter(i => i.activo !== false && i.categoriaDestino?.trim());
    if (!funds.length) return [];

    const aliases = await CategoryAlias.find({ $or: [{ grupo_id: groupId }, { grupo_id: null }] }).lean();
    return funds.map(item => {
      const categoria = normalize(item.categoriaDestino!);
      const categorias = new Set([categoria]);
      for (const alias of aliases) {
        if (alias.mainCategories.some(c => normalize(c) === categoria)) categorias.add(normalize(alias.alias));
      }
      return { recurrente_id: idOf(item._id), nombre: item.nombre, categoria: item.categoriaDestino!.trim(), categorias: [...categorias] };
    });
  }

  async listRecurringItems(groupId: string, userId: string) {
    await this.getBudgetGroup(groupId, userId);
    return RecurringItem.find({ grupo_id: groupId }).sort({ tipo: 1, nombre: 1 });
  }

  async createRecurringItem(groupId: string, userId: string, data: Record<string, unknown>) {
    await this.getBudgetGroup(groupId, userId);
    const { prorrateoDesde, ...clean } = this.validateRecurring(data, false);
    if (clean.aviso === '') delete clean.aviso;
    if (clean.categoriaDestino === '') delete clean.categoriaDestino;
    if (clean.categoriaDestino && clean.tipo !== 'ingreso') throw new AppError(CATEGORIA_DESTINO_ERROR, 400);
    const desde = this.prorrateoStart(clean, false, prorrateoDesde as Date | null | undefined);
    return RecurringItem.create({ ...clean, ...(desde && { prorrateoDesde: desde }), grupo_id: groupId });
  }

  async updateRecurringItem(itemId: string, userId: string, data: Record<string, unknown>) {
    const { item } = await this.getOwnedRecurringItem(itemId, userId);
    const clean = this.validateRecurring(data, true);
    if (clean.fechaFin === null) {
      item.set('fechaFin', undefined);
      delete clean.fechaFin;
    }
    if (clean.aviso === '') {
      item.set('aviso', undefined);
      delete clean.aviso;
    }
    if (clean.categoriaDestino === '') {
      item.set('categoriaDestino', undefined);
      delete clean.categoriaDestino;
    }
    const wasProrated = !!item.prorratear;
    const { prorrateoDesde, ...rest } = clean;
    item.set(rest);
    item.set('prorrateoDesde', this.prorrateoStart(item, wasProrated, prorrateoDesde as Date | null | undefined));
    if (item.categoriaDestino && item.tipo !== 'ingreso') throw new AppError(CATEGORIA_DESTINO_ERROR, 400);
    await item.save();
    return item;
  }

  /** Borra la partida; los gastos e ingresos ya confirmados se quedan (son dinero real). */
  async deleteRecurringItem(itemId: string, userId: string) {
    const { item } = await this.getOwnedRecurringItem(itemId, userId);
    await RecurringItem.deleteOne({ _id: item._id });
    return item;
  }

  /**
   * Confirma una partida: para una factura crea el gasto que la paga; para un ingreso,
   * el ingreso cobrado. El importe real puede diferir del estimado (la luz nunca cuesta
   * lo mismo).
   */
  async confirmRecurringItem(
    itemId: string,
    userId: string,
    data: { monto?: number; fecha?: string }
  ): Promise<{ tipo: 'gasto'; data: IExpense } | { tipo: 'ingreso'; data: IIncome }> {
    const { item, group } = await this.getOwnedRecurringItem(itemId, userId);
    if (data.fecha !== undefined && Number.isNaN(new Date(data.fecha).getTime())) throw new AppError('Fecha no válida', 400);
    const fecha = data.fecha ? toCalendarDate(data.fecha) : todayIn('Europe/Madrid', this.now());
    const monto = data.monto !== undefined ? Number(data.monto) : paymentOn(item, fecha).importe;
    if (!(monto > 0)) throw new AppError('El monto debe ser mayor a 0', 400);

    if (item.tipo === 'factura') {
      const expense = await Expense.create({
        grupo_id: group._id,
        descripcion: item.nombre,
        monto: round2(monto),
        pagado_por: [userId],
        participantes: [userId],
        fecha,
        asume_gasto: false,
        categoria: item.categoria,
        recurrente_id: item._id
      });
      return { tipo: 'gasto', data: expense };
    }

    const income = await Income.create({
      grupo_id: group._id,
      descripcion: item.nombre,
      monto: round2(monto),
      fecha,
      recurrente_id: item._id,
      creado_por: userId
    });
    return { tipo: 'ingreso', data: income };
  }

  // ---------- Ingresos ----------

  private validateIncome(data: Record<string, unknown>, partial: boolean) {
    const clean: Record<string, unknown> = {};
    for (const key of INCOME_FIELDS) if (data[key] !== undefined) clean[key] = data[key];
    if (!partial) {
      for (const key of INCOME_FIELDS) {
        if (clean[key] === undefined || clean[key] === '') throw new AppError(`Falta el campo ${key}`, 400);
      }
    }
    if (clean.monto !== undefined) {
      if (!(Number(clean.monto) > 0)) throw new AppError('El monto debe ser mayor a 0', 400);
      clean.monto = round2(Number(clean.monto));
    }
    if (clean.fecha !== undefined) {
      if (Number.isNaN(new Date(clean.fecha as string).getTime())) throw new AppError('Fecha no válida', 400);
      clean.fecha = toCalendarDate(clean.fecha as string);
    }
    return clean;
  }

  async listIncomes(groupId: string, userId: string) {
    await this.getBudgetGroup(groupId, userId);
    return Income.find({ grupo_id: groupId }).sort({ fecha: -1 });
  }

  async createIncome(groupId: string, userId: string, data: Record<string, unknown>) {
    await this.getBudgetGroup(groupId, userId);
    return Income.create({ ...this.validateIncome(data, false), grupo_id: groupId, creado_por: userId });
  }

  async updateIncome(incomeId: string, userId: string, data: Record<string, unknown>) {
    const income = await this.getOwnedIncome(incomeId, userId);
    income.set(this.validateIncome(data, true));
    await income.save();
    return income;
  }

  async deleteIncome(incomeId: string, userId: string) {
    const income = await this.getOwnedIncome(incomeId, userId);
    await Income.deleteOne({ _id: income._id });
    return income;
  }
}
