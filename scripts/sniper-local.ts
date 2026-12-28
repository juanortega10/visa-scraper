/**
 * Corre UN bot en modo sniper desde esta maquina, fuera de Trigger.dev.
 *
 * Usa `executeReschedule`, la misma logica de produccion: ventana, limites del CAS, cupo atomico
 * (`maxReschedules`) y verificacion contra el portal. El bot debe quedar en `paused`, para que
 * ningun worker lo tome al mismo tiempo.
 *
 * Uso: npx tsx --env-file=.env scripts/sniper-local.ts <botId> [--commit] [--hasta YYYY-MM-DD] [--minutos N] [--cas-desde YYYY-MM-DD] [--max-dias-cas N]
 *   Sin --commit solo mira. `--hasta` es el primer dia en que ya NO corre (hora Bogota).
 *   `--cas-desde` permite un CAS anterior a la ventana consular. Sin el, la ventana vale para las dos citas.
 *   `--max-dias-cas` busca un CAS a N dias o menos de la consular, el mas cercano que haya. Con el, la cita
 *   actual puede estar ya en la ventana: se cambia por otra de la ventana si sus dos citas quedan mas cerca.
 *
 * Salidas: 0 movio la cita · 2 el portal bloquea · 3 fin del plazo · 4 la cita no coincide con la base · 1 configuracion
 */
import { eq } from 'drizzle-orm';
import { db } from '../src/db/client.js';
import { bots, excludedDates, excludedTimes, pollLogs } from '../src/db/schema.js';
import { decrypt } from '../src/services/encryption.js';
import { performLogin } from '../src/services/login.js';
import { VisaClient } from '../src/services/visa-client.js';
import { executeReschedule } from '../src/services/reschedule-logic.js';
import { getEffectiveInterval } from '../src/services/scheduling.js';
import { addDays, computeMinDate, filterDates, isSniperActive, isWithinWindow } from '../src/utils/date-helpers.js';

const opt = (n: string) => { const i = process.argv.indexOf(n); return i > 0 ? process.argv[i + 1] : undefined; };
const botId = Number(process.argv[2]);
const commit = process.argv.includes('--commit');
const hasta = opt('--hasta');
const casDesde = opt('--cas-desde');
if (process.argv.includes('--cas-desde') && !/^\d{4}-\d{2}-\d{2}$/.test(casDesde ?? '')) { console.error('--cas-desde necesita YYYY-MM-DD'); process.exit(1); }
const maxDiasCas = opt('--max-dias-cas') ? Number(opt('--max-dias-cas')) : null;
if (process.argv.includes('--max-dias-cas') && !(Number.isInteger(maxDiasCas) && maxDiasCas! >= 3)) { console.error('--max-dias-cas necesita un entero de 3 o mas'); process.exit(1); }
const finMs = opt('--minutos') ? Date.now() + Number(opt('--minutos')) * 60_000 : Infinity;

const RELOGIN_MS = 40 * 60_000;
const HEARTBEAT_MS = Number(process.env.SNIPER_HEARTBEAT_S ?? 300) * 1000;
/** Separacion minima entre CAS y consular, en dias. */
const MIN_DIAS_CAS = 3;
/** Con `--cas-desde`, el CAS nuevo queda minimo a estos dias de hoy, para que el cliente alcance a enterarse. */
const MIN_AVISO_CAS = 2;
/** Espera tras un rechazo del portal. Nunca se reintenta el login seguido: eso fue lo que bloqueo al Pi. */
const ESPERA_BLOQUEO_MIN = [10, 20, 30, 60, 60];

const dormir = (ms: number) => new Promise((r) => setTimeout(r, ms));
const hoyBogota = () => new Date().toLocaleDateString('sv-SE', { timeZone: 'America/Bogota' });
const log = (...a: unknown[]) => console.log(new Date().toLocaleString('sv-SE', { timeZone: 'America/Bogota' }), ...a);
const salir = (code: number, msg: string): never => { log(`FIN(${code})`, msg); process.exit(code); };

async function leerBot() {
  const [b] = await db.select().from(bots).where(eq(bots.id, botId));
  return b ?? salir(1, `el bot ${botId} no existe`);
}

let bot = await leerBot();
/** Primer dia aceptado para el CAS. Se calcula en cada uso porque depende de hoy. */
const casMinimo = () => {
  if (!casDesde) return bot.targetDateAfter;
  const aviso = addDays(hoyBogota(), MIN_AVISO_CAS);
  return aviso > casDesde ? aviso : casDesde;
};
if (bot.status !== 'paused') salir(1, `el bot esta '${bot.status}'; debe estar en paused para no correr dos veces`);
if (!isSniperActive(bot.sniperMode, bot.targetDateAfter, bot.targetDateBefore)) salir(1, 'falta sniperMode o la ventana');
const separacion = (consular: string | null | undefined, cas: string | null | undefined) =>
  consular && cas ? (Date.parse(consular) - Date.parse(cas)) / 864e5 : null;
const diasActuales = separacion(bot.currentConsularDate, bot.currentCasDate);
if (isWithinWindow(bot.currentConsularDate, bot.targetDateAfter, bot.targetDateBefore)
  && (maxDiasCas === null || (diasActuales !== null && diasActuales <= maxDiasCas))) salir(1, 'la cita actual ya cumple lo que se busca');
if (bot.maxReschedules == null) salir(1, 'falta maxReschedules: este proceso exige un tope');
if (bot.rescheduleCount >= bot.maxReschedules!) salir(1, `sin cupo: ${bot.rescheduleCount}/${bot.maxReschedules}`);

const original = { consular: bot.currentConsularDate, cas: bot.currentCasDate };
/** La cita cambio si cambio cualquiera de las dos fechas. Con `--max-dias-cas` la consular puede quedar el mismo dia. */
const cambio = (a: { consularDate: string; casDate: string | null }) => a.consularDate !== original.consular || (!!a.casDate && a.casDate !== original.cas);
const intervaloMs = getEffectiveInterval(bot.locale, bot.pollIntervalSeconds, bot.targetPollsPerMin) * 1000;
const cred = {
  email: decrypt(bot.visaEmail), password: decrypt(bot.visaPassword),
  scheduleId: bot.scheduleId, applicantIds: bot.applicantIds, locale: bot.locale,
};
const dateExclusions = (await db.select().from(excludedDates).where(eq(excludedDates.botId, botId)))
  .map((d) => ({ startDate: d.startDate, endDate: d.endDate }));
const timeExclusions = (await db.select().from(excludedTimes).where(eq(excludedTimes.botId, botId)))
  .map((t) => ({ date: t.date, timeStart: t.timeStart, timeEnd: t.timeEnd }));

log(`bot ${botId} | ${commit ? 'COMMIT: puede mover la cita' : 'solo mira'} | cada ${intervaloMs / 1000}s | ventana [${bot.targetDateAfter}, ${bot.targetDateBefore}) | CAS desde ${casMinimo()}${maxDiasCas ? `, a ${maxDiasCas} dias o menos` : ''} | cita ${original.consular} CAS ${original.cas} | cupo ${bot.rescheduleCount}/${bot.maxReschedules}${hasta ? ` | para el ${hasta}` : ''}`);

let client: VisaClient | null = null;
let loginMs = 0, bloqueos = 0, errores = 0, consultas = 0, ultimoLogMs = 0;
const enEspera = new Map<string, number>(); // fecha consular que fallo varias veces -> hasta cuando se ignora

/** Lee la cita real. Si ya no es la original, para: la movio el dueño o la movimos nosotros. */
async function citaEnPortal(c: VisaClient) {
  const a = (await c.getCurrentAppointment()) ?? (await c.getCurrentAppointment());
  if (!a) throw new Error('no se pudo leer la cita del portal');
  return a;
}

/**
 * Ultima barrera antes de cada POST. `executeReschedule` puede enviar otro POST si el anterior devolvio
 * `false`, y ese `false` no prueba que la cita siga igual. Con pocos intentos en el portal, un segundo
 * envio a ciegas gasta uno de mas. Tambien revisa ventana y separacion minima de las dos citas.
 */
let posts = 0;
function protegerPost(c: VisaClient) {
  const enviar = c.reschedule.bind(c);
  c.reschedule = async (consular, hora, cas, casHora) => {
    const dias = separacion(consular, cas);
    const ok = isWithinWindow(consular, bot.targetDateAfter, bot.targetDateBefore)
      && (bot.skipCas || (isWithinWindow(cas, casMinimo(), bot.targetDateBefore) && dias !== null && dias >= MIN_DIAS_CAS && (maxDiasCas === null || dias <= maxDiasCas)));
    if (!ok) { log(`POST rechazado por la barrera: consular ${consular} CAS ${cas}`); return false; }
    if (posts > 0) {
      const a = await citaEnPortal(c);
      if (cambio(a)) salir(0, `CITA MOVIDA por un POST anterior: consular ${a.consularDate} ${a.consularTime} | CAS ${a.casDate} ${a.casTime}`);
    }
    posts++;
    log(`POST ${posts}: consular ${consular} ${hora} | CAS ${cas} ${casHora}`);
    return enviar(consular, hora, cas, casHora);
  };
}

async function entrar(): Promise<VisaClient> {
  const s = await performLogin({ ...cred, botId });
  const c = new VisaClient(
    { cookie: s.cookie, csrfToken: s.csrfToken || '', authenticityToken: s.authenticityToken || '' },
    { scheduleId: bot.scheduleId, applicantIds: bot.applicantIds, consularFacilityId: bot.consularFacilityId,
      ascFacilityId: bot.ascFacilityId, proxyProvider: 'direct', userId: bot.userId, locale: bot.locale },
  );
  await c.refreshTokens();
  protegerPost(c);
  const a = await citaEnPortal(c);
  if (cambio(a)) salir(4, `el portal muestra consular ${a.consularDate} CAS ${a.casDate}, la base dice ${original.consular} CAS ${original.cas}`);
  log(`login ok | consular ${a.consularDate} ${a.consularTime} | CAS ${a.casDate} ${a.casTime}`);
  loginMs = Date.now();
  return c;
}

while (Date.now() < finMs) {
  if (hasta && hoyBogota() >= hasta) salir(3, `llego el ${hasta} sin mover la cita. Consultas: ${consultas}`);
  const inicio = Date.now();
  try {
    if (!client || Date.now() - loginMs > RELOGIN_MS) client = await entrar();
    const dias = await client.getConsularDays();
    consultas++; bloqueos = 0; errores = 0;

    const enVentana = filterDates(dias, dateExclusions, bot.targetDateBefore, computeMinDate(bot.minDaysFromToday), bot.targetDateAfter, bot.excludedWeekdays).map((d) => d.date);
    const candidatas = enVentana.filter((d) => (enEspera.get(d) ?? 0) < Date.now());

    if (enVentana.length > 0 || Date.now() - ultimoLogMs > HEARTBEAT_MS) {
      ultimoLogMs = Date.now();
      log(`consulta ${consultas} | ${Date.now() - inicio}ms | ${dias.length} fechas, primera ${dias[0]?.date ?? '-'} | en ventana: ${enVentana.join(' ') || 'ninguna'}`);
      void db.insert(pollLogs).values({
        botId, status: enVentana.length > 0 ? 'ok' : 'filtered_out', earliestDate: dias[0]?.date ?? null,
        datesCount: enVentana.length, rawDatesCount: dias.length, responseTimeMs: Date.now() - inicio,
        topDates: dias.slice(0, 10).map((d) => d.date), provider: 'direct', pollPhase: 'manual_sniper', chainId: 'mac', fetchIndex: consultas,
      }).catch((e) => log('poll_logs fallo:', String(e).slice(0, 120)));
    }

    if (candidatas.length > 0 && commit) {
      bot = await leerBot();
      if (bot.rescheduleCount >= bot.maxReschedules!) salir(4, `el cupo ya se uso: ${bot.rescheduleCount}/${bot.maxReschedules}`);
      const pending: Promise<unknown>[] = [];
      const r = await executeReschedule({
        client, botId, bot: {
          ...bot, casDateAfter: casMinimo(),
          ...(maxDiasCas ? { maxCasGapDays: maxDiasCas, minCasGapDays: MIN_DIAS_CAS, casNearest: true, sniperMoveInWindow: true } : {}),
        }, dateExclusions, timeExclusions,
        preFetchedDays: dias.filter((d) => candidatas.includes(d.date)),
        casCacheJson: null, dryRun: false, pending, loginCredentials: { ...cred, botId },
        maxReschedules: bot.maxReschedules, portalRemaining: bot.portalRemainingReschedules, runId: `mac-${botId}-${consultas}`,
        sessionAgeMs: Date.now() - loginMs,
      });
      await Promise.allSettled(pending);
      log('resultado:', JSON.stringify({ success: r.success, reason: r.reason, date: r.date, hora: r.consularTime, cas: r.casDate, casHora: r.casTime, ms: r.totalDurationMs,
        intentos: r.attempts?.map((a) => `${a.date} ${a.consularTime ?? ''} ${a.failReason}`) }));

      // El portal manda. Se relee siempre que se haya enviado un POST, aunque el resultado diga que fallo.
      const huboPost = r.success || r.attempts?.some((a) => ['post_failed', 'post_error', 'verification_failed'].includes(a.failReason));
      if (huboPost) {
        const a = await citaEnPortal(client);
        const texto = `consular ${a.consularDate} ${a.consularTime} | CAS ${a.casDate} ${a.casTime}`;
        if (cambio(a)) salir(0, `CITA MOVIDA: ${texto}`);
        if (r.success) salir(4, `la base dice exito, pero el portal sigue en ${texto}`);
        log('la cita no cambio:', texto);
      }
      for (const d of r.repeatedlyFailingDates ?? []) enEspera.set(d, Date.now() + 10 * 60_000);
    }
  } catch (e) {
    const m = e instanceof Error ? `${e.message} ${e.cause instanceof Error ? e.cause.message : ''}` : String(e);
    log('error:', m.slice(0, 200));
    client = null;
    if (/429|403|rate_limited|tcp_block|other side closed/i.test(m)) {
      if (bloqueos >= ESPERA_BLOQUEO_MIN.length) salir(2, `el portal sigue bloqueando tras ${bloqueos} esperas`);
      const min = ESPERA_BLOQUEO_MIN[bloqueos++]!;
      log(`el portal bloquea: espero ${min} min`);
      await dormir(min * 60_000);
    } else {
      if (++errores >= 8) salir(2, '8 errores seguidos');
      await dormir(Math.min(errores, 5) * 60_000);
    }
    continue;
  }
  await dormir(Math.max(1000, intervaloMs * (0.95 + Math.random() * 0.1) - (Date.now() - inicio)));
}
salir(3, `fin del plazo. Consultas: ${consultas}`);
