import React, { useState } from 'react';
import { CarryoverDestino, ICarryover } from '../types/budget';
import { formatEuros } from '../utils/format';
import './BudgetCarryover.scss';

interface BudgetCarryoverProps {
  arrastre: ICarryover;
  onDecide: (destino: CarryoverDestino) => Promise<unknown>;
}

// Al empezar el ciclo: qué hacer con lo que sobró o faltó en el anterior. También avisa si
// el ciclo anterior cambió después de decidir (un gasto apuntado tarde) para actualizarlo.
const BudgetCarryover: React.FC<BudgetCarryoverProps> = ({ arrastre, onDecide }) => {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const changed = arrastre.destino !== null && arrastre.saldoActual !== undefined;
  if (arrastre.destino !== null && !changed) return null;

  const decide = async (destino: CarryoverDestino) => {
    setBusy(true);
    setError(null);
    try {
      await onDecide(destino);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'No se pudo guardar.');
    } finally {
      setBusy(false);
    }
  };

  const saldo = changed ? arrastre.saldoActual! : arrastre.saldo;
  const sobro = saldo > 0;
  const amount = formatEuros(Math.abs(saldo));

  let title: string;
  let text: string;
  if (changed) {
    title = 'El ciclo anterior ha cambiado';
    text = `${sobro ? `Ahora te sobraron ${amount}` : `Ahora te pasaste ${amount}`} (al decidir, ${formatEuros(arrastre.saldo)}).`
      + (arrastre.destino === 'siguiente' ? ' Actualízalo para que este ciclo cuente lo de ahora.' : '');
  } else if (sobro) {
    title = `El ciclo pasado te sobraron ${amount}`;
    text = '¿Los sumo a este ciclo o se quedan en el ahorro?';
  } else {
    title = `El ciclo pasado te pasaste ${amount}`;
    text = 'Ya los he descontado de este ciclo. Si los cubres con lo que tienes ahorrado, dímelo y no los descuento.';
  }

  return (
    <section className={`budget-carryover ${sobro ? '' : 'budget-carryover--negative'}`} aria-label="Saldo del ciclo anterior">
      <h3 className="budget-carryover__title">{title}</h3>
      <p className="budget-carryover__text">{text}</p>
      {error && <p className="budget-carryover__error" role="alert">{error}</p>}
      <div className="budget-carryover__actions">
        {changed ? (
          <button
            type="button"
            className="budget-carryover__button budget-carryover__button--primary"
            onClick={() => decide(arrastre.destino!)}
            disabled={busy}
          >
            Actualizar
          </button>
        ) : sobro ? (
          <>
            <button type="button" className="budget-carryover__button budget-carryover__button--primary" onClick={() => decide('siguiente')} disabled={busy}>
              Sumar a este ciclo
            </button>
            <button type="button" className="budget-carryover__button budget-carryover__button--secondary" onClick={() => decide('ahorro')} disabled={busy}>
              Al ahorro
            </button>
          </>
        ) : (
          <>
            <button type="button" className="budget-carryover__button budget-carryover__button--primary" onClick={() => decide('siguiente')} disabled={busy}>
              Vale, descontar
            </button>
            <button type="button" className="budget-carryover__button budget-carryover__button--secondary" onClick={() => decide('ahorro')} disabled={busy}>
              Lo cubro con ahorro
            </button>
          </>
        )}
      </div>
    </section>
  );
};

export default BudgetCarryover;
