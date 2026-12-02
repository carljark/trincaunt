import React from 'react';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom';
import { vi, describe, it, expect, beforeEach, type Mock } from 'vitest';
import AddExpenseModal from './AddExpenseModal';

const members = [{ _id: 'u1', nombre: 'Ana' }, { _id: 'u2', nombre: 'Luis' }];

describe('AddExpenseModal', () => {
  let fetchMock: Mock;

  beforeEach(() => {
    fetchMock = vi.fn(async (_url: string, init?: RequestInit) => ({
      ok: true,
      json: async () => ({ data: init?.method === 'POST' ? { _id: 'e1' } : [] })
    }));
    globalThis.fetch = fetchMock as unknown as typeof fetch;
  });

  it('renders inside the shared dialog and closes from Cancelar', () => {
    const onClose = vi.fn();
    render(<AddExpenseModal groupId="g1" token="tok" members={members} paidByInitial="" onClose={onClose} onExpenseAction={vi.fn()} />);
    expect(screen.getByRole('dialog', { name: 'Añadir gasto' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Cancelar' }));
    expect(onClose).toHaveBeenCalled();
  });

  it('submits from the footer button', async () => {
    render(<AddExpenseModal groupId="g1" token="tok" members={members} paidByInitial="" onClose={vi.fn()} onExpenseAction={vi.fn()} />);
    fireEvent.change(screen.getByLabelText('Descripción'), { target: { value: 'Cena' } });
    fireEvent.change(screen.getByLabelText('Importe'), { target: { value: '30' } });
    fireEvent.click(screen.getAllByRole('button', { name: /Ana/ })[0]);
    fireEvent.click(screen.getByRole('button', { name: 'Añadir gasto' }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(expect.stringContaining('/expenses'), expect.objectContaining({ method: 'POST' })));
  });

  describe('paid with an assigned income', () => {
    const ana = { _id: 'u1', nombre: 'Ana', email: 'ana@example.com' };
    const editing = (extra: object = {}) => ({
      _id: 'e9', grupo_id: 'g1', descripcion: 'Copas', monto: 20, fecha: '2026-12-16T00:00:00.000Z',
      pagado_por: [ana], participantes: [ana], asume_gasto: false, categoria: ['Copas'], ...extra
    }) as never;
    const withFunds = (categorias: string[]) => {
      fetchMock.mockImplementation(async (url: string, init?: RequestInit) => ({
        ok: true,
        json: async () => ({
          data: url.includes('/expense-funds')
            ? [{ recurrente_id: 'r1', nombre: 'Cobee', categoria: 'Fiesta', categorias }]
            : init?.method === 'PUT' ? { _id: 'e9' } : []
        })
      }));
    };
    const sentBody = () => {
      const call = fetchMock.mock.calls.find(([, init]) => init?.method === 'PUT');
      return JSON.parse(call![1].body as string);
    };

    it('offers the checkbox when a category falls in the income, unchecked by default, and marks the expense', async () => {
      withFunds(['fiesta', 'copas']);
      render(<AddExpenseModal groupId="g1" token="tok" members={members} paidByInitial="" onClose={vi.fn()} onExpenseAction={vi.fn()} expenseToEdit={editing()} />);

      const box = await screen.findByRole('checkbox', { name: 'Pagado con Cobee' });
      expect(box).not.toBeChecked();
      fireEvent.click(box);
      fireEvent.click(screen.getByRole('button', { name: 'Guardar cambios' }));

      await waitFor(() => expect(sentBody()).toMatchObject({ pagadoConSaldo: true }));
      expect(fetchMock).toHaveBeenCalledWith(expect.stringContaining('/groups/g1/expense-funds'), expect.anything());
    });

    it('unmarking sends null so it goes back to the account', async () => {
      withFunds(['fiesta', 'copas']);
      render(<AddExpenseModal groupId="g1" token="tok" members={members} paidByInitial="" onClose={vi.fn()} onExpenseAction={vi.fn()} expenseToEdit={editing({ pagadoConSaldo: true })} />);

      const box = await screen.findByRole('checkbox', { name: 'Pagado con Cobee' });
      expect(box).toBeChecked();
      fireEvent.click(box);
      fireEvent.click(screen.getByRole('button', { name: 'Guardar cambios' }));

      await waitFor(() => expect(sentBody()).toMatchObject({ pagadoConSaldo: null }));
    });

    it('hides it when no category falls in an assigned income, and sends nothing', async () => {
      withFunds(['fiesta']);
      render(<AddExpenseModal groupId="g1" token="tok" members={members} paidByInitial="" onClose={vi.fn()} onExpenseAction={vi.fn()} expenseToEdit={editing()} />);

      await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(expect.stringContaining('/expense-funds'), expect.anything()));
      expect(screen.queryByRole('checkbox', { name: /Pagado con/ })).not.toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: 'Guardar cambios' }));

      await waitFor(() => expect(sentBody()).not.toHaveProperty('pagadoConSaldo'));
    });
  });
});
