/**
 * One pipeline run: the wall-clock deadline, caller cancellation, the response cache and fetch
 * service, progress reporting, provenance, and output publication.
 *
 * Stopping rules:
 * - Deadline: the run ends with a partial result and writes nothing. The persistent cache keeps
 *   every successful response, so re-running the same request resumes.
 * - Cancellation: the run rejects with "Request aborted" and writes nothing.
 * Once either fires, in-flight requests abort and any error the pipeline raises is replaced by the
 * stop outcome, so a stopped request can never be mistaken for missing evidence.
 */

import { ResponseCache } from '../cache.ts'
import { FetchService, type FetchServiceOptions } from '../http.ts'
import { preflightOutput, publishOutput } from '../output.ts'

export interface RunOptions {
	outputCsv: string
	overwrite: boolean
	cacheDir: string
	deadlineMinutes: number
	/** Recorded in provenance */
	cwd: string
	/** Caller cancellation */
	signal?: AbortSignal
	onProgress?: (progress: RunProgress) => void
	/** Test seams: service origins, retry policy, rate limiters */
	http?: Omit<FetchServiceOptions, 'signal'>
}

export interface RunProgress {
	stage: string
	processed: number
	total: number
}

/** The deadline expired: nothing was written, and a re-run resumes from cache. */
export interface RunStopped {
	completed: false
	stage: string
	processedIds: number
	totalIds: number
	/** Up to 20 unprocessed IDs */
	remainingSample: string[]
	deadlineMinutes: number
}

export interface CacheStats {
	dir: string
	hits: number
	misses: number
	writes: number
}

class DeadlineReached extends Error {}

export class Run {
	readonly tool: string
	/** Unique unversioned gene IDs, in input order */
	readonly geneIds: readonly string[]
	readonly options: RunOptions
	readonly svc: FetchService
	readonly startedUtc = new Date().toISOString()
	private readonly cache: ResponseCache
	private readonly controller = new AbortController()
	private cancelled = false
	private stage = 'starting'
	private readonly done = new Set<string>()

	constructor(tool: string, geneIds: readonly string[], options: RunOptions) {
		this.tool = tool
		this.geneIds = geneIds
		this.options = options
		this.cache = new ResponseCache(options.cacheDir)
		this.svc = new FetchService(this.cache, { ...options.http, signal: this.controller.signal })
	}

	/** Start a named stage; progress and partial results report it. */
	enter(stage: string): void {
		this.stage = stage
		this.report()
	}

	/** Mark genes whose evidence is complete; progress and partial results count them. */
	markDone(...ids: string[]): void {
		if (ids.length === 0) return
		for (const id of ids) this.done.add(id)
		if (this.done.size % 25 === 0 || this.done.size === this.geneIds.length) this.report()
	}

	/** Throw the stop outcome if the deadline or a cancellation has fired. Call after every network step. */
	checkpoint(): void {
		if (!this.controller.signal.aborted) return
		throw this.cancelled ? abortError() : new DeadlineReached()
	}

	get cacheStats(): CacheStats {
		return { dir: this.options.cacheDir, ...this.cache.stats }
	}

	/** Provenance fields shared by every tool; `details` adds the tool's own. */
	provenance(details: Record<string, unknown>): Record<string, unknown> {
		return {
			tool: this.tool,
			plugin: 'pi-gene-annotation',
			completed: true,
			startedUtc: this.startedUtc,
			finishedUtc: new Date().toISOString(),
			cwd: this.options.cwd,
			input: { uniqueGeneIds: this.geneIds.length },
			...details,
			responses: this.svc.manifest,
		}
	}

	/** Publish the CSV + sidecar pair, unless the run has stopped. */
	async publish(columns: readonly string[], rows: readonly Record<string, string>[], provenance: Record<string, unknown>): Promise<void> {
		this.checkpoint()
		await publishOutput(this.options.outputCsv, columns, rows, provenance, this.options.overwrite)
	}

	/** @internal Run `body` under the deadline and the caller's signal. */
	async execute<T>(body: (run: Run) => Promise<T>): Promise<T | RunStopped> {
		const { signal, deadlineMinutes } = this.options
		if (signal?.aborted) throw abortError()
		const onCancel = (): void => {
			this.cancelled = true
			this.controller.abort()
		}
		signal?.addEventListener('abort', onCancel, { once: true })
		const timer = setTimeout(() => this.controller.abort(), Math.max(1_000, deadlineMinutes * 60_000))
		try {
			await preflightOutput(this.options.outputCsv, this.options.overwrite)
			return await body(this)
		} catch (err) {
			// After a stop, the stop is the outcome: errors it caused are not reported as failures.
			if (this.cancelled) throw abortError()
			if (err instanceof DeadlineReached || this.controller.signal.aborted) return this.stopped()
			throw err
		} finally {
			clearTimeout(timer)
			signal?.removeEventListener('abort', onCancel)
		}
	}

	private stopped(): RunStopped {
		return {
			completed: false,
			stage: this.stage,
			processedIds: this.done.size,
			totalIds: this.geneIds.length,
			remainingSample: this.geneIds.filter((id) => !this.done.has(id)).slice(0, 20),
			deadlineMinutes: this.options.deadlineMinutes,
		}
	}

	private report(): void {
		this.options.onProgress?.({ stage: this.stage, processed: this.done.size, total: this.geneIds.length })
	}
}

/**
 * Run `task` over `items` with at most `limit` in flight, in order of start. Used for per-gene
 * requests, whose latency (not the rate limit) would otherwise bound throughput. The first error
 * rejects; the stop signal aborts the remaining in-flight requests.
 */
export async function forEachConcurrently<T>(items: readonly T[], limit: number, task: (item: T) => Promise<void>): Promise<void> {
	let next = 0
	const worker = async (): Promise<void> => {
		while (next < items.length) await task(items[next++]!)
	}
	await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker))
}

export function abortError(): Error {
	return new Error('Request aborted')
}

/** Run a pipeline body as tool `tool` over `geneIds`. */
export function runPipeline<T>(
	tool: string,
	geneIds: readonly string[],
	options: RunOptions,
	body: (run: Run) => Promise<T>,
): Promise<T | RunStopped> {
	return new Run(tool, geneIds, options).execute(body)
}
