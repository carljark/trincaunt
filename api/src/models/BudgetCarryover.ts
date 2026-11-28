import mongoose, { Schema, Document } from 'mongoose';

// Qué se decidió hacer con lo que sobró (o faltó) en un ciclo del presupuesto: pasarlo al
// ciclo siguiente o dejarlo en el ahorro. Uno por grupo y ciclo cerrado.
export type CarryoverDestino = 'siguiente' | 'ahorro';

export interface IBudgetCarryover extends Document {
  grupo_id: mongoose.Types.ObjectId;
  ciclo: string;              // YYYY-MM-DD: inicio del ciclo cerrado
  importe: number;            // lo que sobró (+) o faltó (−) al decidir
  destino: CarryoverDestino;
  fecha: Date;                // cuándo se decidió
}

const BudgetCarryoverSchema: Schema = new Schema({
  grupo_id: { type: Schema.Types.ObjectId, ref: 'Group', required: true },
  ciclo: { type: String, required: true, match: /^\d{4}-\d{2}-\d{2}$/ },
  importe: { type: Number, required: true },
  destino: { type: String, enum: ['siguiente', 'ahorro'], required: true },
  fecha: { type: Date, default: Date.now }
});

BudgetCarryoverSchema.index({ grupo_id: 1, ciclo: 1 }, { unique: true });

export default mongoose.model<IBudgetCarryover>('BudgetCarryover', BudgetCarryoverSchema);
