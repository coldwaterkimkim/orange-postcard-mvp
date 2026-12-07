import { parentPort, workerData } from 'node:worker_threads';
import { openStore } from '../../orders.mjs';

const { filename, now, tokens } = workerData;
const store = openStore(filename, () => now);
parentPort.once('message', () => {
    try {
        for (const token of tokens) store.applyPaymentResult(token, { status: 'paid' });
    } finally { store.close(); }
});
parentPort.postMessage('ready');
