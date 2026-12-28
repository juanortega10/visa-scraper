import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { DaySlot } from '../visa-client.js';
import type { RescheduleBot } from '../reschedule-logic.js';

// ── DB mock (same shape as reschedule-cas-cache.test.ts) ──
const { mockDbSelect, mockDbUpdate, mockDbInsert } = vi.hoisted(() => ({
  mockDbSelect: vi.fn(),
  mockDbUpdate: vi.fn(),
  mockDbInsert: vi.fn(),
}));

function chain(resolveValue: any) {
  const c: any = {};
  for (const m of ['from', 'where', 'orderBy', 'limit', 'offset', 'set', 'values']) {
    c[m] = () => c;
  }
  c.returning = () => Promise.resolve(resolveValue);
  c.then = (res: any, rej?: any) => Promise.resolve(resolveValue).then(res, rej);
  c.catch = (fn: any) => Promise.resolve(resolveValue).catch(fn);
  return c;
}

vi.mock('../../db/client.js', () => ({
  db: {
    select: (...args: any[]) => mockDbSelect(...args),
    insert: (...args: any[]) => mockDbInsert(...args),
    update: (...args: any[]) => mockDbUpdate(...args),
  },
}));

vi.mock('../../db/schema.js', () => ({
  bots: { _name: 'bots', id: 'bots.id', currentConsularDate: 'bots.currentConsularDate', rescheduleCount: 'bots.rescheduleCount', portalRemainingReschedules: 'bots.portalRemainingReschedules' },
  sessions: { _name: 'sessions', botId: 'sessions.botId' },
  rescheduleLogs: { _name: 'rescheduleLogs' },
}));

vi.mock('drizzle-orm', () => ({
  eq: (...args: any[]) => ({ _op: 'eq', args }),
  sql: (strings: TemplateStringsArray) => `sql:${strings.join('')}`,
  or: (...args: any[]) => ({ _op: 'or', args }),
  lt: (...args: any[]) => ({ _op: 'lt', args }),
  gt: (...args: any[]) => ({ _op: 'gt', args }),
  isNull: (...args: any[]) => ({ _op: 'isNull', args }),
  and: (...args: any[]) => ({ _op: 'and', args }),
}));

vi.mock('@trigger.dev/sdk/v3', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock('../../trigger/notify-user.js', () => ({
  notifyUserTask: { trigger: vi.fn().mockResolvedValue({}) },
}));

vi.mock('../encryption.js', () => ({
  encrypt: (v: string) => `enc:${v}`,
  decrypt: (v: string) => v.replace('enc:', ''),
}));

const NOW = new Date('2026-12-26T21:30:00Z');

/** Atrasar la cita: actual 2027-01-12, ventana 2027-01-13 → 2027-01-27, un solo movimiento. */
const WINDOW = { targetDateAfter: '2027-01-13', targetDateBefore: '2027-01-28', maxCasGapDays: 12 };
const ACTUAL = '2027-01-12';

function makeClient(overrides: Record<string, any> = {}) {
  return {
    getConsularDays: vi.fn().mockResolvedValue([]),
    getConsularTimes: vi.fn().mockResolvedValue({ available_times: ['09:15'] }),
    getCasDays: vi.fn().mockResolvedValue([]),
    getCasTimes: vi.fn().mockResolvedValue({ available_times: ['07:45'] }),
    reschedule: vi.fn().mockResolvedValue(true),
    getCurrentAppointment: vi.fn().mockResolvedValue(null),
    getSession: vi.fn().mockReturnValue({ cookie: 'c', csrfToken: 't', authenticityToken: 'a' }),
    getConfig: vi.fn().mockReturnValue({ proxyProvider: 'direct' }),
    updateSession: vi.fn(),
    refreshTokens: vi.fn().mockResolvedValue(undefined),
    // Edad del token precalentado. Infinity = desconocida, o sea siempre se refresca:
    // es el comportamiento historico que estos casos ya cubren.
    getTokensAgeMs: vi.fn().mockReturnValue(Number.POSITIVE_INFINITY),
    getTokensRefreshedAt: vi.fn().mockReturnValue(null),
    ensureTokens: vi.fn().mockResolvedValue(true),
    ...overrides,
  } as any;
}

function makeBot(currentConsularDate: string): RescheduleBot {
  return {
    currentConsularDate,
    currentConsularTime: '09:30',
    currentCasDate: '2027-02-24',
    currentCasTime: '08:45',
    ascFacilityId: '26',
    sniperMode: true,
    ...WINDOW,
  };
}

/** El cupo atomico: el primer UPDATE con `returning` gana y los siguientes no devuelven filas. */
function setupDbMocks() {
  let usados = 0;
  mockDbSelect.mockReturnValue(chain([{ currentConsularDate: ACTUAL }]));
  mockDbInsert.mockReturnValue(chain([]));
  mockDbUpdate.mockImplementation(() => {
    const c = chain([]);
    c.returning = () => Promise.resolve(usados++ === 0 ? [{ rescheduleCount: 1 }] : []);
    return c;
  });
}

/** getCasDays mock driven by a consular date → CAS dates map. */
function casDaysFor(map: Record<string, string[]>) {
  return vi.fn().mockImplementation(async (consularDate: string): Promise<DaySlot[]> =>
    (map[consularDate] ?? []).map((date) => ({ date, business_day: true })));
}

async function run(opts: {
  bot: RescheduleBot;
  client: any;
  days: DaySlot[];
  maxAttempts?: number;
}) {
  const { executeReschedule } = await import('../reschedule-logic.js');
  return executeReschedule({
    client: opts.client,
    botId: 1,
    bot: opts.bot,
    dateExclusions: [],
    timeExclusions: [],
    preFetchedDays: opts.days,
    casCacheJson: null,
    dryRun: false,
    maxAttempts: opts.maxAttempts ?? 3,
    maxReschedules: 1,
    portalRemaining: 2,
    pending: [],
  });
}

/** Dias de CAS que devolvio el portal (es-co) para cada fecha consular, 2026-12-26. */
const CAS_REAL = {
  '2027-01-14': ['2027-01-02', '2027-01-04', '2027-01-05', '2027-01-06', '2027-01-07', '2027-01-08'],
  '2027-01-20': ['2027-01-08', '2027-01-12', '2027-01-13', '2027-01-14', '2027-01-15', '2027-01-16'],
  '2027-01-27': ['2027-01-16', '2027-01-19', '2027-01-20', '2027-01-21', '2027-01-22', '2027-01-23'],
};
const dia = (date: string): DaySlot => ({ date, business_day: true });

describe('sniper que ATRASA la cita con un solo movimiento', () => {
  beforeEach(() => { vi.clearAllMocks(); vi.useFakeTimers(); vi.setSystemTime(NOW); setupDbMocks(); });

  async function probar(fechas: string[], despues: string, extra: Partial<RescheduleBot> = {}) {
    const days = fechas.map(dia);
    const client = makeClient({
      getConsularDays: vi.fn().mockResolvedValue(days), getCasDays: casDaysFor(CAS_REAL),
      getCurrentAppointment: vi.fn().mockResolvedValue({ consularDate: despues, consularTime: '09:15', casDate: null, casTime: null }),
    });
    return { client, r: await run({ bot: { ...makeBot(ACTUAL), currentCasDate: '2027-01-06', ...extra }, client, days }) };
  }

  it('toma una fecha posterior con el CAS dentro de la ventana, y envia un solo POST', async () => {
    const { client, r } = await probar(['2027-01-20', '2027-01-27', '2027-06-15'], '2027-01-20');
    expect(r.success).toBe(true);
    expect(client.reschedule).toHaveBeenCalledTimes(1);
    expect(client.reschedule).toHaveBeenCalledWith('2027-01-20', '09:15', '2027-01-13', '07:45');
  });

  it('acepta el ultimo dia de la ventana', async () => {
    const { client } = await probar(['2027-01-27'], '2027-01-27');
    expect(client.reschedule).toHaveBeenCalledWith('2027-01-27', '09:15', '2027-01-16', '07:45');
  });

  it.each([['2027-01-08'], ['2027-01-12'], ['2027-01-28'], ['2027-06-15']])('nunca envia un POST para %s, fuera de la ventana', async (f) => {
    const { client, r } = await probar([f], ACTUAL);
    expect(client.reschedule).not.toHaveBeenCalled();
    expect(r.success).toBe(false);
  });

  describe('con casDateAfter: el CAS puede quedar antes de la ventana consular', () => {
    const CAS_ANTES = { targetDateAfter: '2027-01-14', casDateAfter: '2027-01-04' };

    it('toma el 14 de enero con el primer CAS permitido, y envia un solo POST', async () => {
      const { client, r } = await probar(['2027-01-14'], '2027-01-14', CAS_ANTES);
      expect(r.success).toBe(true);
      expect(client.reschedule).toHaveBeenCalledTimes(1);
      expect(client.reschedule).toHaveBeenCalledWith('2027-01-14', '09:15', '2027-01-04', '07:45');
    });

    it.each([['2027-01-08'], ['2027-01-13'], ['2027-01-28']])('la consular %s sigue fuera de la ventana', async (f) => {
      const { client } = await probar([f], ACTUAL, CAS_ANTES);
      expect(client.reschedule).not.toHaveBeenCalled();
    });

    it('no toma un CAS anterior a casDateAfter', async () => {
      const { client, r } = await probar(['2027-01-14'], ACTUAL, { ...CAS_ANTES, casDateAfter: '2027-01-09' });
      expect(client.reschedule).not.toHaveBeenCalled();
      expect(r.success).toBe(false);
    });
  });

  it('no toma el 14 de enero si todo el CAS queda antes de la ventana', async () => {
    const { client, r } = await probar(['2027-01-14'], ACTUAL);
    expect(client.reschedule).not.toHaveBeenCalled();
    expect(r.success).toBe(false);
  });
});
