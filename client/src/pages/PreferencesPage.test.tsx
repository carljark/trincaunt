import React from 'react';
import { render, screen } from '@testing-library/react';
import '@testing-library/jest-dom';
import { MemoryRouter } from 'react-router-dom';
import { vi, describe, it, expect, beforeEach } from 'vitest';
import PreferencesPage from './PreferencesPage';

vi.mock('../contexts/AuthContext', () => ({
  useAuth: () => ({ user: { _id: 'u1', nombre: 'Carlos', email: 'c@example.com' }, token: 'tok', logout: vi.fn() })
}));
vi.mock('../components/PushToggle', () => ({ default: () => <div>PushToggle</div> }));
vi.mock('../components/CategoryAliases', () => ({ default: () => <div>CategoryAliases</div> }));

describe('PreferencesPage', () => {
  beforeEach(() => {
    globalThis.fetch = vi.fn(async () => ({ ok: true, json: async () => ({ data: [] }) })) as unknown as typeof fetch;
  });

  it('shows the notifications and alias sections and a way back home', () => {
    render(<MemoryRouter><PreferencesPage /></MemoryRouter>);
    expect(screen.getByRole('heading', { name: 'Notificaciones' })).toBeInTheDocument();
    expect(screen.getByText('PushToggle')).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Alias de categorías' })).toBeInTheDocument();
    expect(screen.getByText('CategoryAliases')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Volver al inicio' })).toHaveAttribute('href', '/');
  });
});
