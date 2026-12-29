import { addSpend, createBudgetHost } from '../../dist/index.js';
const [, , root, item, index, mode] = process.argv;
const host = createBudgetHost(root, `budget-writer-${index}`);
await addSpend(host, { item, meter: 'ci', op: `writer-${index}`, amount: Number(index) + 1 }, step => {
  if (mode === 'abort' && step === 'after_append') process.exit(71);
});
