import { describe, expect, test } from 'bun:test'
import { SimbadCatalog, simbadConeSearch, simbadQuery } from '../../../src/adapters/catalogs/simbad'
import { arcmin, deg, formatDEC, formatRA, toDeg, toMas } from '../../../src/math/units/angle'
import { toKilometerPerSecond } from '../../../src/math/units/velocity'
import { isNetworkTestSkipped } from '../../util'

const SIMBAD_HEADER = 'oid\totype\tra\tdec\tV\tpmra\tpmdec\tplx_value\trvz_radvel'

async function withMockSimbadCatalog<T>(rows: readonly string[], callback: (catalog: SimbadCatalog, queries: string[]) => Promise<T> | T) {
	const queries: string[] = []
	const server = Bun.serve({
		hostname: '127.0.0.1',
		port: 0,
		async fetch(request) {
			const form = await request.formData()
			const query = form.get('query')
			const queryText = typeof query === 'string' ? query : ''
			queries.push(queryText)
			const top = Number(queryText.match(/\bTOP (\d+)/)?.[1] ?? rows.length)
			const afterId = queryText.match(/b\.oid > (\d+)/)?.[1]
			const start = afterId === undefined ? 0 : rows.findIndex((row) => row.startsWith(`${afterId}\t`)) + 1
			return new Response(`${SIMBAD_HEADER}\n${rows.slice(start, start + top).join('\n')}`)
		},
	})

	try {
		const catalog = new SimbadCatalog({ baseUrl: `http://127.0.0.1:${server.port}/`, timeout: 1000 })
		return await callback(catalog, queries)
	} finally {
		await server.stop(true)
	}
}

async function expectInvalidSimbadObjectId(value: Promise<unknown>) {
	let error: unknown

	try {
		await value
	} catch (cause) {
		error = cause
	}

	expect(error).toBeInstanceOf(Error)
	expect((error as Error).message).toContain('invalid Simbad object id')
}

test('SimbadCatalog rejects invalid object ids before querying', async () => {
	await withMockSimbadCatalog(['1\t*\t0\t0\t0\t0\t0\t0\t0'], async (catalog, queries) => {
		await expectInvalidSimbadObjectId(catalog.get('1 OR 1 = 1'))
		await expectInvalidSimbadObjectId(catalog.get(Number.MAX_SAFE_INTEGER + 1))
		await expectInvalidSimbadObjectId(catalog.get(-1n))
		expect(queries).toEqual([])
	})
})

test('SimbadCatalog preserves zero-valued numeric columns', async () => {
	await withMockSimbadCatalog(['0\t\t0\t0\t0\t0\t0\t0\t0'], async (catalog, queries) => {
		const star = await catalog.get(' 0 ')

		expect(queries[0]).toContain('WHERE b.oid = 0 ORDER BY')
		expect(star).toBeDefined()
		expect(star!.id).toBe(0)
		expect(star!.type).toBeUndefined()
		expect(star!.magnitude).toBe(0)
		expect(toDeg(star!.rightAscension)).toBe(0)
		expect(toDeg(star!.declination)).toBe(0)
		expect(toMas(star!.pmRA!)).toBe(0)
		expect(toMas(star!.pmDEC!)).toBe(0)
		expect(star!.parallax).toBe(0)
		expect(toKilometerPerSecond(star!.rv!)).toBe(0)
	})
})

test('SimbadCatalog skips rows with missing required numeric columns', async () => {
	const rows = ['x\t*\t0\t0\t1\t0\t0\t0\t0', '1\t*\t\t0\t1\t0\t0\t0\t0', '1\t*\t0\t\t1\t0\t0\t0\t0', '1\t*\t0\t0\t   \t0\t0\t0\t0']

	for (const row of rows) {
		await withMockSimbadCatalog([row], async (catalog) => {
			expect(await catalog.get('1')).toBeUndefined()
		})
	}
})

test('SimbadCatalog paginates regional candidate queries', async () => {
	const rows = Array.from({ length: 50001 }, (_, id) => `${id}\t*\t0\t0\t${id}\t0\t0\t0\t0`)

	await withMockSimbadCatalog(rows, async (catalog, queries) => {
		const stars = await catalog.queryCone(deg(0), deg(0), deg(1))

		expect(stars).toHaveLength(rows.length)
		expect(queries).toHaveLength(2)
		expect(queries[0]).toContain('TOP 50000')
		expect(queries[0]).toContain("CONTAINS(POINT('ICRS'")
		expect(queries[1]).toContain('b.oid > 49999')
	})
})

async function withMockSimbadService<T>(response: () => Response, callback: (baseUrl: string, queries: string[]) => Promise<T> | T) {
	const queries: string[] = []
	const server = Bun.serve({
		hostname: '127.0.0.1',
		port: 0,
		async fetch(request) {
			const query = (await request.formData()).get('query')
			queries.push(typeof query === 'string' ? query : '')
			return response()
		},
	})

	try {
		return await callback(`http://127.0.0.1:${server.port}/`, queries)
	} finally {
		await server.stop(true)
	}
}

const SIMBAD_CONE_HEADER = 'oid\tmain_id\totype\tra\tdec\tV\tG\tB\tpmra\tpmdec\tplx_value\trvz_radvel\tgaldim_majaxis\tgaldim_minaxis\tgaldim_angle'

test('simbadConeSearch pushes the cone, magnitude, and limit to SIMBAD', async () => {
	await withMockSimbadService(
		() => new Response(SIMBAD_CONE_HEADER),
		async (baseUrl, queries) => {
			expect(await simbadConeSearch(deg(10), deg(41), deg(0.5), { baseUrl, magnitudeLimit: 14, limit: 100 })).toEqual([])
			expect(queries[0]).toStartWith('SELECT TOP 100 b.oid, b.main_id, b.otype')
			expect(queries[0]).toContain("1=CONTAINS(POINT('ICRS', b.ra, b.dec), CIRCLE('ICRS', 10, 41, 0.5))")
			expect(queries[0]).toContain('(f.V <= 14 OR (f.V IS NULL AND f.G <= 14) OR (f.V IS NULL AND f.G IS NULL AND f.B <= 14) OR (f.V IS NULL AND f.G IS NULL AND f.B IS NULL AND b.galdim_majaxis IS NOT NULL AND b.otype IN (')
			const codes = queries[0].match(/b\.otype IN \(([^)]*)\)/)![1].split(', ')
			expect(codes).toContain("'G'")
			expect(codes).toContain("'ClG'")
			expect(codes).not.toContain("'*'")
			expect(codes).not.toContain("'HII'")
			expect(codes).not.toContain("'vid'")
			expect(codes).not.toContain("'SCG'")
			expect(codes).not.toContain("'SC?'")
			expect(codes).toContain("'CGG'")
			expect(queries[0]).toContain('LEFT JOIN allfluxes f')
			expect(queries[0]).not.toContain('COALESCE')
			expect(queries[0]).toEndWith('ORDER BY V ASC, G ASC, B ASC, oid ASC')

			await simbadConeSearch(deg(10), deg(41), deg(0.5), { baseUrl })
			expect(queries[1]).toStartWith('SELECT b.oid')
			expect(queries[1]).toContain('(f.V IS NOT NULL OR (f.V IS NULL AND f.G IS NOT NULL) OR')
		},
	)
})

test('simbadConeSearch parses names, types, magnitudes, motion, and sizes', async () => {
	const rows = [
		'1575544\tM  31\tAGN\t10.684708\t41.26875\t3.44\t\t4.36\t\t\t\t-300\t199.53\t70.79\t35',
		'3392496\tNAME Centaurus A\tBLL\t201.365063\t-43.019112\t\t\t\t\t\t\t\t25.7\t\t',
		'8399845\t* alf CMa\tSB*\t101.287155\t-16.716115\t-1.46\t\t-1.46\t-546.01\t-1223.07\t379.21\t-5.5\t\t\t',
		'x\tbad\t*\t0\t0\t1\t\t\t\t\t\t\t\t\t',
		'7\t\t*\t1\t2\t\t9.5\t10\t\t\t\t\t\t\t',
		'8\tB only\t*\t1\t2\t\t\t11\t\t\t\t\t\t\t',
	]

	await withMockSimbadService(
		() => new Response(`${SIMBAD_CONE_HEADER}\n${rows.join('\n')}`),
		async (baseUrl) => {
			const [m31, cenA, sirius, unnamed, bOnly, ...rest] = await simbadConeSearch(deg(10), deg(41), deg(1), { baseUrl })

			expect(rest).toEqual([])
			expect(m31.id).toBe(1575544)
			expect(m31.name).toBe('M 31')
			expect(m31.type).toBe('AGN')
			expect(m31.magnitude).toBe(3.44)
			expect(toDeg(m31.rightAscension)).toBeCloseTo(10.684708, 9)
			expect(m31.majorAxis).toBeCloseTo(arcmin(199.53), 12)
			expect(m31.minorAxis).toBeCloseTo(arcmin(70.79), 12)
			expect(toDeg(m31.orientation!)).toBeCloseTo(35, 9)
			expect(toKilometerPerSecond(m31.rv!)).toBeCloseTo(-300, 6)
			expect(m31.pmRA).toBeUndefined()

			expect(cenA.name).toBe('Centaurus A')
			expect(cenA.magnitude).toBeUndefined()
			expect(cenA.majorAxis).toBeCloseTo(arcmin(25.7), 12)
			expect(cenA.minorAxis).toBeUndefined()
			expect(cenA.orientation).toBeUndefined()

			expect(sirius.name).toBe('* alf CMa')
			expect(sirius.magnitude).toBe(-1.46)
			expect(toMas(sirius.pmRA!)).toBeCloseTo(-546.01 / Math.cos(sirius.declination), 6)
			expect(toMas(sirius.pmDEC!)).toBeCloseTo(-1223.07, 6)
			expect(toMas(sirius.parallax!)).toBeCloseTo(379.21, 6)

			expect(unnamed.name).toBe('SIMBAD 7')
			expect(unnamed.magnitude).toBe(9.5)
			expect(bOnly.magnitude).toBe(11)
		},
	)
})

test('simbadConeSearch rejects when SIMBAD fails', async () => {
	await withMockSimbadService(
		() => new Response('error', { status: 500 }),
		async (baseUrl) => {
			await expect(simbadConeSearch(deg(10), deg(41), deg(1), { baseUrl })).rejects.toThrow('SIMBAD cone search failed')
		},
	)
})

test.skipIf(isNetworkTestSkipped())('simbadConeSearch around M 31', async () => {
	const objects = await simbadConeSearch(deg(10.684708), deg(41.26875), arcmin(10), { magnitudeLimit: 12, limit: 50 })
	const m31 = objects.find((e) => e.name === 'M 31')

	expect(objects.length).toBeGreaterThan(0)
	expect(objects.length).toBeLessThanOrEqual(50)
	expect(m31).toBeDefined()
	expect(m31!.majorAxis).toBeGreaterThan(arcmin(100))
})

test.skipIf(isNetworkTestSkipped())('query', async () => {
	const query = `
    SELECT b.oid, b.otype, b.ra, b.dec, b.pmra, b.pmdec, b.plx_value, b.rvz_radvel, b.rvz_redshift, b.main_id
    FROM basic AS b INNER JOIN ident AS i ON b.oid = i.oidref
    WHERE i.id = 'ngc5128'
    `

	const table = await simbadQuery(query, { skipFirstLine: false })

	expect(table).toBeDefined()

	const [header, ...data] = table!

	expect(header).toHaveLength(10)
	expect(header).toEqual(['oid', 'otype', 'ra', 'dec', 'pmra', 'pmdec', 'plx_value', 'rvz_radvel', 'rvz_redshift', 'main_id'])
	expect(data).toHaveLength(1)
	expect(data[0]).toHaveLength(10)
	expect(data[0]).toEqual(['3392496', 'BLL', '201.36506337683332', '-43.019112508083325', '', '', '', '562.1673793553026', '0.00187695', 'NAME Centaurus A'])
})

describe.skipIf(isNetworkTestSkipped())('simbad catalog', () => {
	const catalog = new SimbadCatalog()
	const sourceId = 8399845 // Sirius
	const centerRA = deg(101.28715533333335)
	const centerDEC = deg(-16.71611586111111)
	const radius = arcmin(0.5)

	test('get by source id', async () => {
		const star = await catalog.get(sourceId)

		expect(star).toBeDefined()
		expect(star!.id).toBe(sourceId)
		expect(star!.epoch).toBe(2000)
		expect(star!.magnitude).toBeCloseTo(-1.46, 1)
		expect(formatRA(star!.rightAscension, false)).toBe('06 45 09')
		expect(formatDEC(star!.declination, false)).toBe('-16 42 58')
		expect(toMas(star!.pmRA!)).toBeCloseTo(-546.01 / Math.cos(centerDEC), 0)
		expect(toMas(star!.pmDEC!)).toBeCloseTo(-1223.07, 0)
		expect(toKilometerPerSecond(star!.rv!)).toBeCloseTo(-5.5, 0)
		expect(toMas(star!.parallax!)).toBeCloseTo(379.21, 0)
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
