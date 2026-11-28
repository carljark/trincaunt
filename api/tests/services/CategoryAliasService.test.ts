import { CategoryAliasService, planAliasSet, toAliasSets } from '../../src/services/CategoryAliasService';
import CategoryAlias from '../../src/models/CategoryAlias';
import { AppError } from '../../src/utils/AppError';

vi.mock('../../src/models/CategoryAlias');

const AliasMock = CategoryAlias as vi.Mocked<typeof CategoryAlias>;

// "fiesta" = alcohol + cervezas + comer fuera; "cervezas" también está en "bebidas"
const docs = () => [
  { _id: 'a1', alias: 'alcohol', mainCategories: ['fiesta'] },
  { _id: 'a2', alias: 'cervezas', mainCategories: ['bebidas', 'fiesta'] },
  { _id: 'a3', alias: 'comer fuera', mainCategories: ['fiesta'] },
  { _id: 'a4', alias: 'vinos', mainCategories: ['bebidas'] }
];

describe('toAliasSets', () => {
  it('groups the documents by their broad category, sorted', () => {
    expect(toAliasSets(docs())).toEqual([
      { nombre: 'bebidas', categorias: ['cervezas', 'vinos'] },
      { nombre: 'fiesta', categorias: ['alcohol', 'cervezas', 'comer fuera'] }
    ]);
  });
});

describe('planAliasSet', () => {
  it('adds a new category and removes a dropped one, keeping the other aliases', () => {
    const ops = planAliasSet(docs(), 'fiesta', ['alcohol', 'cervezas', 'Copas']);
    expect(ops).toEqual([
      { type: 'delete', id: 'a3' },
      { type: 'create', alias: 'Copas', mainCategories: ['fiesta'] }
    ]);
  });

  it('reuses an existing category document instead of duplicating it (ignoring case)', () => {
    const ops = planAliasSet(docs(), 'fiesta', ['alcohol', 'cervezas', 'comer fuera', 'Vinos']);
    expect(ops).toEqual([{ type: 'update', id: 'a4', mainCategories: ['bebidas', 'fiesta'] }]);
  });

  it('only pulls the alias from a category that belongs to others too', () => {
    const ops = planAliasSet(docs(), 'fiesta', ['alcohol', 'comer fuera']);
    expect(ops).toEqual([{ type: 'update', id: 'a2', mainCategories: ['bebidas'] }]);
  });

  it('renames the alias in every category', () => {
    const ops = planAliasSet(docs(), 'fiesta', ['alcohol', 'cervezas', 'comer fuera'], 'Ocio');
    expect(ops).toEqual([
      { type: 'update', id: 'a1', mainCategories: ['Ocio'] },
      { type: 'update', id: 'a2', mainCategories: ['bebidas', 'Ocio'] },
      { type: 'update', id: 'a3', mainCategories: ['Ocio'] }
    ]);
  });

  it('with no categories, the alias goes away', () => {
    expect(planAliasSet(docs(), 'fiesta', [])).toEqual([
      { type: 'delete', id: 'a1' },
      { type: 'update', id: 'a2', mainCategories: ['bebidas'] },
      { type: 'delete', id: 'a3' }
    ]);
  });
});

describe('CategoryAliasService alias sets', () => {
  const service = new CategoryAliasService();

  beforeEach(() => {
    vi.clearAllMocks();
    AliasMock.find.mockReturnValue({ lean: vi.fn().mockResolvedValue(docs()) } as any);
    AliasMock.bulkWrite.mockResolvedValue({} as any);
  });

  it('writes the planned changes for the group', async () => {
    await service.saveAliasSet('g1', 'fiesta', { categorias: ['alcohol', 'cervezas', 'comer fuera', 'copas'] });
    expect(AliasMock.find).toHaveBeenCalledWith({ grupo_id: 'g1' });
    expect(AliasMock.bulkWrite).toHaveBeenCalledWith([
      { insertOne: { document: { alias: 'copas', mainCategories: ['fiesta'], grupo_id: 'g1' } } }
    ]);
  });

  it('asks for at least one category', async () => {
    await expect(service.saveAliasSet('g1', 'fiesta', { categorias: [] })).rejects.toThrow(AppError);
    expect(AliasMock.bulkWrite).not.toHaveBeenCalled();
  });

  it('refuses to rename onto another existing alias', async () => {
    await expect(service.saveAliasSet('g1', 'fiesta', { categorias: ['alcohol'], nuevoNombre: 'Bebidas' }))
      .rejects.toMatchObject({ statusCode: 409 });
  });

  it('404s when deleting an alias that does not exist', async () => {
    await expect(service.deleteAliasSet('g1', 'nada')).rejects.toMatchObject({ statusCode: 404 });
  });
});
