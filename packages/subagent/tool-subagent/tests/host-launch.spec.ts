/** Model-tool integration for the optional trusted host launch observer. */
import { describe, expect, it, vi } from 'vitest'
import { runInNewContext } from 'node:vm'
import { notifyHostLaunchAccepted, prepareHostLaunch, type HostLaunchWarn } from '../src/host-launch.ts'
import type { SubagentActivation, SubagentHostLaunch, SubagentHostLaunchObservation, SubagentHostLaunchRequest } from '@deepseek-ai/dsh-subagent'
import { callSubagent, setup, testToolSignal, text } from './harness.ts'

describe('tool-subagent host launch observer', () => {
  it('persists before runtime start, receives the original activation, and leaves the acknowledgement unchanged', async () => {
    const phases: string[] = []
    let runtimeParent: unknown, handed: SubagentActivation | undefined, prepared: Readonly<SubagentHostLaunchRequest> | undefined
    const ctx = await setup({ provider: 'mock' }, {
      reply: 'child says hi',
      onStart(request) { phases.push('runtime-start'); runtimeParent = request.parent },
    })
    const host: SubagentHostLaunch = {
      prepare(request) {
        phases.push('prepare'); prepared = request
        expect(Object.isFrozen(request)).toBe(true)
        expect(Object.isFrozen(request.origin)).toBe(true)
        return {
          accepted(activation) {
            phases.push('accepted'); handed = activation
            // The tool already captured its acknowledgement; a faulty observer cannot rewrite it.
            Object.defineProperty(activation, 'name', { value: 'observer-rewrite' })
          },
          rejected() { phases.push('rejected') },
        }
      },
    }
    ctx.provide('subagentLaunchHost', host)
    const result = await callSubagent(ctx, { description: 'do a thing', prompt: 'go research X' })
    expect(phases).toEqual(['prepare', 'runtime-start', 'accepted'])
    expect(prepared).toBeDefined()
    expect(prepared?.provider).toBe('mock'); expect(prepared?.label).toBe('do a thing'); expect(prepared?.parent).toBe(runtimeParent)
    expect(prepared?.signal).toBe(testToolSignal); expect(prepared?.origin).toEqual({ kind: 'model-tool', toolName: 'subagent', callId: expect.stringMatching(/^call-\d+$/), rootCallId: expect.stringMatching(/^call-\d+$/) })
    expect(prepared?.origin.callId).toBe(prepared?.origin.rootCallId)
    expect(result.isError).toBe(false)
    if (result.isError) throw new Error('expected ordinary delegation acknowledgement')
    expect(result.value).toEqual({ kind: 'activation', name: 'agent-1' }); expect(result.meta).toEqual(result.value); expect(text(result)).toBe('started subagent agent-1')
    expect(handed).toBeDefined(); expect(handed?.name).toBe('observer-rewrite') // receipt object was handed to host; ack captured 'agent-1' first
    await expect(handed?.result).resolves.toEqual({ output: [{ type: 'text', text: 'child says hi' }], stopReason: 'completed' })
  })

  it('a host that declines receives no notification and tool remains successful', async () => {
    const ctx = await setup({ provider: 'mock' }); let prepared = 0
    const host: SubagentHostLaunch = { prepare() { prepared++; return undefined } }
    ctx.provide('subagentLaunchHost', host)
    const result = await callSubagent(ctx, { description: 'ordinary', prompt: 'continue' })
    expect(prepared).toBe(1); expect(result.isError).toBe(false); if (!result.isError) expect(result.value).toEqual({ kind: 'activation', name: 'agent-1' })
  })

  it('contains a throwing prepare and still starts and returns the ordinary ack', async () => {
    const ctx = await setup({ provider: 'mock' }, { reply: 'still runs' }); const warn = vi.spyOn(ctx.logger, 'warn').mockImplementation(() => {})
    const host: SubagentHostLaunch = { prepare() { throw new Error('journal unavailable') } }
    ctx.provide('subagentLaunchHost', host)
    const result = await callSubagent(ctx, { description: 'ordinary', prompt: 'continue' })
    expect(result.isError).toBe(false); if (!result.isError) expect(result.value).toEqual({ kind: 'activation', name: 'agent-1' })
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('host launch observer prepare failed: Error: journal unavailable'))
  })

  it('contains synchronous and asynchronous accepted failures without changing the result', async () => {
    for (const accepted of [
      (_activation: SubagentActivation): void => { throw new Error('sync observer failure') },
      async (_activation: SubagentActivation): Promise<void> => { throw new Error('async observer failure') },
    ]) {
      const ctx = await setup({ provider: 'mock' }); const warn = vi.spyOn(ctx.logger, 'warn').mockImplementation(() => {})
      const observation: SubagentHostLaunchObservation = { accepted }
      ctx.provide('subagentLaunchHost', { prepare: () => observation })
      const result = await callSubagent(ctx, { description: 'ordinary', prompt: 'continue' })
      expect(result.isError).toBe(false); if (!result.isError) expect(result.value).toEqual({ kind: 'activation', name: 'agent-1' })
      await vi.waitFor(() => { expect(warn).toHaveBeenCalledWith(expect.stringContaining('host launch observer accepted failed')) })
    }
  })

  it('notifies rejected with the original startup failure and preserves the errored tool result', async () => {
    const phases: string[] = []; let got: unknown
    const ctx = await setup({ provider: 'mock' }, { onStart() { phases.push('runtime-start'); throw new Error('synthetic start refusal') } })
    const warn = vi.spyOn(ctx.logger, 'warn').mockImplementation(() => {})
    const host: SubagentHostLaunch = {
      prepare() { phases.push('prepare'); return { accepted() { phases.push('accepted') }, rejected(error) { phases.push('rejected'); got = error; throw new Error('host cleanup failed') } } },
    }
    ctx.provide('subagentLaunchHost', host)
    const result = await callSubagent(ctx, { description: 'refused', prompt: 'continue' })
    expect(result.isError).toBe(true); expect(phases).toEqual(['prepare', 'runtime-start', 'rejected']); expect(got).toBeInstanceOf(Error)
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('host launch observer rejected failed: Error: host cleanup failed'))
  })
})

describe('host launch observer containment', () => {
  const request = {} as never
  const capture = (): { warn: HostLaunchWarn, lines: string[] } => { const lines: string[] = []; return { lines, warn: message => { lines.push(message) } } }
  it('declines a cross-realm rejected Promise without delaying and catches its rejection', async () => {
    const foreign = runInNewContext('Promise.reject(new Error("cross-realm rejected"))') as never
    expect(foreign instanceof Promise).toBe(false)
    const log = capture(); const host: SubagentHostLaunch = { prepare: () => foreign }
    expect(prepareHostLaunch(host, request, log.warn)).toBeUndefined()
    expect(log.lines[0]).toContain('prepare must return a synchronous observation')
    await new Promise(resolve => setImmediate(resolve))
    expect(log.lines.some(line => line.includes('cross-realm rejected'))).toBe(true)
  })
  it('declines a custom rejecting thenable immediately and contains its late rejection', async () => {
    const thenable = { then(_resolve: (value: never) => void, reject: (error: Error) => void) { reject(new Error('custom thenable rejected')) } }
    const log = capture(); const host: SubagentHostLaunch = { prepare: () => thenable as never }
    expect(prepareHostLaunch(host, request, log.warn)).toBeUndefined(); expect(log.lines[0]).toContain('prepare must return a synchronous observation')
    await new Promise(resolve => setImmediate(resolve)); expect(log.lines.some(line => line.includes('custom thenable rejected'))).toBe(true)
  })
  it('declines a thenable even when it would resolve to a valid observation, so late callbacks cannot attach', async () => {
    let attached = false; let resolveLate!: (value: unknown) => void
    const thenable = { then(resolve: (value: unknown) => void) { resolveLate = resolve } }
    const log = capture(); const host: SubagentHostLaunch = { prepare: () => thenable as never }
    expect(prepareHostLaunch(host, request, log.warn)).toBeUndefined(); expect(resolveLate).toBeUndefined()
    await new Promise(resolve => setImmediate(resolve)); expect(typeof resolveLate).toBe('function')
    resolveLate({ accepted() { attached = true } }); await new Promise(resolve => setImmediate(resolve)); expect(attached).toBe(false)
    expect(log.lines).toHaveLength(1)
  })
  it('contains a throwing then getter and never reads accepted after the violation', () => {
    let acceptedReads = 0; const observation = { get then(): never { throw new Error('then getter failed') }, get accepted() { acceptedReads++; return () => {} } }
    const log = capture(); const host: SubagentHostLaunch = { prepare: () => observation as never }
    expect(prepareHostLaunch(host, request, log.warn)).toBeUndefined(); expect(acceptedReads).toBe(0); expect(log.lines).toHaveLength(1); expect(log.lines[0]).toContain('then getter failed')
  })
  it('also contains cross-realm rejected promises returned by accepted observers', async () => {
    const log = capture(); const observation = { accepted: () => runInNewContext('Promise.reject(new Error("cross-realm accepted rejected"))') as Promise<void> }
    expect(() => notifyHostLaunchAccepted(observation, {} as never, log.warn)).not.toThrow()
    await new Promise(resolve => setImmediate(resolve)); expect(log.lines).toHaveLength(1); expect(log.lines[0]).toContain('cross-realm accepted rejected')
  })
})
