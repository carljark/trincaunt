import React, { useCallback, useEffect, useState } from 'react';
import Dialog from './Dialog';
import CategoryPicker from './CategoryPicker';
import { PencilIcon } from './icons';
import './CategoryAliases.scss';

const apiHost = import.meta.env.VITE_API_HOST;
const apiBaseUrl = import.meta.env.VITE_API_BASE_URL || '/api/v1';

export interface AliasSet {
  nombre: string;
  categorias: string[];
}

interface CategoryAliasesProps {
  token: string;
}

const messageOf = async (res: Response, fallback: string) => {
  const data = await res.json().catch(() => ({}));
  return (data as { message?: string }).message || fallback;
};

// Alias de categorías de un grupo: un alias agrupa varias categorías ("Fiesta" =
// Alcohol + Cervezas + Comer fuera) y al filtrar por él salen también todas ellas.
const CategoryAliases: React.FC<CategoryAliasesProps> = ({ token }) => {
  const [groups, setGroups] = useState<{ _id: string; nombre: string }[]>([]);
  const [groupId, setGroupId] = useState('');
  const [aliases, setAliases] = useState<AliasSet[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // null: cerrado; nombre '' : alias nuevo
  const [editing, setEditing] = useState<AliasSet | null>(null);

  useEffect(() => {
    fetch(`${apiHost}${apiBaseUrl}/groups`, { headers: { Authorization: `Bearer ${token}` } })
      .then(res => (res.ok ? res.json() : { data: [] }))
      .then(data => setGroups(Array.isArray(data.data) ? data.data : []))
      .catch(err => console.error('Error fetching groups:', err));
  }, [token]);

  const fetchAliases = useCallback(async () => {
    if (!groupId) {
      setAliases([]);
      return;
    }
    setLoading(true);
    try {
      const res = await fetch(`${apiHost}${apiBaseUrl}/groups/${groupId}/category-aliases`, {
        headers: { Authorization: `Bearer ${token}` }
      });
      if (!res.ok) throw new Error(await messageOf(res, 'No se pudieron cargar los alias'));
      setAliases((await res.json()).data);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Ha ocurrido un error inesperado');
    } finally {
      setLoading(false);
    }
  }, [groupId, token]);

  useEffect(() => {
    fetchAliases();
  }, [fetchAliases]);

  const groupName = groups.find(g => g._id === groupId)?.nombre;

  return (
    <div className="category-aliases">
      <p className="category-aliases__hint">
        Un alias agrupa varias categorías. Por ejemplo, «Fiesta» con Alcohol, Cervezas y Comer fuera: al filtrar los gastos por
        Fiesta, o al ponerle un límite en el presupuesto, cuentan todas.
      </p>

      <label className="category-aliases__field">
        <span className="category-aliases__label">Grupo</span>
        <select className="category-aliases__select" value={groupId} onChange={e => setGroupId(e.target.value)}>
          <option value="">Elige un grupo</option>
          {groups.map(g => <option key={g._id} value={g._id}>{g.nombre}</option>)}
        </select>
      </label>

      {error && !editing && <p className="category-aliases__error" role="alert">{error}</p>}

      {groupId && (
        <>
          {loading && aliases.length === 0 ? (
            <p className="category-aliases__hint">Cargando alias…</p>
          ) : aliases.length === 0 ? (
            <p className="category-aliases__hint">{groupName ?? 'Este grupo'} todavía no tiene alias.</p>
          ) : (
            <ul className="category-aliases__list">
              {aliases.map(a => (
                <li key={a.nombre} className="category-aliases__item">
                  <button
                    type="button"
                    className="category-aliases__open"
                    onClick={() => setEditing(a)}
                    aria-label={`Editar ${a.nombre}`}
                  >
                    <span className="category-aliases__name">{a.nombre}</span>
                    <span className="category-aliases__chips">
                      {a.categorias.map(c => <span key={c} className="category-aliases__chip">{c}</span>)}
                    </span>
                    <span className="category-aliases__edit" aria-hidden="true"><PencilIcon /></span>
                  </button>
                </li>
              ))}
            </ul>
          )}

          <button
            type="button"
            className="category-aliases__button category-aliases__button--primary category-aliases__button--new"
            onClick={() => setEditing({ nombre: '', categorias: [] })}
          >
            Nuevo alias
          </button>
        </>
      )}

      {editing && (
        <AliasDialog
          token={token}
          groupId={groupId}
          alias={editing}
          onClose={() => setEditing(null)}
          onSaved={async () => {
            setEditing(null);
            await fetchAliases();
          }}
        />
      )}
    </div>
  );
};

interface AliasDialogProps {
  token: string;
  groupId: string;
  alias: AliasSet;
  onClose: () => void;
  onSaved: () => void;
}

const AliasDialog: React.FC<AliasDialogProps> = ({ token, groupId, alias, onClose, onSaved }) => {
  const isNew = alias.nombre === '';
  const [nombre, setNombre] = useState(alias.nombre);
  const [categorias, setCategorias] = useState<string[]>(alias.categorias);
  const [busy, setBusy] = useState(false);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const url = (name: string) => `${apiHost}${apiBaseUrl}/groups/${groupId}/category-aliases/${encodeURIComponent(name)}`;

  const run = async (action: () => Promise<Response>, fallback: string) => {
    setBusy(true);
    setError(null);
    try {
      const res = await action();
      if (!res.ok) throw new Error(await messageOf(res, fallback));
      onSaved();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Ha ocurrido un error inesperado');
      setBusy(false);
    }
  };

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    const name = nombre.trim();
    if (!name) return setError('Ponle un nombre al alias.');
    if (categorias.length === 0) return setError('Añade al menos una categoría.');
    const renamed = !isNew && name !== alias.nombre;
    run(
      () => fetch(url(isNew ? name : alias.nombre), {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify(renamed ? { categorias, nuevoNombre: name } : { categorias })
      }),
      'No se pudo guardar el alias'
    );
  };

  const remove = () => run(
    () => fetch(url(alias.nombre), { method: 'DELETE', headers: { Authorization: `Bearer ${token}` } }),
    'No se pudo borrar el alias'
  );

  return (
    <Dialog
      title={isNew ? 'Nuevo alias' : `Editar «${alias.nombre}»`}
      onClose={onClose}
      onSubmit={submit}
      busy={busy}
      footer={
        confirmingDelete ? (
          <>
            <button type="button" className="category-aliases__button category-aliases__button--secondary" onClick={() => setConfirmingDelete(false)} disabled={busy}>
              No borrar
            </button>
            <button type="button" className="category-aliases__button category-aliases__button--danger" onClick={remove} disabled={busy}>
              Sí, borrar
            </button>
          </>
        ) : (
          <>
            {!isNew && (
              <button type="button" className="category-aliases__button category-aliases__button--ghost-danger" onClick={() => setConfirmingDelete(true)} disabled={busy}>
                Borrar
              </button>
            )}
            <button type="button" className="category-aliases__button category-aliases__button--secondary" onClick={onClose} disabled={busy}>
              Cancelar
            </button>
            <button type="submit" className="category-aliases__button category-aliases__button--primary" disabled={busy}>
              {isNew ? 'Crear alias' : 'Guardar'}
            </button>
          </>
        )
      }
    >
      <div className="category-aliases__form">
        {confirmingDelete && (
          <p className="category-aliases__hint">
            Se borra el alias, no los gastos: sus categorías siguen igual, solo dejan de agruparse.
          </p>
        )}
        {error && <p className="category-aliases__error" role="alert">{error}</p>}
        <label className="category-aliases__field">
          <span className="category-aliases__label">Nombre del alias</span>
          <input
            className="category-aliases__input"
            type="text"
            value={nombre}
            onChange={e => setNombre(e.target.value)}
            placeholder="p. ej. Fiesta"
            maxLength={60}
            autoComplete="off"
          />
        </label>
        <CategoryPicker
          token={token}
          groupId={groupId}
          value={categorias}
          onChange={setCategorias}
          label="Categorías que agrupa"
          placeholder="Escribe o elige una categoría"
        />
      </div>
    </Dialog>
  );
};

export default CategoryAliases;
