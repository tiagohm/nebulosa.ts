import { describe, expect, test } from 'bun:test'
import { VizierGaiaCatalog, vizierQuery } from '../../../src/adapters/catalogs/vizier'
import { arcmin, deg, formatDEC, formatRA, toDeg, toMas } from '../../../src/math/units/angle'
import { toKilometerPerSecond } from '../../../src/math/units/velocity'
import { isNetworkTestSkipped } from '../../util'

const SKIP = isNetworkTestSkipped()

const VIZIER_GAIA_HEADER = 'Source\tRAJ2000\tDEJ2000\tGmag\tpmRA\tpmDE\tRV'

async function withMockVizierGaiaCatalog<T>(rows: readonly string[], callback: (catalog: VizierGaiaCatalog, queries: string[]) => Promise<T> | T) {
	const queries: string[] = []
	const server = Bun.serve({
		hostname: '127.0.0.1',
		port: 0,
		async fetch(request) {
			const form = await request.formData()
			const query = form.get('query')
			queries.push(typeof query === 'string' ? query : '')
			return new Response(`${VIZIER_GAIA_HEADER}\n${rows.join('\n')}`)
		},
	})

	try {
		const catalog = new VizierGaiaCatalog({ baseUrl: `http://127.0.0.1:${server.port}/`, timeout: 1000 })
		return await callback(catalog, queries)
	} finally {
		await server.stop(true)
	}
}

async function expectInvalidVizierGaiaSourceId(value: Promise<unknown>) {
	let error: unknown

	try {
		await value
	} catch (cause) {
		error = cause
	}

	expect(error).toBeInstanceOf(Error)
	expect((error as Error).message).toContain('invalid VizieR Gaia source id')
}

test('VizierGaiaCatalog rejects invalid source ids before querying', async () => {
	const catalog = new VizierGaiaCatalog()
	await expectInvalidVizierGaiaSourceId(catalog.get('1 OR 1 = 1'))
	await expectInvalidVizierGaiaSourceId(catalog.get(Number.MAX_SAFE_INTEGER + 1))
	await expectInvalidVizierGaiaSourceId(catalog.get(-1n))
})

test('VizierGaiaCatalog preserves zero-valued Gaia numeric columns', async () => {
	await withMockVizierGaiaCatalog(['0\t0\t0\t0\t0\t0\t0'], async (catalog, queries) => {
		const star = await catalog.get(' 0 ')

		expect(queries[0]).toContain('WHERE Source = 0 ORDER BY')
		expect(star).toBeDefined()
		expect(star!.id).toBe('0')
		expect(star!.magnitude).toBe(0)
		expect(toDeg(star!.rightAscension)).toBe(0)
		expect(toDeg(star!.declination)).toBe(0)
		expect(toMas(star!.pmRA!)).toBe(0)
		expect(toMas(star!.pmDEC!)).toBe(0)
		expect(toKilometerPerSecond(star!.rv!)).toBe(0)
	})
})

test('VizierGaiaCatalog skips rows with missing required numeric columns', async () => {
	const rows = ['1\t\t0\t1\t0\t0\t0', '1\t0\t\t1\t0\t0\t0', '1\t0\t0\t\t0\t0\t0', '1\t0\t0\t   \t0\t0\t0']

	for (const row of rows) {
		await withMockVizierGaiaCatalog([row], async (catalog) => {
			expect(await catalog.get('1')).toBeUndefined()
		})
	}
})

test('VizierGaiaCatalog pushes the cone and its limit to VizieR', async () => {
	const rows = ['1\t10\t41\t9\t\t\t', '2\t10.1\t41\t11\t\t\t']

	await withMockVizierGaiaCatalog(rows, async (catalog, queries) => {
		const stars = await catalog.queryRegion({ kind: 'cone', centerRA: deg(10), centerDEC: deg(41), radius: deg(0.5), magnitudeMax: 15, limit: 2 })

		expect(stars.map((e) => e.id)).toEqual(['1', '2'])
		expect(queries[0]).toStartWith('SELECT TOP 2 Source')
		expect(queries[0]).toContain("1=CONTAINS(POINT('ICRS', RAJ2000, DEJ2000), CIRCLE('ICRS', 10, 41, 0.5))")
		expect(queries[0]).toContain('Gmag <= 15')
	})
})

test('VizierGaiaCatalog fetches a region other than a cone whole', async () => {
	await withMockVizierGaiaCatalog([], async (catalog, queries) => {
		await catalog.queryRegion({ kind: 'box', minRA: deg(10), maxRA: deg(11), minDEC: deg(40), maxDEC: deg(41), limit: 2 })

		expect(queries[0]).not.toContain('TOP')
		expect(queries[0]).not.toContain('CONTAINS')
	})
})

test('VizierGaiaCatalog rejects a region when VizieR fails', async () => {
	const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response('error', { status: 500 }) })

	try {
		const catalog = new VizierGaiaCatalog({ baseUrl: `http://127.0.0.1:${server.port}/`, timeout: 1000 })
		await expect(catalog.queryCone(deg(10), deg(41), deg(0.5))).rejects.toThrow('VizieR Gaia DR3 query failed')
	} finally {
		await server.stop(true)
	}
})

test.skipIf(SKIP)('vizier', async () => {
	const query = `
    SELECT TOP 2 sao.SAO, sao.HD, sao.Pmag, sao.Vmag, sao.SpType, sao.RA2000, sao.DE2000, sao.pmRA2000, sao.pmDE2000
    FROM "I/131A/sao" AS sao
    ORDER BY SAO ASC
    `

	const table = await vizierQuery(query, { skipFirstLine: false, forceTrim: true })

	expect(table).toBeDefined()

	const [header, ...data] = table!

	expect(header).toHaveLength(9)
	expect(header).toEqual(['SAO', 'HD', 'Pmag', 'Vmag', 'SpType', 'RA2000', 'DE2000', 'pmRA2000', 'pmDE2000'])
	expect(data).toHaveLength(2)
	expect(data[0]).toHaveLength(9)
	expect(data[0]).toEqual(['1', '225019', '', '7.2', 'A0', '0.6735416666666666', '82.97319999999999', '-0.0097', '-0.004'])
})

describe.serial.skipIf(SKIP)('vizier gaia catalog', () => {
	const catalog = new VizierGaiaCatalog({ timeout: 2000 })
	const sourceId = '5271055243163629056'
	const centerRA = 2.1734891657691073
	const centerDEC = -1.1922867981518974
	const radius = arcmin(0.5)

	test('get by source id', async () => {
		const star = await catalog.get(sourceId)

		expect(star).toBeDefined()
		expect(star!.id).toBe(sourceId)
		expect(star!.epoch).toBe(2000)
		expect(star!.magnitude).toBeCloseTo(10.6, 1)
		expect(formatRA(star!.rightAscension, false)).toBe('08 18 08')
		expect(formatDEC(star!.declination, false)).toBe('-68 18 47')
		expect(toMas(star!.pmRA!)).toBeCloseTo(94.794 / Math.cos(centerDEC), 0)
		expect(toMas(star!.pmDEC!)).toBeCloseTo(-340, 0)
		expect(toKilometerPerSecond(star!.rv!)).toBeCloseTo(-6.1, 0)
	})

	test('query around cone region', async () => {
		const stars = await catalog.queryCone(centerRA, centerDEC, radius)
		expect(stars.find((e) => e.id === sourceId)).toBeDefined()
		expect(stars[0].magnitude).toBeLessThanOrEqual(stars.at(-1)!.magnitude)
	})

	test('query around triangle region', async () => {
		const stars = await catalog.queryTriangle([centerRA - radius, centerDEC - radius], [centerRA + radius, centerDEC - radius], [centerRA, centerDEC + radius])
		expect(stars.find((e) => e.id === sourceId)).toBeDefined()
		expect(stars[0].magnitude).toBeLessThanOrEqual(stars.at(-1)!.magnitude)
	})

	test('query around box region', async () => {
		const stars = await catalog.queryBox(centerRA - radius, centerRA + radius, centerDEC - radius, centerDEC + radius)
		expect(stars.find((e) => e.id === sourceId)).toBeDefined()
		expect(stars[0].magnitude).toBeLessThanOrEqual(stars.at(-1)!.magnitude)
	})

	test('query around polygon region', async () => {
		const stars = await catalog.queryPolygon([
			[centerRA, centerDEC + radius],
			[centerRA + radius, centerDEC],
			[centerRA, centerDEC - radius],
			[centerRA - radius, centerDEC],
		])
		expect(stars.find((e) => e.id === sourceId)).toBeDefined()
		expect(stars[0].magnitude).toBeLessThanOrEqual(stars.at(-1)!.magnitude)
	})
})
