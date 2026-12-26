import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ respuestas: [] as unknown[][], login: vi.fn(), espera: vi.fn() }));
vi.mock('@trigger.dev/sdk/v3', () => ({
  schedules: { task: (t: unknown) => t }, runs: { retrieve: vi.fn(), cancel: vi.fn() },
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock('../db/client.js', () => ({
  withDbRetry: (f: () => unknown) => f(),
  db: { select: () => ({ from: () => ({ where: () => Promise.resolve(h.respuestas.shift() ?? []) }) }) },
}));
vi.mock('./queues.js', () => ({ visaPollingPerBotQueue: {} }));
vi.mock('./login-visa.js', () => ({ loginVisaTask: { trigger: h.login } }));
vi.mock('./poll-visa.js', () => ({ pollVisaTask: { trigger: vi.fn() } }));
vi.mock('../services/login-gate.js', () => ({ esperaDeLoginMs: h.espera }));

import { pollCronLocal } from './poll-cron.js';

const correr = () => (pollCronLocal as unknown as { run: () => Promise<void> }).run();
const trabado = { id: 332, pollEnvironments: ['dev'], updatedAt: new Date(0) };

describe('poll-cron: reintento de login', () => {
  beforeEach(() => { vi.clearAllMocks(); h.espera.mockReturnValue(0); });

  it('reintenta aunque no haya ningun bot activo', async () => {
    h.respuestas = [[], [trabado]];
    await correr();
    expect(h.login).toHaveBeenCalledTimes(1);
    expect(h.login.mock.calls[0]![0]).toEqual({ botId: 332, chainId: 'dev' });
  });

  it('reintenta aunque los activos sean de otro entorno', async () => {
    h.respuestas = [[{ id: 299, status: 'active', pollEnvironments: [] }], [trabado]];
    await correr();
    expect(h.login).toHaveBeenCalledTimes(1);
  });

  it('no reintenta mientras el portal limita los logins', async () => {
    h.espera.mockReturnValue(60_000);
    h.respuestas = [[], [trabado]];
    await correr();
    expect(h.login).not.toHaveBeenCalled();
  });
});
