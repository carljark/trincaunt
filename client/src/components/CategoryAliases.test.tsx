import React from 'react';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import '@testing-library/jest-dom';
import { vi, describe, it, expect, beforeEach, type Mock } from 'vitest';
import CategoryAliases from './CategoryAliases';

const aliases = [
  { nombre: 'Fiesta', categorias: ['Alcohol', 'Cervezas', 'Comer fuera'] },
  { nombre: 'Transporte', categorias: ['Taxi'] }
];

describe('CategoryAliases', () => {
  let fetchMock: Mock;

  beforeEach(() => {
    fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method === 'DELETE') return { ok: true, status: 204, json: async () => ({}) };
      if (init?.method) return { ok: true, status: 200, json: async () => ({ data: {} }) };
      if (url.endsWith('/groups')) return { ok: true, json: async () => ({ data: [{ _id: 'g1', nombre: 'Gastos' }] }) };
      if (url.endsWith('/groups/g1/category-aliases')) return { ok: true, json: async () => ({ data: aliases }) };
      return { ok: true, json: async () => ({ data: [{ category: 'Copas', count: 3 }] }) };
    });
    globalThis.fetch = fetchMock as unknown as typeof fetch;
  });

  const renderAndPickGroup = async () => {
    render(<CategoryAliases token="tok" />);
    await screen.findByRole('option', { name: 'Gastos' });
    fireEvent.change(screen.getByRole('combobox', { name: 'Grupo' }), { target: { value: 'g1' } });
  };

  const lastWrite = () => fetchMock.mock.calls.filter(([, init]) => init?.method).at(-1)!;

  it('lists each alias with the categories it groups', async () => {
    await renderAndPickGroup();
    const fiesta = await screen.findByRole('button', { name: 'Editar Fiesta' });
    expect(within(fiesta).getByText('Alcohol')).toBeInTheDocument();
    expect(within(fiesta).getByText('Comer fuera')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Editar Transporte' })).toBeInTheDocument();
  });

  it('adds and removes categories of an existing alias', async () => {
    await renderAndPickGroup();
    fireEvent.click(await screen.findByRole('button', { name: 'Editar Fiesta' }));
    const dialog = screen.getByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Quitar Comer fuera' }));
    const picker = within(dialog).getByLabelText('Categorías que agrupa');
    fireEvent.change(picker, { target: { value: 'Copas' } });
    fireEvent.keyDown(picker, { key: 'Enter' });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Guardar' }));

    await waitFor(() => expect(lastWrite()[0]).toMatch(/\/groups\/g1\/category-aliases\/Fiesta$/));
    expect(lastWrite()[1]).toMatchObject({ method: 'PUT', body: JSON.stringify({ categorias: ['Alcohol', 'Cervezas', 'Copas'] }) });
  });

  it('renames an alias', async () => {
    await renderAndPickGroup();
    fireEvent.click(await screen.findByRole('button', { name: 'Editar Transporte' }));
    fireEvent.change(screen.getByLabelText('Nombre del alias'), { target: { value: 'Moverse' } });
    fireEvent.click(screen.getByRole('button', { name: 'Guardar' }));
    await waitFor(() => expect(lastWrite()[0]).toMatch(/category-aliases\/Transporte$/));
    expect(lastWrite()[1].body).toBe(JSON.stringify({ categorias: ['Taxi'], nuevoNombre: 'Moverse' }));
  });

  it('creates a new alias and asks for categories first', async () => {
    await renderAndPickGroup();
    fireEvent.click(await screen.findByRole('button', { name: 'Nuevo alias' }));
    fireEvent.change(screen.getByLabelText('Nombre del alias'), { target: { value: 'Casa' } });
    fireEvent.click(screen.getByRole('button', { name: 'Crear alias' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Añade al menos una categoría.');
    expect(fetchMock.mock.calls.some(([, init]) => init?.method)).toBe(false);
  });

  it('deletes an alias after confirming', async () => {
    await renderAndPickGroup();
    fireEvent.click(await screen.findByRole('button', { name: 'Editar Transporte' }));
    fireEvent.click(screen.getByRole('button', { name: 'Borrar' }));
    fireEvent.click(screen.getByRole('button', { name: 'Sí, borrar' }));
    await waitFor(() => expect(lastWrite()[1]).toMatchObject({ method: 'DELETE' }));
    expect(lastWrite()[0]).toMatch(/category-aliases\/Transporte$/);
  });
});
