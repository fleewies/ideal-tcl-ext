// Debug Adapter Protocol requests that need no program: what the adapter
// tells VS Code it supports, the single thread, and unknown requests.
import * as assert from 'assert';
import type { DebugProtocol } from '@vscode/debugprotocol';
import { Client } from './dapClient';

suite('Tcl debug adapter: protocol', () => {
  let client: Client;

  setup(() => {
    client = new Client();
  });

  teardown(() => {
    client.session.dispose();
  });

  test('initialize: capabilities, error filters, then the initialized event', async () => {
    const initialized = client.event('initialized', 2000);
    const r = await client.request<DebugProtocol.InitializeResponse>('initialize', { adapterID: 'tcl' });
    await initialized;
    const caps = r.body!;
    for (const cap of [
      'supportsConfigurationDoneRequest', 'supportsConditionalBreakpoints', 'supportsHitConditionalBreakpoints',
      'supportsLogPoints', 'supportsDataBreakpoints', 'supportsEvaluateForHovers', 'supportsSetVariable',
      'supportsTerminateRequest', 'supportsRestartFrame', 'supportsExceptionInfoRequest', 'supportsValueFormattingOptions',
    ] as const) {
      assert.strictEqual(caps[cap], true, cap);
    }
    assert.deepStrictEqual(caps.exceptionBreakpointFilters!.map((f) => f.filter), ['uncaught', 'raised']);
    const order = client.messages.filter((m) => m.type !== 'request')
      .map((m) => (m.type === 'event' ? (m as DebugProtocol.Event).event : (m as DebugProtocol.Response).command));
    assert.deepStrictEqual(order, ['initialize', 'initialized']);
  });

  test('threads: one thread, "main"', async () => {
    await client.request('initialize', { adapterID: 'tcl' });
    const r = await client.request<DebugProtocol.ThreadsResponse>('threads');
    assert.deepStrictEqual(r.body.threads, [{ id: 1, name: 'main' }]);
  });

  test('an unknown request fails with a message', async () => {
    await client.request('initialize', { adapterID: 'tcl' });
    await assert.rejects(client.request('gotoTargets', { source: {}, line: 1 }), /Unsupported request: gotoTargets/);
  });

  test('terminate and disconnect before launch answer at once', async () => {
    await client.request('initialize', { adapterID: 'tcl' });
    await client.request('terminate');
    await client.request('disconnect', {});
  });
});
