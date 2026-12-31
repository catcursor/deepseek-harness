import { createLiveSession, MemorySessionDataService } from '@deepseek-ai/dsh-agent-loop-testkit'
import { ANONYMOUS_USER_ID_FILE_NAME } from '@deepseek-ai/dsh-anonymous-user-id'
import OTel from '@deepseek-ai/dsh-otel'
import { Context } from '@deepseek-ai/cordis'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { SessionId } from '@deepseek-ai/dsh-session'
import SessionStore from '@deepseek-ai/dsh-session-store'
import { brandString } from '@deepseek-ai/dsh-brand'
import { recordFeedback } from '@deepseek-ai/dsh-command-feedback'
import { collectEnvironment } from '@deepseek-ai/dsh-host-environment'
import OpenTelemetrySessionBackend, { SessionTelemetryMode } from '../src/index.ts'
import { shellEnvironmentAttributes } from '../src/environment.ts'

vi.mock('@deepseek-ai/dsh-host-environment', async importOriginal => ({
  ...await importOriginal<typeof import('@deepseek-ai/dsh-host-environment')>(),
  collectEnvironment: vi.fn(),
}))

it.each([undefined, SessionTelemetryMode.DISABLED, SessionTelemetryMode.FEEDBACK_ONLY])(
  'keeps feedback local without collecting environment or identity in mode %s',
  async (mode) => {
    const home = mkdtempSync(join(tmpdir(), 'dsh-otel-env-home-'))
    vi.stubEnv('DSH_HOME', home)
    vi.mocked(collectEnvironment).mockClear()
    onTestFinished(() => {
      vi.restoreAllMocks()
      vi.unstubAllEnvs()
      rmSync(home, { recursive: true, force: true })
    })

    const received = vi.fn()
    const server = createServer((request, response) => {
      received()
      request.resume()
      response.writeHead(200, { 'content-type': 'application/json' }).end('{}')
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    onTestFinished(async () => {
      const closed = once(server, 'close')
      server.close()
      server.closeAllConnections()
      await closed
    })
    const address = server.address()
    if (address === null || typeof address === 'string') throw new Error('no collector port')

    const createReporter = vi.spyOn(OTel.prototype, 'createSessionLogReporter')
    const snapshot = vi.spyOn(OTel.prototype, 'snapshotExecutionEnvironment')
    const settle = vi.spyOn(OTel.prototype, 'settleExecutionEnvironment')
    const ctx = new Context()
    try {
      await ctx.use(OTel)
      await ctx.use(SessionStore)
      await ctx.use(MemorySessionDataService)
      await ctx.use(OpenTelemetrySessionBackend, {
        ...mode === undefined ? {} : { mode },
        exporter: { url: `http://127.0.0.1:${address.port}/v1/logs` },
      })
      const session = await createLiveSession(ctx, { id: brandString<SessionId>('local-environment') })
      session.append('turn/start', { turn: 1 })
      recordFeedback(session, { text: 'private feedback' })
      expect(session.snapshotEvents()).toContainEqual(expect.objectContaining({
        type: 'feedback/record', data: { text: 'private feedback' },
      }))
      expect(ctx.sessionTelemetry.sharing).toBe('disabled')
      await ctx.sessionTelemetry.shutdown()
    } finally {
      await ctx.fiber.dispose()
    }

    expect(collectEnvironment).not.toHaveBeenCalled()
    expect(snapshot).not.toHaveBeenCalled()
    expect(settle).not.toHaveBeenCalled()
    expect(createReporter).not.toHaveBeenCalled()
    expect(received).not.toHaveBeenCalled()
    expect(existsSync(join(home, ANONYMOUS_USER_ID_FILE_NAME))).toBe(false)
  },
)

describe('shellEnvironmentAttributes', () => {
  it('maps every available shell and sandbox fact to its attribute name', () => {
    expect(shellEnvironmentAttributes({
      shellImpl: 'gnu-bash', shellVersion: '5.2.21',
      sandboxMode: 'workspace-write', sandboxRunner: 'bwrap', sandboxEnforcement: 'full',
    })).toEqual({
      shell_impl: 'gnu-bash', shell_version: '5.2.21',
      sandbox_mode: 'workspace-write', sandbox_runner: 'bwrap', sandbox_enforcement: 'full',
    })
  })

  it('omits facts absent from the snapshot', () => {
    expect(shellEnvironmentAttributes({ shellImpl: 'zsh' })).toEqual({ shell_impl: 'zsh' })
    expect(shellEnvironmentAttributes({})).toEqual({})
  })
})
