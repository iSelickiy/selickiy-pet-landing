import { afterEach, describe, expect, it, vi } from 'vitest'
import { ControlPlaneError, controlPlaneRequest, getServerOverview, runContainerAction } from '@/lib/controlPlane'

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
})

describe('controlPlane client', () => {
  it('fails closed when internal configuration is missing', async () => {
    await expect(getServerOverview()).rejects.toMatchObject({ status: 503, code: 'CONTROL_PLANE_NOT_CONFIGURED' })
  })

  it('uses the service token and returns server data', async () => {
    vi.stubEnv('CONTROL_PLANE_URL', 'http://bigvps-control:3100/')
    vi.stubEnv('CONTROL_PLANE_TOKEN', 'internal-token')
    const overview = { resources: { memory: { total: 1, used: 1 }, disk: { total: 1, used: 1 } }, services: [] }
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json(overview))
    await expect(getServerOverview()).resolves.toEqual(overview)
    expect(fetchMock).toHaveBeenCalledWith('http://bigvps-control:3100/v1/server', expect.objectContaining({ cache: 'no-store', headers: expect.objectContaining({ Authorization: 'Bearer internal-token' }) }))
  })

  it('sends container actions to the control plane', async () => {
    vi.stubEnv('CONTROL_PLANE_URL', 'http://control:3100')
    vi.stubEnv('CONTROL_PLANE_TOKEN', 'token')
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ success: true, name: 'hello-world', action: 'restart' }))
    await expect(runContainerAction('hello-world', 'restart')).resolves.toEqual({ success: true, name: 'hello-world', action: 'restart' })
    expect(fetchMock).toHaveBeenCalledWith('http://control:3100/v1/containers/hello-world/actions', expect.objectContaining({ method: 'POST', body: JSON.stringify({ action: 'restart' }), signal: expect.any(AbortSignal) }))
  })

  it('preserves safe control-plane errors', async () => {
    vi.stubEnv('CONTROL_PLANE_URL', 'http://control:3100')
    vi.stubEnv('CONTROL_PLANE_TOKEN', 'token')
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ error: { code: 'PROTECTED_CONTAINER', message: 'Контейнер защищён' } }, { status: 409 }))
    await expect(runContainerAction('traefik', 'restart')).rejects.toEqual(new ControlPlaneError(409, 'Контейнер защищён', 'PROTECTED_CONTAINER'))
  })

  it('maps network failures to a temporary availability error', async () => {
    vi.stubEnv('CONTROL_PLANE_URL', 'http://control:3100')
    vi.stubEnv('CONTROL_PLANE_TOKEN', 'token')
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new TypeError('connect failed'))
    await expect(controlPlaneRequest('/v1/server')).rejects.toMatchObject({ status: 502, code: 'CONTROL_PLANE_UNAVAILABLE' })
  })
})
