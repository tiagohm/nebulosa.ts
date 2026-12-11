import { describe, expect, test } from 'bun:test'
import { completeFitsHeader } from '../../../../src/io/formats/fits/completion'
import { FITS_BLOCK_SIZE, FITS_HEADER_CARD_SIZE, type FitsHeaderCard, FitsImageReader, FitsKeywordWriter, readFits, writeFits } from '../../../../src/io/formats/fits/fits'
import { bufferSink, bufferSource } from '../../../../src/io/io'
import { downloadPerTag } from '../../../download'

// The complete file of a completion: its header followed by its body.
function joined({ header, body }: { readonly header: Buffer; readonly body: Buffer }) {
	return Buffer.concat([header, body])
}

await downloadPerTag('fits')

// Builds an 8-bit primary image of `width` x `height` with `extra` cards and a deterministic pixel
// pattern, optionally followed by a one-block IMAGE extension.
function makeFits(extra: readonly FitsHeaderCard[], width = 7, height = 5, extension = false) {
	const cards: FitsHeaderCard[] = [['SIMPLE', true], ['BITPIX', 8], ['NAXIS', 2], ['NAXIS1', width], ['NAXIS2', height], ...extra]
	const writer = new FitsKeywordWriter()
	const header = Buffer.alloc(FITS_BLOCK_SIZE * 8, 32)
	let size = writer.writeAll(cards, header)
	size += writer.writeEnd(header, size)
	const headerSize = Math.ceil(size / FITS_BLOCK_SIZE) * FITS_BLOCK_SIZE
	const dataSize = Math.ceil((width * height) / FITS_BLOCK_SIZE) * FITS_BLOCK_SIZE
	const pixels = Buffer.alloc(dataSize)
	for (let i = 0; i < width * height; i++) pixels[i] = (i * 37 + 11) & 0xff
	const parts = [header.subarray(0, headerSize), pixels]

	if (extension) {
		const ext = Buffer.alloc(FITS_BLOCK_SIZE * 2, 32)
		let n = writer.writeAll(
			[
				['XTENSION', 'IMAGE'],
				['BITPIX', 8],
				['NAXIS', 1],
				['NAXIS1', 3],
				['PCOUNT', 0],
				['GCOUNT', 1],
			],
			ext,
		)
		n += writer.writeEnd(ext, n)
		ext.fill(0, FITS_BLOCK_SIZE)
		ext.set([1, 2, 3], FITS_BLOCK_SIZE)
		parts.push(ext)
	}

	return { data: Buffer.concat(parts), headerSize }
}

// Fills the primary header with filler cards so exactly `free` card slots remain before the block ends.
function fillers(free: number) {
	const cards: FitsHeaderCard[] = []
	// 5 structural cards + END already take 6 of the 36 slots of the first block.
	for (let i = 0; i < 36 - 6 - free; i++) cards.push([`FILL${i}`, i])
	return cards
}

async function readPrimary(data: Buffer) {
	const source = bufferSource(data)
	const fits = await readFits(source)
	const hdu = fits!.hdus[0]
	const output = new Float64Array((hdu.header.NAXIS1 as number) * (hdu.header.NAXIS2 as number))
	expect(await new FitsImageReader(hdu).read(source, output, 'digital')).toBeTrue()
	return { fits: fits!, hdu, pixels: output }
}

const OBJECT: FitsHeaderCard = ['OBJECT', 'M 42']
const FILTER: FitsHeaderCard = ['FILTER', 'Ha']

describe('complete fits header', () => {
	test('keeps the size when the cards fit in the padding of the last block', async () => {
		const { data } = makeFits(fillers(2))
		const completed = completeFitsHeader(data, [OBJECT, FILTER])!

		// Only the header is new; the data is a view of the input, never copied.
		expect(completed.header.byteLength).toBe(FITS_BLOCK_SIZE)
		expect(completed.header.buffer).not.toBe(data.buffer)
		expect(completed.body.buffer).toBe(data.buffer)
		expect(completed.body.byteOffset).toBe(data.byteOffset + FITS_BLOCK_SIZE)
		expect(joined(completed).byteLength).toBe(data.byteLength)
		expect(completed.checksumRemoved).toBeFalse()
		expect(joined(completed).subarray(FITS_BLOCK_SIZE).equals(data.subarray(FITS_BLOCK_SIZE))).toBeTrue()

		const before = await readPrimary(data)
		const after = await readPrimary(joined(completed))
		expect(after.hdu.header.OBJECT).toBe('M 42')
		expect(after.hdu.header.FILTER).toBe('Ha')
		expect(after.hdu.data.offset).toBe(FITS_BLOCK_SIZE)
		expect(after.pixels).toEqual(before.pixels)
	})

	test('grows the header by one block when the padding is too small', async () => {
		const { data, headerSize } = makeFits(fillers(1), 7, 5, true)
		const completed = completeFitsHeader(data, [OBJECT, FILTER])!

		expect(headerSize).toBe(FITS_BLOCK_SIZE)
		expect(joined(completed).byteLength).toBe(data.byteLength + FITS_BLOCK_SIZE)
		// Data and the following extension are shifted unchanged.
		expect(
			joined(completed)
				.subarray(2 * FITS_BLOCK_SIZE)
				.equals(data.subarray(FITS_BLOCK_SIZE)),
		).toBeTrue()

		const before = await readPrimary(data)
		const after = await readPrimary(joined(completed))
		expect(after.hdu.header.OBJECT).toBe('M 42')
		expect(after.hdu.header.FILTER).toBe('Ha')
		expect(after.hdu.header.FILL0).toBe(0)
		expect(after.hdu.data.offset).toBe(2 * FITS_BLOCK_SIZE)
		expect(after.pixels).toEqual(before.pixels)
		expect(after.fits.hdus).toHaveLength(2)
		expect(after.fits.hdus[1].header.XTENSION).toBe('IMAGE')
		expect(after.fits.hdus[1].data.offset).toBe(before.fits.hdus[1].data.offset + FITS_BLOCK_SIZE)
	})

	test('grows the header by several blocks', async () => {
		const { data } = makeFits([])
		const cards: FitsHeaderCard[] = []
		for (let i = 0; i < 80; i++) cards.push([`KEY${i}`, i * 0.5])
		const completed = completeFitsHeader(data, cards)!

		// 5 cards + 80 cards + END = 86 cards, 3 blocks.
		expect(joined(completed).byteLength).toBe(data.byteLength + 2 * FITS_BLOCK_SIZE)
		expect(
			joined(completed)
				.subarray(3 * FITS_BLOCK_SIZE)
				.equals(data.subarray(FITS_BLOCK_SIZE)),
		).toBeTrue()

		const after = await readPrimary(joined(completed))
		expect(after.hdu.header.KEY0).toBe(0)
		expect(after.hdu.header.KEY79).toBe(39.5)
		expect(after.pixels).toEqual((await readPrimary(data)).pixels)
	})

	test('replaces a present keyword in place only when asked', async () => {
		const { data } = makeFits([
			['OBJECT', 'old'],
			['EXPTIME', 30],
		])

		const kept = completeFitsHeader(data, [OBJECT, FILTER])!
		expect((await readPrimary(joined(kept))).hdu.header.OBJECT).toBe('old')

		const replaced = completeFitsHeader(data, [OBJECT, FILTER], { replace: ['object'] })!
		const { header } = (await readPrimary(joined(replaced))).hdu
		expect(header.OBJECT).toBe('M 42')
		expect(header.FILTER).toBe('Ha')
		expect(Object.keys(header)).toEqual(['SIMPLE', 'BITPIX', 'NAXIS', 'NAXIS1', 'NAXIS2', 'OBJECT', 'EXPTIME', 'FILTER'])
	})

	test('replaces a long string with its CONTINUE cards', async () => {
		const long = 'A very long object name that does not fit in a single card and needs CONTINUE cards to be stored'
		const { data } = makeFits([
			['OBJECT', long],
			['EXPTIME', 30],
		])
		expect((await readPrimary(data)).hdu.header.OBJECT).toBe(long)

		const replaced = completeFitsHeader(data, [OBJECT], { replace: ['OBJECT'] })!
		const { header } = (await readPrimary(joined(replaced))).hdu
		expect(header.OBJECT).toBe('M 42')
		expect(header.CONTINUE).toBeUndefined()
		expect(header.EXPTIME).toBe(30)

		const added = completeFitsHeader(data, [['OBSERVER', long]])!
		expect((await readPrimary(joined(added))).hdu.header.OBSERVER).toBe(long)
	})

	test('never touches structural keywords', () => {
		const { data } = makeFits([['BZERO', 0]])
		const cards: FitsHeaderCard[] = [['SIMPLE', false], ['BITPIX', 16], ['NAXIS', 3], ['NAXIS1', 1], ['NAXIS3', 3], ['EXTEND', true], ['BZERO', 5], ['BSCALE', 2], ['BLANK', 0], ['PCOUNT', 1], ['GCOUNT', 2], ['XTENSION', 'IMAGE'], ['END'], ['CHECKSUM', 'x'], ['DATASUM', '0']]
		const completed = completeFitsHeader(data, cards, { replace: cards.map((card) => card[0]) })!

		expect(joined(completed).equals(data)).toBeTrue()
		// Nothing changed: both parts are views of the input, nothing was copied.
		expect(completed.header.buffer).toBe(data.buffer)
		expect(completed.body.buffer).toBe(data.buffer)
	})

	test('removes CHECKSUM and keeps DATASUM when the header changes', async () => {
		const { data } = makeFits([
			['CHECKSUM', 'hcHjjc9ghcEghc9g'],
			['DATASUM', '1234'],
		])
		const completed = completeFitsHeader(data, [OBJECT])!

		expect(completed.checksumRemoved).toBeTrue()
		const { header } = (await readPrimary(joined(completed))).hdu
		expect(header.CHECKSUM).toBeUndefined()
		expect(header.DATASUM).toBe('1234')
		expect(header.OBJECT).toBe('M 42')

		const unchanged = completeFitsHeader(data, [])!
		expect(unchanged.checksumRemoved).toBeFalse()
		expect(joined(unchanged).equals(data)).toBeTrue()
	})

	test('does not mutate the input', () => {
		const { data } = makeFits(fillers(2))
		const copy = Buffer.from(data)
		completeFitsHeader(data, [OBJECT, FILTER])
		expect(data.equals(copy)).toBeTrue()
	})

	test('returns undefined for input it does not handle', async () => {
		expect(completeFitsHeader(Buffer.from('not a FITS file at all'), [OBJECT])).toBeUndefined()

		// Tile-compressed primary.
		expect(completeFitsHeader(makeFits([['ZIMAGE', true]]).data, [OBJECT])).toBeUndefined()

		// Rice-compressed image in an extension after an empty primary.
		const compressed = Buffer.alloc(FITS_BLOCK_SIZE * 8)
		await writeFits(bufferSink(compressed), [{ header: { SIMPLE: true, BITPIX: 16, NAXIS: 2, NAXIS1: 4, NAXIS2: 2 }, raw: new Float32Array(8).fill(0.5) }], { type: 'RICE_1' })
		expect(completeFitsHeader(compressed, [OBJECT])).toBeUndefined()

		// No END card.
		const endless = Buffer.alloc(FITS_BLOCK_SIZE * 2, 32)
		new FitsKeywordWriter().writeAll(
			[
				['SIMPLE', true],
				['BITPIX', 8],
				['NAXIS', 0],
			],
			endless,
		)
		expect(completeFitsHeader(endless, [OBJECT])).toBeUndefined()

		// END card whose header block is truncated.
		const truncated = makeFits([]).data.subarray(0, 10 * FITS_HEADER_CARD_SIZE)
		expect(completeFitsHeader(truncated, [OBJECT])).toBeUndefined()
	})

	test('completes a real camera frame without changing its pixels', async () => {
		const data = Buffer.from(await Bun.file('data/NGC3372-16.1.fit').arrayBuffer())
		const cards: FitsHeaderCard[] = [
			['OBJECT', 'NGC 3372'],
			['FILTER', 'L'],
			['OBJCTRA', '10 45 08'],
			['RA', 161.2833],
			['DEC', -59.8667],
			['EQUINOX', 2000],
			['PIERSIDE', 'WEST'],
			['SITELAT', -22.5],
			['SITELONG', -45.25],
			['SITEELEV', 850],
			['FOCUSPOS', 12345],
			['FOCUSTEM', 12.5],
			['ROTATANG', 90.25],
		]
		const completed = completeFitsHeader(data, cards, { replace: ['OBJECT'] })!
		const before = await readPrimary(data)
		const after = await readPrimary(joined(completed))

		expect(after.pixels).toEqual(before.pixels)
		expect(after.hdu.header.OBJECT).toBe('NGC 3372')
		// Keywords the frame already has are kept unless replaced.
		expect(after.hdu.header.FILTER).toBe('Luminance+Red+Green+Blue')
		expect(after.hdu.header.FOCUSPOS).toBe(1850)
		expect(after.hdu.header.EQUINOX).toBe(2000)
		expect(after.hdu.header.SITELONG).toBe(-45.25)
		expect(after.hdu.header.ROTATANG).toBe(90.25)
		expect(joined(completed).subarray(after.hdu.data.offset).equals(data.subarray(before.hdu.data.offset))).toBeTrue()
	})
})
