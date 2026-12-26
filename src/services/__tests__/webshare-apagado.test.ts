import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { getEffectiveWebshareUrls, proxyFetch } from '../proxy-fetch.js';

describe('webshare apagado', () => {
  const fetchMock = vi.fn();
  beforeEach(() => {
    vi.stubEnv('WEBSHARE_ENABLED', '');
    vi.stubEnv('WEBSHARE_API_KEY', 'clave-vieja');
    fetchMock.mockReset().mockResolvedValue(new Response('ok'));
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

  it('no consulta la API de webshare aunque exista la clave', async () => {
    expect(await getEffectiveWebshareUrls()).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('un bot con provider webshare y proxyUrls propias sale directo', async () => {
    const { meta } = await proxyFetch('https://example.test/x', {}, 'webshare', ['http://u:p@10.0.0.1:80']);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]![0]).toBe('https://example.test/x');
    expect(meta.proxyAttemptIp).toBeNull();
  });
});
