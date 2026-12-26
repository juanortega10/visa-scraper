import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const mockFetch = vi.fn();
vi.mock('../proxy-fetch.js', async (orig) => ({
  ...(await orig<typeof import('../proxy-fetch.js')>()),
  getEffectiveWebshareUrls: async () => [],
  proxyFetch: async (url: string, o: RequestInit) => ({ response: await mockFetch(url, o), meta: { proxyAttemptIp: null } }),
}));

import { anotarLimiteDeLogin, anotarLoginCorrecto, esperaDeLoginMs } from '../login-gate.js';
import { LoginRateLimitedError, performLogin } from '../login.js';
import { SessionExpiredError, VisaClient } from '../visa-client.js';

const MIN = 60_000;
const CRED = { email: 'a@example.test', password: 'x', scheduleId: '1', applicantIds: ['1'], locale: 'es-co' };
const r429 = () => new Response('', { status: 429 });
let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'gate-'));
  vi.stubEnv('LOGIN_GATE_FILE', join(dir, 'g.json'));
  vi.stubGlobal('fetch', mockFetch);
  vi.spyOn(Math, 'random').mockReturnValue(0);
  mockFetch.mockReset();
});
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.restoreAllMocks(); rmSync(dir, { recursive: true, force: true }); });

describe('compuerta de login', () => {
  it('sube 10, 20, 40, 60 min y se queda en 60', () => {
    let t = 1_000_000;
    const esperas = [];
    for (let i = 0; i < 5; i++) { const ms = anotarLimiteDeLogin(t); esperas.push(ms / MIN); t += ms; }
    expect(esperas).toEqual([10, 20, 40, 60, 60]);
  });

  it('varios 429 en paralelo cuentan como un solo escalon', () => {
    anotarLimiteDeLogin(0);
    expect(anotarLimiteDeLogin(4 * MIN)).toBe(6 * MIN);
    expect(anotarLimiteDeLogin(10 * MIN)).toBe(20 * MIN);
  });

  it('un login correcto reinicia la escalera', () => {
    anotarLimiteDeLogin(0); anotarLimiteDeLogin(10 * MIN);
    anotarLoginCorrecto();
    expect(esperaDeLoginMs(11 * MIN)).toBe(0);
    expect(anotarLimiteDeLogin(11 * MIN)).toBe(10 * MIN);
  });
});

describe('performLogin con HTTP 429', () => {
  it('hace UNA peticion, y el siguiente bot no toca el portal', async () => {
    mockFetch.mockImplementation(async () => r429());
    await expect(performLogin(CRED)).rejects.toBeInstanceOf(LoginRateLimitedError);
    expect(mockFetch).toHaveBeenCalledTimes(1);
    await expect(performLogin({ ...CRED, email: 'otro@example.test' })).rejects.toThrow(/rate_limited/);
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('un error que no es 429 no cierra la compuerta y si prueba NIV', async () => {
    mockFetch.mockImplementation(async () => new Response('', { status: 503 }));
    await expect(performLogin(CRED)).rejects.not.toBeInstanceOf(LoginRateLimitedError);
    expect(mockFetch).toHaveBeenCalledTimes(2);
    expect(esperaDeLoginMs()).toBe(0);
  });
});

describe('VisaClient con HTTP 429', () => {
  const cliente = () => new VisaClient({ cookie: 'c', csrfToken: 't', authenticityToken: 'a' },
    { scheduleId: '1', applicantIds: ['1'], consularFacilityId: '25', ascFacilityId: '26', proxyProvider: 'direct', userId: '1', locale: 'es-co' });

  it('no es sesion vencida', async () => {
    mockFetch.mockImplementation(async () => r429());
    const e = await cliente().getConsularDays().catch((x: unknown) => x);
    expect(e).not.toBeInstanceOf(SessionExpiredError);
    expect(String(e)).toContain('HTTP 429');
  });

  it('un 302 sigue siendo sesion vencida', async () => {
    mockFetch.mockImplementation(async () => new Response(null, { status: 302, headers: { location: '/sign_in' } }));
    await expect(cliente().getConsularDays()).rejects.toBeInstanceOf(SessionExpiredError);
  });
});
