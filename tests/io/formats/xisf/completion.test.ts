import { describe, expect, test } from 'bun:test'
import type { FitsHeaderCard } from '../../../../src/io/formats/fits/fits'
import { completeXisfHeader } from '../../../../src/io/formats/xisf/completion'
import { readXisf, writeXisf, XISF_SIGNATURE, XisfImageReader } from '../../../../src/io/formats/xisf/xisf'
import { bufferSink, bufferSource } from '../../../../src/io/io'
import { downloadPerTag } from '../../../download'

// The complete file of a completion: its header followed by its body.
function joined({ header, body }: { readonly header: Buffer; readonly body: Buffer }) {
	return Buffer.concat([header, body])
}

await downloadPerTag('xisf')

// Assembles a monolithic XISF file from its XML header and data blocks placed at absolute positions.
function makeXisf(xml: string, blocks: readonly (readonly [number, Buffer])[]) {
	const header = Buffer.from(xml)
	let end = 16 + header.byteLength
	for (const [position, block] of blocks) end = Math.max(end, position + block.byteLength)
	const data = Buffer.alloc(end)
	data.write(XISF_SIGNATURE, 0, 'ascii')
	data.writeUInt32LE(header.byteLength, 8)
	header.copy(data, 16)
	for (const [position, block] of blocks) block.copy(data, position)
	return data
}

async function writeSmallXisf(header: Record<string, string | number | boolean> = {}) {
	const buffer = Buffer.alloc(4096)
	const raw = new Float64Array([0, 0.25, 0.5, 0.75, 1, 0.125])
	const size = await writeXisf(bufferSink(buffer), [{ header: { SIMPLE: true, BITPIX: 16, NAXIS: 2, NAXIS1: 3, NAXIS2: 2, ...header }, raw }])
	return buffer.subarray(0, size)
}

async function readFirstImage(data: Buffer, index = 0) {
	const source = bufferSource(data)
	const xisf = await readXisf(source)
	const image = xisf!.images[index]
	const { width, height, channels } = image.geometry
	const pixels = new Float64Array(width * height * channels)
	expect(await new XisfImageReader(image).read(source, pixels, 'digital')).toBeTrue()
	return { xisf: xisf!, image, pixels }
}

function keywordCount(data: Buffer, name: string) {
	const xml = data.toString('utf8', 16, 16 + data.readUInt32LE(8))
	return xml.split(`<FITSKeyword name="${name}"`).length - 1
}

const OBJECT: FitsHeaderCard = ['OBJECT', "Orion's M 42"]
const FILTER: FitsHeaderCard = ['FILTER', 'Ha']

describe('complete xisf header', () => {
	test('shifts unaligned data after a grown header', async () => {
		const data = await writeSmallXisf()
		const before = await readFirstImage(data)
		const completed = completeXisfHeader(data, [OBJECT, FILTER, ['EXPTIME', 30.5], ['ROWORDER', 'TOP-DOWN'], ['FLIPPED', true]])!
		const after = await readFirstImage(joined(completed))

		expect(after.image.header.OBJECT).toBe("Orion's M 42")
		expect(after.image.header.FILTER).toBe('Ha')
		expect(after.image.header.EXPTIME).toBe(30.5)
		expect(after.image.header.FLIPPED).toBeTrue()
		expect(after.pixels).toEqual(before.pixels)
		expect(after.image.location.offset).toBeGreaterThan(before.image.location.offset)
		expect(after.image.location.size).toBe(before.image.location.size)
		expect(joined(completed).subarray(after.image.location.offset).equals(data.subarray(before.image.location.offset))).toBeTrue()
		// The new offset keeps the power-of-two alignment the original one had.
		const alignment = before.image.location.offset & -before.image.location.offset
		expect(after.image.location.offset % Math.min(alignment, 4096)).toBe(0)
	})

	test('keeps the layout when the header fits before the first aligned block', async () => {
		const data = Buffer.from(await Bun.file('data/NGC3372-16.1.xisf').arrayBuffer())
		const before = await readFirstImage(data)
		const completed = completeXisfHeader(data, [
			['SITELAT', -22.5],
			['SITELONG', -45.25],
			['ROTATANG', 90.25],
		])!
		const after = await readFirstImage(joined(completed))

		expect(before.image.location.offset).toBe(8192)
		expect(joined(completed).byteLength).toBe(data.byteLength)
		expect(after.image.location.offset).toBe(8192)
		expect(after.image.header.SITELONG).toBe(-45.25)
		expect(after.pixels).toEqual(before.pixels)
		expect(joined(completed).subarray(8192).equals(data.subarray(8192))).toBeTrue()
	})

	test('shifts aligned data by whole alignment blocks', async () => {
		const data = Buffer.from(await Bun.file('data/NGC3372-16.1.xisf').arrayBuffer())
		const before = await readFirstImage(data)
		const cards: FitsHeaderCard[] = []
		for (let i = 0; i < 100; i++) cards.push([`KEY${i}`, `value number ${i}`, 'a filler keyword'])
		const completed = completeXisfHeader(data, cards)!
		const after = await readFirstImage(joined(completed))

		expect(after.image.location.offset).toBe(16384)
		expect(joined(completed).byteLength).toBe(data.byteLength + 8192)
		expect(after.image.header.KEY99).toBe('value number 99')
		expect(after.image.header.OBJECT).toBe(before.image.header.OBJECT)
		expect(after.pixels).toEqual(before.pixels)
		expect(joined(completed).subarray(16384).equals(data.subarray(8192))).toBeTrue()
		// The zero-filled gap between the header and the first block.
		const headerEnd = 16 + joined(completed).readUInt32LE(8)
		expect(
			joined(completed)
				.subarray(headerEnd, 16384)
				.every((byte) => byte === 0),
		).toBeTrue()
	})

	test('replaces a present keyword only when asked', async () => {
		const data = await writeSmallXisf({ OBJECT: 'old', EXPTIME: 30 })

		const kept = completeXisfHeader(data, [OBJECT, FILTER])!
		expect((await readFirstImage(joined(kept))).image.header.OBJECT).toBe('old')
		expect((await readFirstImage(joined(kept))).image.header.FILTER).toBe('Ha')

		const replaced = completeXisfHeader(data, [OBJECT], { replace: ['object'] })!
		const { image } = await readFirstImage(joined(replaced))
		expect(image.header.OBJECT).toBe("Orion's M 42")
		expect(image.header.EXPTIME).toBe(30)
		expect(keywordCount(joined(replaced), 'OBJECT')).toBe(1)
	})

	test('never touches structural keywords', async () => {
		const data = await writeSmallXisf()
		const cards: FitsHeaderCard[] = [['SIMPLE', false], ['BITPIX', 8], ['NAXIS', 3], ['NAXIS1', 1], ['NAXIS2', 1], ['EXTEND', true], ['BZERO', 5], ['BSCALE', 2], ['END'], ['XTENSION', 'IMAGE']]
		const completed = completeXisfHeader(data, cards, { replace: cards.map((card) => card[0]) })!

		expect(joined(completed).equals(data)).toBeTrue()
		// Nothing changed: both parts are views of the input, nothing was copied.
		expect(completed.header.buffer).toBe(data.buffer)
		expect(completed.body.buffer).toBe(data.buffer)
	})

	test('opens an empty Image element and shifts every attachment', async () => {
		const xml = (a: number, b: number, c: number) =>
			`<?xml version="1.0" encoding="UTF-8"?><!-- <Image location="url(x)"/> --><xisf version="1.0"><Image geometry="2:1:1" sampleFormat="UInt8" colorSpace="Gray" location='attachment:${a}:2' /><Image geometry="1:1:1" sampleFormat="UInt8" colorSpace="Gray" location="attachment:${b}:1"><FITSKeyword name="OBJECT" value="'second'" comment=""/></Image><Metadata><Property id="Test:Blob" type="ByteArray" location="attachment:${c}:3"/><Property id="Test:Inline" type="ByteArray" location="inline:base64">AAEC</Property></Metadata></xisf>`
		const data = makeXisf(xml(1024, 1040, 1056), [
			[1024, Buffer.from([10, 20])],
			[1040, Buffer.from([30])],
			[1056, Buffer.from([1, 2, 3])],
		])
		const completed = completeXisfHeader(data, [OBJECT])!
		const first = await readFirstImage(joined(completed))
		const second = await readFirstImage(joined(completed), 1)

		expect(first.image.header.OBJECT).toBe("Orion's M 42")
		expect(first.image.location.offset % 16).toBe(0)
		expect(Array.from(first.pixels)).toEqual([10, 20])
		expect(second.image.header.OBJECT).toBe('second')
		expect(Array.from(second.pixels)).toEqual([30])

		const shift = first.image.location.offset - 1024
		expect(second.image.location.offset).toBe(1040 + shift)
		const header = joined(completed).toString('utf8', 16, 16 + joined(completed).readUInt32LE(8))
		expect(header).toContain(`location="attachment:${1056 + shift}:3"`)
		expect(header).toContain('location="inline:base64">AAEC')
		expect(header).toContain('<!-- <Image location="url(x)"/> -->')
		expect(Array.from(joined(completed).subarray(1056 + shift, 1059 + shift))).toEqual([1, 2, 3])
	})

	test('does not mutate the input', async () => {
		const data = await writeSmallXisf()
		const copy = Buffer.from(data)
		completeXisfHeader(data, [OBJECT, FILTER])
		expect(data.equals(copy)).toBeTrue()
	})

	test('returns undefined for input it does not handle', () => {
		const image = (location: string) => `<xisf version="1.0"><Image geometry="1:1:1" sampleFormat="UInt8" colorSpace="Gray" location="${location}"></Image></xisf>`

		expect(completeXisfHeader(Buffer.from('not an XISF file'), [OBJECT])).toBeUndefined()
		expect(completeXisfHeader(makeXisf(image('url(https://example.com/a.xisb):0:1'), []), [OBJECT])).toBeUndefined()
		expect(completeXisfHeader(makeXisf(image('path(@header_dir/a.xisb):0:1'), []), [OBJECT])).toBeUndefined()
		// An attachment that overlaps the XML header.
		expect(completeXisfHeader(makeXisf(image('attachment:20:1'), []), [OBJECT])).toBeUndefined()
		// Unterminated XML and a root without an Image element.
		expect(completeXisfHeader(makeXisf('<xisf version="1.0"><Image geometry="1:1:1"', []), [OBJECT])).toBeUndefined()
		expect(completeXisfHeader(makeXisf('<xisf version="1.0"><Metadata></Metadata></xisf>', []), [OBJECT])).toBeUndefined()
		// A header length beyond the file.
		const truncated = makeXisf(image('attachment:4096:1'), [[4096, Buffer.from([1])]])
		expect(completeXisfHeader(truncated.subarray(0, 40), [OBJECT])).toBeUndefined()
	})
})
