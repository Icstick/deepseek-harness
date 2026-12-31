/** Failure-contained invocation of the optional trusted host launch observer. */
import type {
  SubagentActivation,
  SubagentHostLaunch,
  SubagentHostLaunchObservation,
  SubagentHostLaunchRequest,
} from '@deepseek-ai/dsh-subagent'

/** Receives diagnostic lines without participating in the tool result. */
export type HostLaunchWarn = (message: string) => void

function detail(error: unknown): string {
  try {
    return error instanceof Error ? `${error.name}: ${error.message}` : String(error)
  } catch (renderError) {
    void renderError
    return '<unprintable observer failure>'
  }
}

function report(warn: HostLaunchWarn, phase: string, error: unknown): void {
  try {
    warn(`tool-subagent: host launch observer ${phase} failed: ${detail(error)}`)
  } catch (loggingError) {
    // A broken diagnostic sink must not replace the delegation outcome.
    void loggingError
  }
}

function notify(warn: HostLaunchWarn, phase: string, invoke: () => void | Promise<void>): void {
  try {
    const pending = invoke()
    if (pending !== undefined) {
      void Promise.resolve(pending).catch((error: unknown) => { report(warn, phase, error) })
    }
  } catch (error) {
    report(warn, phase, error)
  }
}

/**
 * Prepare an observation synchronously before dispatch. Absence declines;
 * observer failures are logged and contained so the normal launch still runs.
 * A promise from another realm, or any other thenable, violates the synchronous
 * return contract: it is declined without awaiting, and its rejection is handled.
 * @param host - optional host-provided launch observer.
 * @param request - frozen trusted facts for this tool invocation.
 * @param warn - diagnostic sink used only for observer failures.
 * @returns the observation to notify, or undefined when none is attached.
 */
export function prepareHostLaunch(
  host: SubagentHostLaunch | undefined,
  request: Readonly<SubagentHostLaunchRequest>,
  warn: HostLaunchWarn,
): SubagentHostLaunchObservation | undefined {
  if (host === undefined) return undefined
  try {
    const observation = host.prepare(request)
    if (observation === undefined) return undefined
    // Read `then` without assuming this realm's Promise prototype. Promise.resolve
    // below assimilates cross-realm promises and thenables; its rejection handler
    // makes a late failure observable without delaying the tool flow.
    const then: unknown = Reflect.get(observation, 'then')
    if (typeof then === 'function') {
      try {
        void Promise.resolve(observation).catch((error: unknown) => { report(warn, 'prepare', error) })
      } catch (error) {
        report(warn, 'prepare', error)
      }
      report(warn, 'prepare', new TypeError('prepare must return a synchronous observation'))
      return undefined
    }
    if (typeof observation.accepted !== 'function') {
      report(warn, 'prepare', new TypeError('prepare must return an observation or undefined'))
      return undefined
    }
    return observation
  } catch (error) {
    report(warn, 'prepare', error)
    return undefined
  }
}

/**
 * Hand the original activation to the observer without awaiting it.
 * Synchronous throws and asynchronous rejections are logged and contained.
 * @param observation - observation returned by {@link prepareHostLaunch}.
 * @param activation - original runtime activation handle.
 * @param warn - diagnostic sink used only for observer failures.
 */
export function notifyHostLaunchAccepted(
  observation: SubagentHostLaunchObservation | undefined,
  activation: SubagentActivation,
  warn: HostLaunchWarn,
): void {
  if (observation === undefined) return
  notify(warn, 'accepted', () => observation.accepted(activation))
}

/**
 * Report the original dispatch rejection to the observer, contained like acceptance.
 * @param observation - observation returned by {@link prepareHostLaunch}.
 * @param error - original rejection from the subagent runtime.
 * @param warn - diagnostic sink used only for observer failures.
 */
export function notifyHostLaunchRejected(
  observation: SubagentHostLaunchObservation | undefined,
  error: unknown,
  warn: HostLaunchWarn,
): void {
  if (observation === undefined) return
  notify(warn, 'rejected', () => observation.rejected?.(error))
}
