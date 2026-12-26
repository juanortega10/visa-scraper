import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * Compuerta de login por equipo.
 *
 * El portal limita por IP y por huella TLS, entonces un 429 vale para TODOS los bots del equipo.
 * Sin compuerta cada bot reintenta por su lado: el 2026-12-26 un solo servicio hizo 8.637 logins
 * fallidos en 24 h. Trigger.dev corre cada run en un proceso aparte, por eso el estado va en un archivo.
 */
export const ESPERAS_MIN = [10, 20, 40, 60] as const;

interface EstadoCompuerta { seguidos: number; hastaMs: number }

const archivo = (): string => process.env.LOGIN_GATE_FILE ?? join(tmpdir(), 'visa-login-gate.json');

function leer(): EstadoCompuerta {
  try {
    const e = JSON.parse(readFileSync(archivo(), 'utf-8')) as EstadoCompuerta;
    if (Number.isFinite(e.seguidos) && Number.isFinite(e.hastaMs)) return e;
  } catch { /* sin archivo o ilegible: abierta */ }
  return { seguidos: 0, hastaMs: 0 };
}

/** Milisegundos que faltan para poder intentar un login. 0 = abierta. */
export function esperaDeLoginMs(ahoraMs = Date.now()): number {
  return Math.max(0, leer().hastaMs - ahoraMs);
}

/** Anota un 429 y cierra la compuerta. Un 429 que llega con ella ya cerrada no suma escalon. */
export function anotarLimiteDeLogin(ahoraMs = Date.now()): number {
  const e = leer();
  if (e.hastaMs > ahoraMs) return e.hastaMs - ahoraMs;
  const seguidos = e.seguidos + 1;
  const ms = ESPERAS_MIN[Math.min(seguidos, ESPERAS_MIN.length) - 1]! * 60_000;
  try { writeFileSync(archivo(), JSON.stringify({ seguidos, hastaMs: ahoraMs + ms }), 'utf-8'); } catch { /* sin disco: no frena */ }
  return ms;
}

/** Un login correcto abre la compuerta y reinicia la escalera. */
export function anotarLoginCorrecto(): void {
  if (leer().seguidos === 0) return;
  try { rmSync(archivo(), { force: true }); } catch { /* no fatal */ }
}
