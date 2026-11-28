
import CategoryAlias, { ICategoryAlias } from '../models/CategoryAlias';
import { AppError } from '../utils/AppError';

// En la base de datos cada documento es una categoría concreta ("cervezas") con las
// categorías amplias a las que pertenece (["fiesta", "bebidas"]). Para la gente, en
// cambio, un alias es la categoría amplia con su lista de categorías: "fiesta" =
// alcohol + cervezas + comer fuera. Estas funciones trabajan con esa segunda vista.

export interface AliasSet {
  nombre: string;
  categorias: string[];
}

export const MAX_ALIAS_NAME = 60;
export const MAX_ALIAS_CATEGORIES = 100;

const keyOf = (s: string) => s.trim().toLocaleLowerCase('es');
const byName = (a: string, b: string) => a.localeCompare(b, 'es', { sensitivity: 'base' });

/** Agrupa los documentos de alias por categoría amplia. */
export const toAliasSets = (docs: { alias: string; mainCategories: string[] }[]): AliasSet[] => {
  const sets = new Map<string, AliasSet>();
  for (const doc of docs) {
    for (const main of doc.mainCategories) {
      const set = sets.get(keyOf(main)) ?? { nombre: main, categorias: [] };
      if (!set.categorias.some(c => keyOf(c) === keyOf(doc.alias))) set.categorias.push(doc.alias);
      sets.set(keyOf(main), set);
    }
  }
  return [...sets.values()]
    .map(s => ({ ...s, categorias: s.categorias.sort(byName) }))
    .sort((a, b) => byName(a.nombre, b.nombre));
};

export type AliasOp =
  | { type: 'create'; alias: string; mainCategories: string[] }
  | { type: 'update'; id: string; mainCategories: string[] }
  | { type: 'delete'; id: string };

/**
 * Qué hay que cambiar para que el alias `nombre` (renombrado a `nuevoNombre`, si viene)
 * agrupe exactamente `categorias`. Sin categorías, el alias desaparece. Las demás
 * categorías amplias de cada documento no se tocan.
 */
export const planAliasSet = (
  docs: { _id: unknown; alias: string; mainCategories: string[] }[],
  nombre: string,
  categorias: string[],
  nuevoNombre?: string
): AliasOp[] => {
  const oldKey = keyOf(nombre);
  const target = (nuevoNombre ?? nombre).trim();
  const targetKey = keyOf(target);

  const wanted = new Map<string, string>();
  for (const c of categorias) {
    const name = c.trim();
    if (name && keyOf(name) !== targetKey && !wanted.has(keyOf(name))) wanted.set(keyOf(name), name);
  }

  const ops: AliasOp[] = [];
  for (const doc of docs) {
    const k = keyOf(doc.alias);
    const rest = doc.mainCategories.filter(m => keyOf(m) !== oldKey && keyOf(m) !== targetKey);
    const next = wanted.has(k) ? [...rest, target] : rest;
    wanted.delete(k);
    const same = next.length === doc.mainCategories.length && next.every((m, i) => m === doc.mainCategories[i]);
    if (same) continue;
    ops.push(next.length ? { type: 'update', id: String(doc._id), mainCategories: next } : { type: 'delete', id: String(doc._id) });
  }
  for (const name of wanted.values()) ops.push({ type: 'create', alias: name, mainCategories: [target] });
  return ops;
};

export class CategoryAliasService {
  async getAllAliases(groupId?: string): Promise<ICategoryAlias[]> {
    const filter: any = {};
    if (groupId) {
      filter.grupo_id = groupId;
    } else {
      filter.grupo_id = { $exists: false };
    }
    return CategoryAlias.find(filter).sort({ alias: 1 });
  }

  async createAlias(data: { alias: string; mainCategories: string[]; grupo_id?: string }): Promise<ICategoryAlias> {
    // Basic validation
    if (!data.alias || !data.mainCategories || data.mainCategories.length === 0) {
      throw new AppError('Alias and at least one main category are required.', 400);
    }

    const newAlias = await CategoryAlias.create(data);
    return newAlias;
  }

  async updateAlias(aliasId: string, data: { alias?: string; mainCategories?: string[]; grupo_id?: string }): Promise<ICategoryAlias | null> {
    const alias = await CategoryAlias.findById(aliasId);
    if (!alias) {
      throw new AppError('Alias not found', 404);
    }

    if (data.alias) {
      alias.alias = data.alias;
    }
    if (data.mainCategories) {
      alias.mainCategories = data.mainCategories;
    }
    if (data.grupo_id !== undefined) {
      alias.grupo_id = data.grupo_id as any;
    }

    await alias.save();
    return alias;
  }

  /** Los alias de un grupo, cada uno con las categorías que agrupa. */
  async listAliasSets(groupId: string): Promise<AliasSet[]> {
    return toAliasSets(await CategoryAlias.find({ grupo_id: groupId }).lean());
  }

  /**
   * Crea o cambia un alias del grupo: `categorias` es la lista completa que debe agrupar
   * (lo que no esté, se quita). Con `nuevoNombre`, además lo renombra.
   */
  async saveAliasSet(groupId: string, nombre: string, data: { categorias?: unknown; nuevoNombre?: unknown }): Promise<AliasSet> {
    const name = typeof nombre === 'string' ? nombre.trim() : '';
    if (!name || name.length > MAX_ALIAS_NAME) throw new AppError(`El nombre del alias debe tener de 1 a ${MAX_ALIAS_NAME} caracteres`, 400);
    const { categorias, nuevoNombre } = data;
    if (!Array.isArray(categorias) || categorias.length === 0 || !categorias.every(c => typeof c === 'string' && c.trim())) {
      throw new AppError('Indica al menos una categoría para el alias', 400);
    }
    if (categorias.length > MAX_ALIAS_CATEGORIES || categorias.some((c: string) => c.trim().length > MAX_ALIAS_NAME)) {
      throw new AppError(`Un alias admite hasta ${MAX_ALIAS_CATEGORIES} categorías de hasta ${MAX_ALIAS_NAME} caracteres`, 400);
    }
    if (nuevoNombre !== undefined && (typeof nuevoNombre !== 'string' || !nuevoNombre.trim() || nuevoNombre.trim().length > MAX_ALIAS_NAME)) {
      throw new AppError(`El nombre del alias debe tener de 1 a ${MAX_ALIAS_NAME} caracteres`, 400);
    }
    const target = (nuevoNombre as string | undefined)?.trim() ?? name;

    const docs = await CategoryAlias.find({ grupo_id: groupId }).lean();
    const sets = toAliasSets(docs);
    if (keyOf(target) !== keyOf(name) && sets.some(s => keyOf(s.nombre) === keyOf(target))) {
      throw new AppError(`Ya hay un alias llamado «${target}»`, 409);
    }
    if (categorias.every((c: string) => keyOf(c) === keyOf(target))) {
      throw new AppError('Un alias no puede contenerse a sí mismo', 400);
    }

    await this.apply(groupId, planAliasSet(docs, name, categorias as string[], target));
    return (await this.listAliasSets(groupId)).find(s => keyOf(s.nombre) === keyOf(target))!;
  }

  /** Borra el alias del grupo (las categorías siguen existiendo, solo dejan de agruparse). */
  async deleteAliasSet(groupId: string, nombre: string): Promise<void> {
    const docs = await CategoryAlias.find({ grupo_id: groupId }).lean();
    if (!toAliasSets(docs).some(s => keyOf(s.nombre) === keyOf(nombre ?? ''))) throw new AppError('Alias no encontrado', 404);
    await this.apply(groupId, planAliasSet(docs, nombre, []));
  }

  private async apply(groupId: string, ops: AliasOp[]) {
    if (!ops.length) return;
    await CategoryAlias.bulkWrite(ops.map(op => {
      if (op.type === 'create') return { insertOne: { document: { alias: op.alias, mainCategories: op.mainCategories, grupo_id: groupId } } };
      if (op.type === 'update') return { updateOne: { filter: { _id: op.id }, update: { $set: { mainCategories: op.mainCategories } } } };
      return { deleteOne: { filter: { _id: op.id } } };
    }) as any);
  }

  async deleteAlias(aliasId: string): Promise<void> {
    const alias = await CategoryAlias.findById(aliasId);
    if (!alias) {
      throw new AppError('Alias not found', 404);
    }
    await alias.deleteOne();
  }
}
