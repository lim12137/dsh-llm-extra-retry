/**
 * dsh-llm-extra-retry — one extra recovery policy for the model-request
 * failure waterfall.
 *
 * The built-in `@deepseek-ai/dsh-llm-retry` executor retries the codes its
 * default normal policy lists (EMPTY_RESPONSE, RATE_LIMIT, SERVER, TIMEOUT,
 * TRANSPORT) with bounded exponential backoff. `PI_AI_ERROR` — the fallback
 * classification `dsh-llm-pi-ai` assigns to any upstream error text it cannot
 * recognize — is NOT on that list, so such failures close the step
 * immediately.
 *
 * This plugin listens on the same `agent/request-error` waterfall and handles
 * ONLY `PI_AI_ERROR`: wait a fixed 20 seconds (cancellable by request abort or
 * plugin disposal), then return `{ kind: 'retry' }` so the agent loop opens a
 * retry round with the identical provider/model request. One retry per failed
 * step; a second consecutive PI_AI_ERROR delegates onward and the step fails
 * as before.
 *
 * Composition safety:
 *   - Every other code is delegated via `next()` untouched, so the built-in
 *     executor keeps its exact default behavior.
 *   - Bookkeeping reuses the durable `llm/retry` / `llm/retry-started` event
 *     shapes under this plugin's own policyKey, so neither implementation
 *     miscounts the other's attempts and the UI renders the wait normally.
 */

export const name = 'llm-extra-retry';

export const inject = ['timer'];

const CODE = 'PI_AI_ERROR';
const DELAY_MS = 20_000;
const MAX_RETRIES = 1;
const POLICY_KEY = JSON.stringify(['dsh-llm-extra-retry', 'normal', MAX_RETRIES, [CODE], DELAY_MS]);

export function apply(ctx) {
	let disposed = false;
	const active = new Set();
	const pendingCancels = new Set();

	function track(promise) {
		const tracked = promise.finally(() => active.delete(tracked));
		active.add(tracked);
		return tracked;
	}

	/** Cancellable fixed delay: resolves true on elapse, false on abort/dispose. */
	function delay(delayMs, signal) {
		if (disposed || signal.aborted) return Promise.resolve(false);
		return new Promise((resolve) => {
			let settled = false;
			const cancels = [];
			function done(value) {
				if (settled) return;
				settled = true;
				pendingCancels.delete(cancelAll);
				for (const dispose of cancels) {
					try { dispose(); } catch {}
				}
				resolve(value);
			}
			const cancelAll = () => done(false);
			pendingCancels.add(cancelAll);
			cancels.push(ctx.timeout(() => done(true), delayMs));
			const onAbort = () => done(false);
			signal.addEventListener('abort', onAbort);
			cancels.push(() => signal.removeEventListener('abort', onAbort));
		});
	}

	async function recover(payload, next) {
		const failure = payload.failure;
		if (!failure || failure.code !== CODE) return next();
		const { agent, turn, step, provider, signal } = payload;
		if (disposed || signal.aborted) return next();

		const prior = agent.session.events.findLast((event) => event.type === 'llm/retry'
			&& event.data && event.data.turn === turn && event.data.step === step
			&& event.data.provider === provider && event.data.policyKey === POLICY_KEY);
		const previousRetry = prior?.data?.retry ?? 0;
		if (previousRetry >= MAX_RETRIES) return next();

		const retry = previousRetry + 1;
		const retryId = prior?.data?.retryId ?? `dsh-llm-extra-retry:${provider}:${turn}:${step}`;
		const recordedFailure = { code: failure.code };
		if (typeof failure.message === 'string') recordedFailure.message = failure.message;

		agent.session.append('llm/retry', {
			retryId,
			turn,
			step,
			provider,
			mode: 'normal',
			policyKey: POLICY_KEY,
			retry,
			maxRetries: MAX_RETRIES,
			delayMs: DELAY_MS,
			failure: recordedFailure,
		});

		const waited = await delay(DELAY_MS, signal);
		if (!waited || disposed || signal.aborted) return undefined;

		agent.session.append('llm/retry-started', { retryId, turn, step, retry });
		return { kind: 'retry' };
	}

	const disposeListener = ctx.on('agent/request-error', (payload, next) => {
		if (disposed) return Promise.resolve(undefined);
		return track(recover(payload, next));
	});

	ctx.effect(() => async () => {
		disposed = true;
		disposeListener();
		for (const cancel of [...pendingCancels]) {
			try { cancel(); } catch {}
		}
		await Promise.allSettled([...active]);
	}, 'dsh-llm-extra-retry: cancel waits and drain active recovery');
}
