import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { KumaClient, READ_EVENTS } from '../src/kuma/client.js';
import { KumaState } from '../src/kuma/state.js';
import { FakeKuma } from './fake-kuma.js';
import { waitFor } from './helpers.js';

/** Events that change Kuma. None of them may reach the fake, whatever the account can do. */
const WRITE_EVENTS = ['pauseMonitor', 'resumeMonitor', 'deleteMonitor', 'add', 'editMonitor'];

let kuma: FakeKuma;
let client: KumaClient;

beforeEach(async () => {
  kuma = new FakeKuma();
  await kuma.start();
  client = new KumaClient({
    url: kuma.url,
    username: kuma.username,
    password: kuma.password,
    state: new KumaState(),
    reconnectMinMs: 20,
    reconnectMaxMs: 100,
    loginRequiredWaitMs: 200,
    ackTimeoutMs: 500,
  });
  vi.spyOn(console, 'error').mockImplementation(() => {});
  client.start();
  await waitFor(() => client.loggedIn, { description: 'logged in' });
});

afterEach(async () => {
  client.stop();
  await kuma.stop();
  vi.restoreAllMocks();
});

describe('KumaClient read-only guard', () => {
  it.each(WRITE_EVENTS)('refuses "%s" synchronously and sends nothing', (event) => {
    expect(() => client.emitRead(event)).toThrow(/read-only/);
  });

  it('does not deliver refused events to Kuma, even after a later legitimate read', async () => {
    expect(() => client.emitRead('pauseMonitor', 1)).toThrow();
    expect(() => client.emitRead('deleteMonitor', 1)).toThrow();

    // A legitimate read sent afterwards proves the fake had the chance to see anything that leaked.
    await client.latestImportantHeartbeat(1);

    const names = kuma.received.map((entry) => entry.event);
    for (const event of WRITE_EVENTS) expect(names).not.toContain(event);
  });

  it('only ever receives the events of the read list', async () => {
    await client.latestImportantHeartbeat(1);
    await client.getMonitorBeats(1, 24);

    const allowed = new Set<string>(READ_EVENTS);
    const unexpected = kuma.received.map((entry) => entry.event).filter((event) => !allowed.has(event));
    expect(unexpected).toEqual([]);
  });

  it('READ_EVENTS is frozen', () => {
    expect(Object.isFrozen(READ_EVENTS)).toBe(true);
  });
});
