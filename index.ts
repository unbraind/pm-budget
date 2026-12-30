import { defineExtension } from '@unbrained/pm-cli/sdk/authoring';
import { registerBudget } from './src/commands.ts';

/** Activate native budget commands and schema in pm. */
const extension = defineExtension({
  name: 'pm-budget',
  version: '2026.12.11',
  description: 'Per-item agent spend, budgets and quota-window forecasts',
  activate: registerBudget,
});

/** Native extension entry. */
export default extension;
/** Typed directory SDK operations and result types. */
export { createBudgetHost, addMeter, addSpend, clearBudget, forecastStored, gateStored, lineFor, listMeters, recordSample, releaseReservation, reportStored, setBudget, showMeter, statusOf } from './src/store.ts';
/** Injectable runtime handle and stored data types. */
export type { BudgetHost, MeterRecord, BudgetEvent, StoredEvent, GateInput, GateResult } from './src/store.ts';
/** Deterministic quota forecast. */
export { forecastMeter } from './src/forecast.ts';
/** Pure adapter dispatch for local captures. */
export { parseImport } from './src/adapters.ts';
/** Schema and dispatch for transport bridges. */
export { budgetCommandSchema, executeBudgetCommand, importReadings } from './src/commands.ts';
/** Registered budget action names. */
export type { BudgetCommand } from './src/commands.ts';
/** Forecast inputs, window boundaries and structured verdicts. */
export type { ForecastInput, ForecastResult, ForecastSample, ForecastWindow } from './src/forecast.ts';
/** Offline adapter source identifiers and normalized readings. */
export type { ImportSource, ParsedReading } from './src/adapters.ts';
/** Budget cap policy and meter configuration types. */
export type { BudgetCap, BudgetPolicy, MeterPeriod, MeterUnit } from './src/fields.ts';
