import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    globals: true,
    environment: 'node',
    include: ['src/**/*.test.ts'],
    // Aparta la compuerta de login real del equipo: una prueba no debe leerla ni borrarla.
    env: { LOGIN_GATE_FILE: join(tmpdir(), 'visa-login-gate.vitest.json') },
  },
});
