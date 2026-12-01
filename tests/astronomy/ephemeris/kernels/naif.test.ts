import { expect, test } from 'bun:test'
import {
	extendedPermanentAsteroidNumber,
	isAsteroid,
	isComet,
	isEarth,
	isMajorPlanet,
	isMoon,
	isNaturalSatellite,
	isPlanetBarycenter,
	isPlanetCenter,
	isSmallBody,
	isSolarSystemBarycenter,
	isSpacecraft,
	isSun,
	NAIF_NAMES,
	naturalSatellitePlanet,
	extendedPrimaryBodyOfPermanentAsteroidNumber,
	extendedProvisionalAsteroidNumber,
	extendedSatelliteOfPermanentAsteroidNumber,
	originalPermanentAsteroidNumber,
	originalProvisionalAsteroidNumber,
} from '../../../../src/astronomy/ephemeris/kernels/naif'

test('NAIF asteroid numbering helpers encode original and extended schemes', () => {
	expect(originalPermanentAsteroidNumber(1)).toBe(2_000_001)
	expect(extendedPermanentAsteroidNumber(1)).toBe(20_000_001)
	expect(extendedPrimaryBodyOfPermanentAsteroidNumber(65803)).toBe(920_065_803)
	expect(extendedSatelliteOfPermanentAsteroidNumber(65803, 1)).toBe(120_065_803)
	expect(originalProvisionalAsteroidNumber(12345)).toBe(3_012_345)
	expect(extendedProvisionalAsteroidNumber(12345)).toBe(50_012_345)
})

test('NAIF names cover the planets, the Moon, and the named and provisional satellites', () => {
	expect(NAIF_NAMES[599]).toBe('Jupiter')
	expect(NAIF_NAMES[301]).toBe('Moon')
	expect(NAIF_NAMES[505]).toBe('Amalthea')
	expect(NAIF_NAMES[85052]).toBe('S/2021 N 1')
	expect(NAIF_NAMES[2000001]).toBeUndefined()
})

test('NAIF codes are told apart by kind', () => {
	expect(isSolarSystemBarycenter(0)).toBeTrue()
	expect(isSun(10) && isEarth(399) && isMoon(301)).toBeTrue()
	expect([1, 3, 5, 9].every(isPlanetBarycenter)).toBeTrue()
	expect([0, 10, 199].some(isPlanetBarycenter)).toBeFalse()
	expect([199, 399, 599, 999].every(isPlanetCenter)).toBeTrue()
	expect(isMajorPlanet(899) && !isMajorPlanet(999) && !isMajorPlanet(5)).toBeTrue()
	expect([301, 401, 501, 505, 606, 801, 901, 55501, 65067, 75051, 85051].every(isNaturalSatellite)).toBeTrue()
	expect([0, 5, 10, 100, 199, 599, 999, 1000, 54000, 1000042, 2000001, 20000433].some(isNaturalSatellite)).toBeFalse()
	expect([naturalSatellitePlanet(301), naturalSatellitePlanet(501), naturalSatellitePlanet(55501), naturalSatellitePlanet(901), naturalSatellitePlanet(599)]).toEqual([399, 599, 599, 999, undefined])
	expect(isComet(1000042) && !isComet(2000001) && !isComet(1000000)).toBeTrue()
	expect([2000001, 2000433, 3012345, 20000001, 50012345, 920065803, 120065803].every(isAsteroid)).toBeTrue()
	expect(isAsteroid(1999999)).toBeFalse()
	expect(isSmallBody(1000001) && isSmallBody(20000433) && !isSmallBody(55501)).toBeTrue()
	expect(isSpacecraft(-82) && !isSpacecraft(0)).toBeTrue()
})
