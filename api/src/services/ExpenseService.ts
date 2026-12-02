import Expense, { IExpense } from '../models/Expense';
import Group, { IBalance } from '../models/Group';
import User from '../models/User';
import DebtTransaction, { ISettleGroupDebts } from '../models/DebtTransaction';
import CategoryAlias from '../models/CategoryAlias';
import { AppError } from '../utils/AppError';
import mongoose from 'mongoose'; // Import mongoose

// Gastos creados por otra aplicación (documentation/01-gasto-desde-la-compra.md)
const ORIGEN_APP_RE = /^[a-z0-9-]{1,30}$/;
export const MAX_ORIGEN_REF = 100;

/** Valida el `origen` de un gasto: ausente, o `{ app, ref }`. */
export const parseOrigen = (origen: unknown): { app: string; ref: string } | undefined => {
  if (origen === undefined || origen === null) return undefined;
  const { app, ref } = (typeof origen === 'object' ? origen : {}) as Record<string, unknown>;
  if (typeof app !== 'string' || !ORIGEN_APP_RE.test(app) || typeof ref !== 'string' || !ref || ref.length > MAX_ORIGEN_REF) {
    throw new AppError(
      `origen debe ser { app, ref }: app con minúsculas, números o guiones (hasta 30) y ref de hasta ${MAX_ORIGEN_REF} caracteres`,
      400
    );
  }
  return { app, ref };
};

/** Ref de cada artículo de un ticket: el de la compra con su número (`<ref>#1`, `<ref>#2`...). */
export const itemRef = (ref: string, n: number) => `${ref}#${n}`;

const escapeRegex = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

type NewExpense = Partial<IExpense> & { assumeExpense?: boolean };

const isDuplicateKey = (error: unknown) => (error as { code?: number }).code === 11000;

export class ExpenseService {
  /** Valida un gasto nuevo contra su grupo y devuelve el documento que se guarda. */
  private buildExpense(data: NewExpense, userId: string, group: { miembros: mongoose.Types.ObjectId[] }) {
    const origen = parseOrigen(data.origen);
    const payerIds = data.pagado_por || [userId];
    if (!Array.isArray(payerIds) || payerIds.length === 0) {
      throw new AppError('El campo pagado_por debe ser un array de IDs de usuario y no puede estar vacío.', 400);
    }
  
    // Regla: Todos los usuarios que pagan deben ser miembros
    const allPayersAreMembers = payerIds.every(pId => group.miembros.some(m => m.toString() === pId.toString()));
    if (!allPayersAreMembers) {
      throw new AppError('Todos los usuarios que pagan deben pertenecer al grupo.', 403);
    }

    // Regla: Monto > 0
    if (data.monto !== undefined && data.monto <= 0) throw new AppError('El monto debe ser mayor a 0', 400);

    let participantes;
    if (data.assumeExpense) {
      // El que paga asume el gasto completo, es el único participante.
      participantes = payerIds;
    } else if (data.participantes && data.participantes.length > 0) {
      // Se han especificado participantes
      participantes = data.participantes;
    } else {
      // Si no se especifican participantes, son todos los del grupo
      participantes = group.miembros;
    }

    return {
      ...data,
      pagado_por: payerIds,
      participantes,
      asume_gasto: data.assumeExpense || false,
      // Solo se guarda si se pagó con el ingreso asignado a su categoría (p. ej. Cobee)
      pagadoConSaldo: (data as { pagadoConSaldo?: unknown }).pagadoConSaldo === true ? true : undefined,
      origen
    };
  }

  private async findGroup(grupoId: unknown) {
    const group = await Group.findById(grupoId);
    if (!group) throw new AppError('Grupo no encontrado', 404);
    return group;
  }

  async createExpense(data: NewExpense, userId: string): Promise<IExpense> {
    const group = await this.findGroup(data.grupo_id);
    return Expense.create(this.buildExpense(data, userId, group));
  }

  /**
   * Crea el gasto, o con un `origen` que ya está en el grupo devuelve el que había (`duplicado`):
   * otra aplicación puede reintentar la misma petición sin duplicarlo. La primera versión gana.
   */
  async createOrFindExpense(
    data: NewExpense,
    userId: string
  ): Promise<{ expense: IExpense; duplicado: boolean }> {
    const origen = parseOrigen(data.origen);
    if (!origen) return { expense: await this.createExpense(data, userId), duplicado: false };

    const filter = { grupo_id: data.grupo_id, 'origen.app': origen.app, 'origen.ref': origen.ref };
    const existing = await Expense.findOne(filter);
    if (existing) return { expense: existing, duplicado: true };
    try {
      return { expense: await this.createExpense(data, userId), duplicado: false };
    } catch (error) {
      // Dos peticiones iguales a la vez: el índice único deja pasar una y se devuelve esa
      if (isDuplicateKey(error)) {
        const winner = await Expense.findOne(filter);
        if (winner) return { expense: winner, duplicado: true };
      }
      throw error;
    }
  }

  /**
   * Los gastos que otra aplicación ya creó con ese `origen` en el grupo: el gasto con ese `ref` o
   * los artículos de un ticket (`<ref>#n`), en el orden en que se crearon.
   */
  async findByOrigen(grupoId: IExpense['grupo_id'] | string, origen: { app: string; ref: string }): Promise<IExpense[]> {
    return Expense.find({
      grupo_id: grupoId,
      'origen.app': origen.app,
      $or: [{ 'origen.ref': origen.ref }, { 'origen.ref': new RegExp(`^${escapeRegex(origen.ref)}#\\d+$`) }]
    }).sort({ _id: 1 });
  }

  /**
   * Crea de una vez varios gastos del mismo grupo (los artículos de un ticket). Con `origen`, si
   * ya hay gastos suyos en el grupo los devuelve (`duplicado`) sin crear nada.
   */
  async createOrFindExpenses(
    datas: NewExpense[],
    userId: string,
    origen?: { app: string; ref: string }
  ): Promise<{ expenses: IExpense[]; duplicado: boolean }> {
    const grupoId = datas[0]?.grupo_id;
    if (!grupoId) throw new AppError('Falta el grupo', 400);
    if (origen) {
      const existing = await this.findByOrigen(grupoId, origen);
      if (existing.length) return { expenses: existing, duplicado: true };
    }
    const group = await this.findGroup(grupoId);
    const docs = datas.map(data => this.buildExpense(data, userId, group));
    try {
      // En orden: si otra petición igual ganó la carrera, falla el primero y no se guarda ninguno
      return { expenses: await Expense.insertMany(docs, { ordered: true }) as unknown as IExpense[], duplicado: false };
    } catch (error) {
      if (origen && isDuplicateKey(error)) {
        const winners = await this.findByOrigen(grupoId, origen);
        if (winners.length) return { expenses: winners, duplicado: true };
      }
      throw error;
    }
  }

  async getExpensesByGroup(groupId: string, categories?: string[]): Promise<IExpense[]> {
    let query: any = { grupo_id: groupId };

    if (categories && categories.length > 0) {
      // Solo los alias de este grupo (o los globales): los de otros grupos no cuentan
      const relatedAliases = await CategoryAlias.find({
        mainCategories: { $in: categories },
        $or: [{ grupo_id: groupId }, { grupo_id: null }]
      }).select('alias');
      const aliasCategories = relatedAliases.map(ca => ca.alias);

      // Include the filter itself and all its aliases
      const categoriesToFilter = [...categories, ...aliasCategories];
      query.categoria = { $in: categoriesToFilter };
    }
    
    return Expense.find(query)
      .populate('pagado_por', 'nombre _id')
      .populate('participantes', 'nombre');
  }

  async getGlobalExpenses(userId: string, categories?: string[]): Promise<any[]> {
    // Solo grupos compartidos: los personales son un presupuesto aparte y no cuentan en "tu parte"
    const userGroups = await Group.find({ miembros: userId, tipo: { $ne: 'personal' } });
    const groupIds = userGroups.map(g => g._id);

    let query: any = { 
      grupo_id: { $in: groupIds }, 
      participantes: userId 
    };

    if (categories && categories.length > 0) {
      // Cada gasto, con los alias de su propio grupo (y los globales)
      const relatedAliases = await CategoryAlias.find({
        mainCategories: { $in: categories },
        $or: [{ grupo_id: { $in: groupIds } }, { grupo_id: null }]
      }).select('alias grupo_id');
      const globalAliases = relatedAliases.filter(ca => !ca.grupo_id).map(ca => ca.alias);
      delete query.grupo_id;
      query.$or = groupIds.map(groupId => ({
        grupo_id: groupId,
        categoria: {
          $in: [
            ...categories,
            ...globalAliases,
            ...relatedAliases.filter(ca => ca.grupo_id && String(ca.grupo_id) === String(groupId)).map(ca => ca.alias)
          ]
        }
      }));
      if (groupIds.length === 0) query.grupo_id = { $in: [] };
    }

    const expensesInUserGroups = await Expense.find(query)
      .populate('grupo_id', 'nombre')
      .populate('participantes', '_id')
      .populate('pagado_por', 'nombre _id');

    const globalExpenses = expensesInUserGroups.map(expense => {
      const expenseObject = expense.toObject();
      let userShare = 0;

      const payers = (Array.isArray(expenseObject.pagado_por) ? expenseObject.pagado_por : [expenseObject.pagado_por]).map(p => (p as any)._id.toString());
      const isPayer = payers.includes(userId);
      
      if (expenseObject.asume_gasto) {
        if (isPayer) {
          userShare = expenseObject.monto / payers.length;
        } else {
          userShare = 0; // Not a payer, so their share is 0
        }
      } else {
        userShare = expenseObject.monto / expenseObject.participantes.length;
      }

      return {
        ...expenseObject,
        monto: userShare,
        original_monto: expenseObject.monto,
        grupo_nombre: (expenseObject.grupo_id as any)?.nombre || 'Grupo Desconocido',
      };
    });

    return globalExpenses.filter(e => e.monto > 0);
  }

  async getGroupBalance(groupId: string): Promise<{ balances: IBalance[]}> {
    const { balances, allUserIds, expenses } = await this._getInitialBalancesAndUsers(groupId);
    this._calculateExpenseBalances(expenses, balances);
    await this._incorporateDebtTransactions(groupId, balances, allUserIds);

    const finalBalances = await this._formatFinalBalances(allUserIds, balances);
    return { balances: finalBalances };
  }

  private async _getInitialBalancesAndUsers(groupId: string): Promise<{ balances: { [userId: string]: number }, allUserIds: Set<string>, expenses: IExpense[], group: any }> {
    const group = await Group.findById(groupId);
    if (!group) {
      throw new AppError('Grupo no encontrado', 404);
    }
    const expenses = await Expense.find({ grupo_id: groupId });

    const balances: { [userId: string]: number } = {};
    const allUserIds = new Set<string>();

    // Initialize balances for all current members
    group.miembros.forEach(memberId => {
      const id = memberId.toString();
      balances[id] = 0;
      allUserIds.add(id);
    });

    // Collect all users involved in expenses, even if they left the group
    for (const expense of expenses) {
      if (Array.isArray(expense.pagado_por)) {
        expense.pagado_por.forEach(p => allUserIds.add(p.toString()));
      } else {
        allUserIds.add((expense.pagado_por as any).toString());
      }
      expense.participantes.forEach(p => allUserIds.add(p.toString()));
    }
    
    // Ensure all involved users are in the balance sheet
    allUserIds.forEach(id => {
      balances[id] ??= 0;
    });

    return { balances, allUserIds, expenses, group };
  }

  private _calculateExpenseBalances(expenses: IExpense[], balances: { [userId: string]: number }): void {
    for (const expense of expenses) {
      if (expense.asume_gasto) {
        continue;
      }

      const amountInCents = Math.round(expense.monto * 100);
      const numParticipants = expense.participantes.length;

      if (numParticipants === 0) continue;

      if (Array.isArray(expense.pagado_por)) {
        const numPayers = expense.pagado_por.length;
        if (numPayers > 0) {
          const amountPerPayer = Math.floor(amountInCents / numPayers);
          let remainder = amountInCents % numPayers;
          
          expense.pagado_por.forEach((payerId, index) => {
            let credit = amountPerPayer;
            if (remainder > 0) {
              credit += 1;
              remainder--;
            }
            balances[payerId.toString()] += credit;
          });
        }
      } else {
        // Fallback for legacy expenses with a single payer
        const payerId = (expense.pagado_por as any).toString();
        balances[payerId] += amountInCents;
      }
      
      // Distribute the cost among participants
      const shareInCents = Math.floor(amountInCents / numParticipants);
      let remainder = amountInCents % numParticipants;

      for (const participantId of expense.participantes) {
        const pid = participantId.toString();
        let cost = shareInCents;
        if (remainder > 0) {
          cost += 1;
          remainder--;
        }
        balances[pid] -= cost;
      }
    }
  }

    private async _incorporateDebtTransactions(groupId: string, balances: { [userId: string]: number }, allUserIds: Set<string>): Promise<void> {
      const debtTransactions = await DebtTransaction.find({ group: new mongoose.Types.ObjectId(groupId) } as any);
      for (const dt of debtTransactions) {
        const fromUser = dt.from.toString();
        const toUser = dt.to.toString();
        const amountInCents = Math.round(dt.amount * 100);
  
        // 'fromUser' is the payer, their balance should increase (they are settling a debt).
        if (balances[fromUser] === undefined) {
          balances[fromUser] = amountInCents;
        } else {
          balances[fromUser] += amountInCents;
        }
  
        // 'toUser' is the receiver, their balance should decrease (their credit is being paid off).
        if (balances[toUser] === undefined) {
          balances[toUser] = -amountInCents;
        } else {
          balances[toUser] -= amountInCents;
        }
        allUserIds.add(fromUser);
        allUserIds.add(toUser);
      }
    }
  private async _formatFinalBalances(allUserIds: Set<string>, balances: { [userId: string]: number }): Promise<IBalance[]> {
    const users = await User.find({ _id: { $in: Array.from(allUserIds) } }).select('nombre email');
    const userMap = new Map(users.map(u => [u._id.toString(), u]));

    return Array.from(allUserIds).map(userId => {
      const user = userMap.get(userId);
      return {
        id: userId,
        nombre: user?.nombre ?? 'Usuario Desconocido',
        email: user?.email ?? '',
        balance: (balances[userId] || 0) / 100,
      };
    });
  }

  async settleGroupDebts(
    groupId: string
  ): Promise<ISettleGroupDebts> {
    const { balances: memberDetails } = await this.getGroupBalance(groupId);

    // Filter out members who are not part of the group or have 0 balance after adjustments
    const membersInCents = memberDetails.map(member => ({
      id: member.id,
      nombre: member.nombre,
      balance: Math.round(member.balance * 100), // Convert to cents, as getGroupBalance returns in dollars
    })).filter(m => m.balance !== 0);

    const debtors = membersInCents.filter(m => m.balance < 0);
    const creditors = membersInCents.filter(m => m.balance > 0);

    // Ordenar deudores de mayor a menor deuda y acreedores de mayor a menor crédito.
    debtors.sort((a, b) => a.balance - b.balance);
    creditors.sort((a, b) => b.balance - a.balance);

    const transactions: { from: { id: string; nombre: string; }; to: { id: string; nombre: string; }; amount: number; }[] = [];
    let debtorIndex = 0;
    let creditorIndex = 0;

    // Este algoritmo liquida las deudas de forma codiciosa para minimizar el número de transacciones.
    while (debtorIndex < debtors.length && creditorIndex < creditors.length) {
      const debtor = debtors[debtorIndex];
      const creditor = creditors[creditorIndex];

      const amountToSettle = Math.min(-debtor.balance, creditor.balance);

      transactions.push({
        from: { id: debtor.id, nombre: debtor.nombre },
        to: { id: creditor.id, nombre: creditor.nombre },
        amount: amountToSettle / 100,
      });

      // Actualizar saldos con el monto liquidado.
      debtor.balance += amountToSettle;
      creditor.balance -= amountToSettle;

      // Si el saldo de un deudor se liquida, pasar al siguiente.
      if (debtor.balance === 0) {
        debtorIndex++;
      }
      // Si el saldo de un acreedor se liquida, pasar al siguiente.
      if (creditor.balance === 0) {
        creditorIndex++;
      }
    }

    return { transactions };
  }

  async updateExpense(expenseId: string, data: Partial<IExpense>): Promise<IExpense | null> {
    const expense = await Expense.findById(expenseId);
    if (!expense) {
      throw new AppError('Gasto no encontrado', 404);
    }
    
    // Allow updating only certain fields
    if (data.descripcion !== undefined) { // Check for undefined to allow empty string
      expense.descripcion = data.descripcion;
    }
    if (data.monto !== undefined) {
      if (data.monto <= 0) throw new AppError('El monto debe ser mayor a 0', 400);
      expense.monto = data.monto;
    }
    if (data.categoria !== undefined) { // Check for undefined to allow empty array
      expense.categoria = data.categoria;
    }
    if (data.fecha !== undefined) {
      expense.fecha = data.fecha;
    }
    if (data.localization !== undefined) {
      expense.localization = data.localization;
    }
    if (data.participantes !== undefined) {
      expense.participantes = data.participantes;
    }
    if (data.pagado_por !== undefined) {
      expense.pagado_por = Array.isArray(data.pagado_por) ? data.pagado_por : [data.pagado_por];
    }
    if (data.asume_gasto !== undefined) {
      expense.asume_gasto = data.asume_gasto;
    }
    // true: pagado con el ingreso asignado a su categoría; false o null lo devuelve a la cuenta
    const pagadoConSaldo = (data as { pagadoConSaldo?: unknown }).pagadoConSaldo;
    if (pagadoConSaldo === true) expense.pagadoConSaldo = true;
    else if (pagadoConSaldo === false || pagadoConSaldo === null) expense.set('pagadoConSaldo', undefined);

    await expense.save();
    return expense;
  }

  async bulkUpdate(expenseIds: string[], updateData: Partial<IExpense>): Promise<void> {
    if (!expenseIds || expenseIds.length === 0) {
      throw new AppError('No se proporcionaron IDs de gastos para actualizar.', 400);
    }

    // We need to be careful about what we allow to be updated.
    // For example, we might not want to allow changing the group.
    const allowedUpdates: (keyof IExpense)[] = ['categoria', 'pagado_por', 'fecha', 'participantes', 'asume_gasto', 'localization', 'grupo_id'];
    const finalUpdateData: Partial<IExpense> = {};


    for (const key of Object.keys(updateData)) {
        if (allowedUpdates.includes(key as keyof IExpense)) {
            (finalUpdateData as any)[key] = (updateData as any)[key];
        }
    }

    if (Object.keys(finalUpdateData).length === 0) {
      throw new AppError('No hay datos válidos para actualizar.', 400);
    }

    await Expense.updateMany(
      { _id: { $in: expenseIds } },
      { $set: finalUpdateData }
    );
  }


  

    async deleteExpense(expenseId: string): Promise<void> {

      const expense = await Expense.findById(expenseId);

      if (!expense) {

        throw new AppError('Gasto no encontrado', 404);

      }

  

      await expense.deleteOne();

    }

  

    /** Categorías usadas en los grupos indicados (ya comprobados como del usuario). */
    async getExpenseCategories(groupIds: string[]): Promise<{ category: string, count: number }[]> {
      const matchStage = { grupo_id: { $in: groupIds.map(id => new mongoose.Types.ObjectId(id)) } };

      const categories = await Expense.aggregate([
        { $match: matchStage },
        { $unwind: "$categoria" },
        { $match: { categoria: { $nin: [null, ""] } } },
        { $group: { _id: "$categoria", count: { $sum: 1 } } },
        { $sort: { count: -1, _id: 1 } },
        { $project: { _id: 0, category: "$_id", count: 1 } }
      ]);
      return categories;
    }

    /** Lugares usados en los grupos indicados (ya comprobados como del usuario). */
    async getExpenseLocations(groupIds: string[]): Promise<{ localization: string, count: number }[]> {
      const locations = await Expense.aggregate([
        { $match: { grupo_id: { $in: groupIds.map(id => new mongoose.Types.ObjectId(id)) }, localization: { $nin: [null, ""] } } },
        { $group: { _id: "$localization", count: { $sum: 1 } } },
        { $sort: { count: -1, _id: 1 } },
        { $project: { _id: 0, localization: "$_id", count: 1 } }
      ]);
      return locations;
    }

    async getChartExpenses(
      groupId: string,
      startDate?: string,
      endDate?: string,
      weekdays?: number[],
      categories?: string[],
      localization?: string
    ): Promise<{ date: string; totalAmount: number; category?: string }[]> {
      const match: any = { grupo_id: new mongoose.Types.ObjectId(groupId) };

      if (startDate || endDate) {
        match.fecha = {};
        if (startDate) {
          match.fecha.$gte = new Date(startDate);
        }
        if (endDate) {
          const end = new Date(endDate);
          end.setHours(23, 59, 59, 999); // Include the whole end day
          match.fecha.$lte = end;
        }
      }

      if (weekdays && weekdays.length > 0) {
        const mongoWeekdays = weekdays.map(day => (day === 0 ? 1 : day + 1));
        match.$expr = {
          $in: [{ $dayOfWeek: "$fecha" }, mongoWeekdays]
        };
      }

      if (localization) {
        // Texto literal, sin distinguir mayúsculas: «(» no debe dar un error de regex
        const escaped = localization.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        match.localization = { $regex: escaped, $options: 'i' };
      }

      // Con categorías: una serie por categoría elegida (sus alias incluidos)
      let seriesPipeline: any[] | null = null;
      if (categories && categories.length > 0) {
        // Fetch all aliases that belong to the selected main categories
        const aliases = await CategoryAlias.find({
          mainCategories: { $in: categories },
          $or: [{ grupo_id: groupId }, { grupo_id: null }]
        }).lean();
        
        // Map: category/alias -> Array of selected main categories it belongs to
        const catToSelected: Record<string, string[]> = {};
        
        // Every selected category belongs to itself
        categories.forEach(c => {
          catToSelected[c] = [c];
        });
        
        // Every alias belongs to its selected main categories
        aliases.forEach(a => {
          const relatedSelected = a.mainCategories.filter(mc => categories.includes(mc));
          if (relatedSelected.length > 0) {
            catToSelected[a.alias] = [...new Set([...(catToSelected[a.alias] || []), ...relatedSelected])];
          }
        });

        const allRelevantCategories = Object.keys(catToSelected);
        match.categoria = { $in: allRelevantCategories };

        seriesPipeline = [
          { $match: match },
          // Create a field 'matchedSelected' which is an array of unique selected main categories this expense belongs to
          {
            $addFields: {
              matchedSelected: {
                $reduce: {
                  input: { $ifNull: ["$categoria", []] },
                  initialValue: [],
                  in: {
                    $setUnion: [
                      "$$value",
                      {
                        $switch: {
                          branches: allRelevantCategories.map(cat => ({
                            case: { $eq: ["$$this", cat] },
                            then: catToSelected[cat]
                          })),
                          default: []
                        }
                      }
                    ]
                  }
                }
              }
            }
          },
          // Unwind the matched categories to create one entry per line in the chart
          { $unwind: "$matchedSelected" },
          {
            $group: {
              _id: {
                date: { $dateToString: { format: "%Y-%m-%d", date: "$fecha" } },
                category: "$matchedSelected"
              },
              totalAmount: { $sum: "$monto" }
            }
          },
          { $sort: { "_id.date": 1, "_id.category": 1 } },
          {
            $project: {
              _id: 0,
              date: "$_id.date",
              category: "$_id.category",
              totalAmount: "$totalAmount"
            }
          }
        ];
      }

      const dayTotalsPipeline: any[] = [
        { $match: match },
        {
          $group: {
            _id: { $dateToString: { format: "%Y-%m-%d", date: "$fecha" } },
            totalAmount: { $sum: "$monto" }
          }
        },
        { $sort: { _id: 1 } },
        {
          $project: {
            _id: 0,
            date: "$_id",
            totalAmount: "$totalAmount"
          }
        }
      ];

      if (!seriesPipeline) return Expense.aggregate(dayTotalsPipeline);

      // Además, el total por día con cada gasto una sola vez (filas sin `category`): un gasto en dos
      // de las categorías elegidas sale en las dos líneas, pero no debe sumar dos veces en el total
      const [series, dayTotals] = await Promise.all([Expense.aggregate(seriesPipeline), Expense.aggregate(dayTotalsPipeline)]);
      return [...series, ...dayTotals];
    }


  }

  