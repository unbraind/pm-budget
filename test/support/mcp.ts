import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import assert from 'node:assert/strict';
import { cliEnvironment } from './cli.ts';

interface Response {
  readonly id: number;
  readonly result?: Record<string, unknown>;
  readonly error?: { readonly message: string };
}

/** Exchange MCP requests with the installed package's stdio server. */
export async function connectMcp(cwd: string, entry: string) {
  const proc = spawn(process.execPath, [entry], {
    cwd, env: { ...cliEnvironment(), PM_MCP_PROFILE: 'standard' }, stdio: ['pipe', 'pipe', 'ignore'],
  });
  const reader = createInterface({ input: proc.stdout });
  const messages = reader[Symbol.asyncIterator]();
  let nextId = 0;
  /** Send a single request and await the matching response. */
  async function send(method: string, params: Record<string, unknown>) {
    const id = ++nextId;
    proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    const timer = setTimeout(() => proc.kill(), 30_000);
    try {
      for (;;) {
        const row = await messages.next();
        assert.equal(row.done, false, 'MCP stdout closed before a response');
        const message = JSON.parse(row.value) as Response;
        if (message.id !== id) continue;
        return message;
      }
    } finally { clearTimeout(timer); }
  }
  /** Stop the temporary server and wait for its process to exit. */
  async function close() {
    reader.close();
    if (proc.exitCode !== null) return;
    await new Promise<void>(resolve => {
      proc.once('exit', () => resolve());
      proc.kill();
    });
  }
  try {
    const start = await send('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'budget-test', version: '1' } });
    assert.ok(start.result, start.error?.message);
    proc.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
    return { send, close };
  } catch (error) {
    await close();
    throw error;
  }
}
