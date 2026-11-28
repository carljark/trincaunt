
import React from 'react';
import { Link } from 'react-router-dom';
import { useAuth } from '../contexts/AuthContext';
import UserMenu from '../components/UserMenu';
import PushToggle from '../components/PushToggle';
import ApiTokens from '../components/ApiTokens';
import ChangePassword from '../components/ChangePassword';
import CategoryAliases from '../components/CategoryAliases';
import { ChevronLeftIcon } from '../components/icons';

import './PreferencesPage.scss';

const PreferencesPage: React.FC = () => {
  const { token, user } = useAuth();

  return (
    <div className="preferences">
      <UserMenu />
      <header className="preferences__header">
        <Link to="/" className="preferences__back" aria-label="Volver al inicio" title="Volver al inicio">
          <ChevronLeftIcon />
        </Link>
        <h1 className="preferences__heading">Preferencias</h1>
      </header>

      <section className="preferences__section">
        <h2 className="preferences__section-title">Notificaciones</h2>
        <PushToggle />
      </section>

      {token && (
        <section className="preferences__section">
          <h2 className="preferences__section-title">Alias de categorías</h2>
          <CategoryAliases token={token} />
        </section>
      )}

      {token && (
        <section className="preferences__section">
          <h2 className="preferences__section-title">Acceso para asistentes (MCP)</h2>
          <ApiTokens token={token} isAdmin={user?.role === 'admin'} />
        </section>
      )}

      {token && (
        <section className="preferences__section">
          <h2 className="preferences__section-title">Contraseña</h2>
          <ChangePassword token={token} />
        </section>
      )}
    </div>
  );
};

export default PreferencesPage;