import { createBudgetHost, gateStored } from '../../dist/index.js';

const [pmRoot, item] = process.argv.slice(2);
const host = createBudgetHost(pmRoot, `worker-${item}`);
const input = { item, meter: 'minutes', estimate: 1, reserve: 'launch' };
process.send?.('ready');
process.once('message', async () => {
  try {
    await gateStored(host, input);
    // Exit after admission without ever writing spend.
    process.exit(77);
  } catch (error) {
    if (typeof error === 'object' && error && 'code' in error && error.code === 'budget_exceeded') process.exit(4);
    console.error(error);
    process.exit(1);
  }
});
