/** The HTTP layer: retries, timeouts, cache poisoning, and shared pacing. */

import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import test from 'node:test'

import { ResponseCache } from '../src/cache.ts'
import { FetchService, parseRetryAfter, SHARED_LIMITERS, type FetchSpec } from '../src/http.ts'
import { json, mockFetch, scratchDir, unthrottled } from './helpers.ts'

const spec = (url: string, extra: Partial<FetchSpec> = {}): FetchSpec => ({ source: 'ensembl', method: 'GET', url, expect: 'json', ...extra })

async function service(t: test.TestContext, retry = { attempts: 3, backoffBaseMs: 1, timeoutMs: 2_000 }) {
	return new FetchService(new ResponseCache(await scratchDir(t)), { retry, limiters: unthrottled() })
}

test('a response whose body stalls after the headers times out instead of hanging', async (t) => {
	const server = createServer((_req, res) => {
		res.writeHead(200, { 'content-type': 'application/json' })
		res.write('{"partial":')
	})
	await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
	t.after(() => {
		server.closeAllConnections()
		server.close()
	})
	const svc = await service(t, { attempts: 2, backoffBaseMs: 1, timeoutMs: 150 })
	const outcome = await svc.fetch(spec(`http://127.0.0.1:${(server.address() as AddressInfo).port}/info`))
	assert.equal(outcome.state, 'failed')
	assert.match(outcome.state === 'failed' ? outcome.reason : '', /timed out after 150 ms while reading the response body after 2 attempts/)
})

test('Retry-After accepts delay seconds and HTTP dates', () => {
	const now = Date.parse('2026-12-01T10:00:00Z')
	assert.equal(parseRetryAfter('3', now), 3_000)
	assert.equal(parseRetryAfter('Tue, 01 Dec 2026 10:00:05 GMT', now), 5_000)
	assert.equal(parseRetryAfter('Tue, 01 Dec 2026 09:00:00 GMT', now), 0)
	assert.equal(parseRetryAfter('soon', now), null)
	assert.equal(parseRetryAfter(null, now), null)
})

test('malformed and server-error responses retry, client errors do not, and failures are never cached', async (t) => {
	let calls = 0
	mockFetch(t, (url) => {
		calls++
		if (url.pathname === '/html') return new Response('<html>busy</html>')
		if (url.pathname === '/flaky') return calls % 2 === 1 ? json({ error: 'boom' }, 503) : json({ ok: true })
		return json({ error: 'nope' }, 404)
	})
	const svc = await service(t)
	const html = await svc.fetch(spec('https://x.test/html'))
	assert.match(html.state === 'failed' ? html.reason : '', /HTML body where JSON was expected after 3 attempts/)

	calls = 0
	assert.equal((await svc.fetch(spec('https://x.test/flaky'))).state, 'ok')
	assert.equal(calls, 2)

	calls = 0
	const missing = await svc.fetch(spec('https://x.test/missing'))
	assert.match(missing.state === 'failed' ? missing.reason : '', /HTTP 404 \(not retried\)/)
	assert.equal(calls, 1)
	assert.deepEqual(svc.manifest.map((entry) => entry.outcome), ['failed', 'fetched', 'failed'])
})

test('a cached body that fails validation is a miss, so a poisoned entry never replays', async (t) => {
	let body = 'POISON'
	mockFetch(t, () => json({ body }))
	const svc = await service(t)
	const validate = (text: string) => (text.includes('POISON') ? 'poisoned' : null)
	// Seed the cache with a body the validator now rejects (as an older version could have stored).
	assert.equal((await svc.fetch(spec('https://x.test/a'))).state, 'ok')
	body = 'GOOD'
	const outcome = await svc.fetch(spec('https://x.test/a', { validate }))
	assert.equal(outcome.state === 'ok' && JSON.parse(outcome.body).body, 'GOOD')
})

test('separate runs share one rate limit per service by default', async (t) => {
	mockFetch(t, () => json({}))
	const [a, b] = await Promise.all([scratchDir(t), scratchDir(t)])
	const runs = [new FetchService(new ResponseCache(a)), new FetchService(new ResponseCache(b))]
	await SHARED_LIMITERS.ncbi.acquire() // start from a known slot
	const started = Date.now()
	await Promise.all(runs.map((svc, i) => svc.fetch({ ...spec(`https://x.test/${i}`), source: 'ncbi' })))
	// Two NCBI requests from two runs still take two 400 ms slots.
	assert.ok(Date.now() - started >= 750, `took ${Date.now() - started} ms`)
})
