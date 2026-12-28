import { describe, it, expect, vi, beforeEach } from 'vitest';

const mockProxyFetch = vi.fn();
vi.mock('../proxy-fetch.js', () => ({
  proxyFetch: async (...args: any[]) => ({
    response: await mockProxyFetch(...args),
    meta: { proxyAttemptIp: null, fallbackReason: null, websharePoolSize: 0 },
  }),
}));

import { VisaClient } from '../visa-client.js';

const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
const limite = () => new Response('', { status: 429 });
const cliente = () => new VisaClient(
  { cookie: 'c', csrfToken: 'x', authenticityToken: 'a' },
  { scheduleId: '1', applicantIds: ['1'], consularFacilityId: '25', ascFacilityId: '26', proxyProvider: 'direct', userId: '1', locale: 'es-co' },
);

describe('429 por peticiones simultaneas', () => {
  beforeEach(() => mockProxyFetch.mockReset());

  it('las horas consulares se reintentan sin lanzar error', async () => {
    mockProxyFetch.mockResolvedValueOnce(limite()).mockResolvedValueOnce(limite()).mockResolvedValueOnce(json({ available_times: ['07:45'] }));
    await expect(cliente().getConsularTimes('2027-01-15')).resolves.toEqual({ available_times: ['07:45'] });
    expect(mockProxyFetch).toHaveBeenCalledTimes(3);
  });

  it('varias consultas de CAS en paralelo terminan todas, aunque el portal rechace algunas', async () => {
    let n = 0;
    mockProxyFetch.mockImplementation(async () => (n++ % 2 === 1 && n < 5 ? limite() : json([{ date: '2027-01-04' }])));
    const c = cliente();
    const r = await Promise.all(['07:15', '07:30', '07:45', '08:15'].map((h) => c.getCasDays('2027-01-15', h)));
    expect(r.every((d) => d[0]!.date === '2027-01-04')).toBe(true);
  });

  it('un 429 sostenido sube como error tras 4 peticiones', async () => {
    mockProxyFetch.mockImplementation(async () => limite());
    await expect(cliente().getCasTimes('2027-01-04', '2027-01-15', '07:45')).rejects.toThrow('HTTP 429');
    expect(mockProxyFetch).toHaveBeenCalledTimes(4);
  });

  it('la consulta de rutina NO se reintenta', async () => {
    mockProxyFetch.mockImplementation(async () => limite());
    await expect(cliente().getConsularDays()).rejects.toThrow('HTTP 429');
    expect(mockProxyFetch).toHaveBeenCalledTimes(1);
  });

  it('el POST que mueve la cita NUNCA se repite', async () => {
    mockProxyFetch.mockImplementation(async () => limite());
    await expect(cliente().reschedule('2027-01-15', '07:45', '2027-01-04', '07:45')).resolves.toBe(false);
    expect(mockProxyFetch).toHaveBeenCalledTimes(1);
  });
});
