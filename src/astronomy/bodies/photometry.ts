import { DEG2RAD, RAD2DEG } from '../../core/constants'
import { type Vec3, vecDot, vecLength } from '../../math/linear-algebra/vec3'
import { clamp } from '../../math/numerical/math'
import { naturalSatellitePlanet } from '../ephemeris/kernels/naif'

// Apparent visual magnitudes of the planets from the Mallama & Hilton (2018) model, "Computing
// Apparent Planetary Magnitudes for The Astronomical Almanac" (Astronomy and Computing 25, 10). Each
// planet's magnitude is 5*log10(r*delta) plus a per-planet function of the illumination phase angle,
// with extra terms for Saturn's rings and Uranus's polar aspect. The implementation mirrors the
// reference Fortran (Ap_Mag_V3) and the Skyfield port.
//
// Inputs are geometric vectors so the distances and phase angle are computed consistently; angles are
// handled in degrees internally to match the published polynomials. The Mars rotation/season
// correction (+/-0.06 mag) is not modelled, matching the common implementations. Pluto, which the model does not
// cover, has a linear phase law (plutoMagnitude), and the planetary satellites a planning estimate from their mean
// opposition magnitudes (satelliteMagnitude).

// Planet selector for planetMagnitude.
export type Planet = 'mercury' | 'venus' | 'earth' | 'mars' | 'jupiter' | 'saturn' | 'uranus' | 'neptune'

// Options for the planets whose magnitude needs more than r, delta and the phase angle.
export interface PlanetMagnitudeOptions {
	// Julian year of the observation, used by Neptune's secular brightness term. Defaults to 2000.
	readonly year?: number
	// Whether to include Saturn's rings in the brightness. Defaults to true.
	readonly rings?: boolean
}

// J2000 ICRF unit north-pole vectors of Saturn and Uranus (from their IAU pole right ascension and
// declination), used to derive the saturnicentric/planetographic sub-solar and sub-Earth latitudes
// that drive the ring and polar-aspect terms. The pole's slow drift has a negligible photometric
// effect, so a fixed direction is used.
const SATURN_POLE: Vec3 = [0.08547883, 0.07323576, 0.99364475]
const URANUS_POLE: Vec3 = [-0.21199958, -0.94155916, -0.26176809]

// Computes the apparent visual magnitude of a planet from the Mallama & Hilton (2018) model.
//
// `sunToPlanet` is the vector from the Sun to the planet and `observerToPlanet` from the observer to
// the planet, both in AU (any consistent frame). The heliocentric distance r, the observer distance
// delta and the phase angle follow from them. Returns the apparent magnitude, or NaN where the model
// is undefined (Saturn with rings beyond a 6.5 deg phase angle, or Neptune beyond 1.9 deg before the
// year 2000).
export function planetMagnitude(planet: Planet, sunToPlanet: Vec3, observerToPlanet: Vec3, options: PlanetMagnitudeOptions = {}) {
	const r = vecLength(sunToPlanet)
	const delta = vecLength(observerToPlanet)
	const phaseAngle = RAD2DEG * Math.acos(clamp(vecDot(sunToPlanet, observerToPlanet) / (r * delta), -1, 1))

	switch (planet) {
		case 'mercury':
			return mercuryMagnitude(r, delta, phaseAngle)
		case 'venus':
			return venusMagnitude(r, delta, phaseAngle)
		case 'earth':
			return earthMagnitude(r, delta, phaseAngle)
		case 'mars':
			return marsMagnitude(r, delta, phaseAngle)
		case 'jupiter':
			return jupiterMagnitude(r, delta, phaseAngle)
		case 'saturn':
			return saturnMagnitude(r, delta, phaseAngle, subLatitude(SATURN_POLE, sunToPlanet), subLatitude(SATURN_POLE, observerToPlanet), options.rings ?? true)
		case 'uranus':
			return uranusMagnitude(r, delta, phaseAngle, subLatitude(URANUS_POLE, sunToPlanet), subLatitude(URANUS_POLE, observerToPlanet))
		case 'neptune':
			return neptuneMagnitude(r, delta, phaseAngle, options.year ?? 2000)
	}
}

// Sub-point latitude (degrees) of a direction relative to a unit pole: 90 deg minus the angle between
// the pole and the body-to-source direction, i.e. the latitude of the point facing the source.
function subLatitude(pole: Vec3, toBody: Vec3) {
	const cosAngle = clamp(vecDot(pole, toBody) / vecLength(toBody), -1, 1)
	return RAD2DEG * Math.acos(cosAngle) - 90
}

// Distance modulus 5*log10(r*delta) shared by most of the planet models.
function distanceModulus(r: number, delta: number) {
	return 5 * Math.log10(r * delta)
}

// Mercury (valid for phase angles 2 deg to 170 deg).
function mercuryMagnitude(r: number, delta: number, phase: number) {
	const f = 6.328e-2 * phase - 1.6336e-3 * phase ** 2 + 3.3644e-5 * phase ** 3 - 3.4265e-7 * phase ** 4 + 1.6893e-9 * phase ** 5 - 3.0334e-12 * phase ** 6
	return -0.613 + distanceModulus(r, delta) + f
}

// Venus, with separate coefficients below and above a 163.7 deg phase angle.
function venusMagnitude(r: number, delta: number, phase: number) {
	const low = phase < 163.7
	const a0 = low ? 0 : 236.05828 + 4.384
	const a1 = low ? -1.044e-3 : -2.81914
	const a2 = low ? 3.687e-4 : 8.39034e-3
	const a3 = low ? -2.814e-6 : 0
	const a4 = low ? 8.938e-9 : 0
	const f = (((a4 * phase + a3) * phase + a2) * phase + a1) * phase + a0
	return -4.384 + distanceModulus(r, delta) + f
}

// Earth.
function earthMagnitude(r: number, delta: number, phase: number) {
	return -3.99 + distanceModulus(r, delta) + (-1.06e-3 * phase + 2.054e-4 * phase ** 2)
}

// Mars, with separate coefficients below and above a 50 deg phase angle. The rotation and orbital
// (season) corrections are not modelled, which can introduce an error up to ~0.06 mag.
function marsMagnitude(r: number, delta: number, phase: number) {
	const low = phase <= 50
	const a = low ? 2.267e-2 : -0.02573
	const b = low ? -1.302e-4 : 3.445e-4
	const base = low ? -1.601 : -0.367
	return base + distanceModulus(r, delta) + a * phase + b * phase ** 2
}

// Jupiter, with separate coefficients below and above a 12 deg phase angle.
function jupiterMagnitude(r: number, delta: number, phase: number) {
	if (phase <= 12) return -9.395 + distanceModulus(r, delta) + (6.16e-4 * phase - 3.7e-4) * phase
	const p = phase / 180
	const f = -2.5 * Math.log10(((((-1.876 * p + 2.809) * p - 0.062) * p - 0.363) * p - 1.507) * p + 1)
	return -9.428 + distanceModulus(r, delta) + f
}

// Saturn, including the ring contribution. `sunSubLat` and `earthSubLat` are saturnicentric latitudes
// (degrees) of the Sun and the observer. Returns NaN where the ringed model is undefined (phase angle
// beyond 6.5 deg with the rings included).
function saturnMagnitude(r: number, delta: number, phase: number, sunSubLat: number, earthSubLat: number, rings: boolean) {
	// Geometric mean of the sub-latitudes, zero when the Sun and the observer face opposite ring faces.
	const product = sunSubLat * earthSubLat
	const subLatGeoc = product >= 0 ? Math.sqrt(product) : 0

	const withinGeocentricBounds = phase <= 6.5 && subLatGeoc <= 27
	const modulus = distanceModulus(r, delta)

	if (withinGeocentricBounds) {
		if (rings) {
			const sinLat = Math.sin(subLatGeoc * DEG2RAD)
			return -8.914 - 1.825 * sinLat + 0.026 * phase - 0.378 * sinLat * Math.exp(-2.25 * phase) + modulus
		}

		return -8.95 - 3.7e-4 * phase + 6.16e-4 * phase ** 2 + modulus
	}

	if (phase > 6.5 && !rings) {
		return -8.94 + 2.446e-4 * phase + 2.672e-4 * phase ** 2 - 1.506e-6 * phase ** 3 + 4.767e-9 * phase ** 4 + modulus
	}

	return Number.NaN
}

// Uranus, with a polar-aspect term from the mean of the absolute sub-solar and sub-Earth planetographic
// latitudes (degrees) and a phase term beyond a 3.1 deg phase angle.
function uranusMagnitude(r: number, delta: number, phase: number, sunSubLat: number, earthSubLat: number) {
	const subLat = (Math.abs(sunSubLat) + Math.abs(earthSubLat)) / 2
	let mag = -7.11 + distanceModulus(r, delta) - 0.00084 * subLat
	if (phase > 3.1) mag += (1.045e-4 * phase + 6.587e-3) * phase
	return mag
}

// Neptune. `year` is the Julian year; the unit-distance brightness fades secularly and the phase term
// (beyond 1.9 deg) is only defined from the year 2000 onward, returning NaN before then.
function neptuneMagnitude(r: number, delta: number, phase: number, year: number) {
	let mag = clamp(-6.89 - 0.0054 * (year - 1980), -7, -6.89) + distanceModulus(r, delta)

	if (phase > 1.9) {
		if (year < 2000) return Number.NaN
		mag += 7.944e-3 * phase + 9.617e-5 * phase ** 2
	}

	return mag
}

// Absolute magnitude V(1,0) of Pluto at zero phase angle, the value of the pre-2021 Astronomical Almanac.
const PLUTO_ABSOLUTE_MAGNITUDE = -1

// Linear phase coefficient of Pluto in magnitudes per degree: with PLUTO_ABSOLUTE_MAGNITUDE it reproduces the apparent
// magnitude JPL Horizons gives to about 0.01 mag (2026), and agrees with the 0.037 ± 0.007 mag/deg Tholen & Tedesco
// (1994, Icarus 108, 200) measured. Pluto's phase angle never exceeds about 2 deg seen from the Earth.
const PLUTO_PHASE_COEFFICIENT = 0.04

// Computes the apparent visual magnitude of Pluto (its disk alone, Charon excluded), V(1,0) + 5 log10(r Δ) + β i, from
// its heliocentric distance `r` (AU), its distance `delta` from the observer (AU), and the phase angle (radians). An
// approximation for planning, within a few hundredths of a magnitude of JPL Horizons; the rotational light curve
// (about 0.3 mag peak to peak) is not modeled.
export function plutoMagnitude(r: number, delta: number, phaseAngle: number) {
	return PLUTO_ABSOLUTE_MAGNITUDE + distanceModulus(r, delta) + PLUTO_PHASE_COEFFICIENT * RAD2DEG * phaseAngle
}

// Computes the approximate apparent visual magnitude of a planetary satellite from its mean opposition magnitude `v0`
// (the magnitude at its planet's mean opposition, as JPL SSD lists it), the semi-major axis `a` of its planet's orbit
// (AU, greater than 1), and the satellite's heliocentric distance `r` and observer distance `delta` (AU):
// v0 + 5 log10(r Δ / (a (a − 1))). No phase law or rotational variation is modeled, so it is a planning estimate of a
// few tenths of a magnitude, not a photometric prediction.
export function satelliteMagnitude(v0: number, a: number, r: number, delta: number) {
	return v0 + 5 * Math.log10((r * delta) / (a * (a - 1)))
}

// Photometric band of a mean opposition magnitude: V, or R where JPL SSD gives only a red magnitude (r for a few faint
// Jovian moons), mostly for the small irregular moons.
export type SatelliteMagnitudeBand = 'V' | 'R'

// Mean opposition magnitude of a planetary satellite and its band.
export type SatelliteOppositionMagnitude = readonly [magnitude: number, band: SatelliteMagnitudeBand]

// Mean opposition magnitude of every planetary satellite JPL SSD's Planetary Satellite Physical Parameters listed with
// one as published to 2020 (https://web.archive.org/web/2020/https://ssd.jpl.nasa.gov/?sat_phys_par; the current page
// lists none), by NAIF code. A moon named since is under its name and code, its listed designation noted. Moons
// discovered since, and the six small Saturnian moons listed without one, have none. R values are kept as published,
// with no V−R colour assumed.
export const SATELLITE_OPPOSITION_MAGNITUDES: Readonly<Record<number, SatelliteOppositionMagnitude>> = {
	401: [11.4, 'V'], // Phobos
	402: [12.45, 'V'], // Deimos
	501: [5.02, 'V'], // Io
	502: [5.29, 'V'], // Europa
	503: [4.61, 'V'], // Ganymede
	504: [5.65, 'V'], // Callisto
	505: [14.1, 'V'], // Amalthea
	506: [14.2, 'R'], // Himalia
	507: [16, 'R'], // Elara
	508: [16.8, 'R'], // Pasiphae
	509: [18.2, 'R'], // Sinope
	510: [18.1, 'R'], // Lysithea
	511: [18.1, 'R'], // Carme
	512: [19.1, 'R'], // Ananke
	513: [19.2, 'R'], // Leda
	514: [16, 'V'], // Thebe
	515: [18.7, 'V'], // Adrastea
	516: [17.5, 'V'], // Metis
	517: [20.8, 'R'], // Callirrhoe
	518: [21, 'R'], // Themisto
	519: [21.7, 'R'], // Megaclite
	520: [21.9, 'R'], // Taygete
	521: [22.5, 'R'], // Chaldene
	522: [22.2, 'R'], // Harpalyke
	523: [21.8, 'R'], // Kalyke
	524: [21.8, 'R'], // Iocaste
	525: [22.8, 'R'], // Erinome
	526: [22.5, 'R'], // Isonoe
	527: [21.2, 'R'], // Praxidike
	528: [22, 'R'], // Autonoe
	529: [22.3, 'R'], // Thyone
	530: [22.1, 'R'], // Hermippe
	531: [22.7, 'R'], // Aitne
	532: [22.7, 'R'], // Eurydome
	533: [22.8, 'R'], // Euanthe
	534: [23.1, 'R'], // Euporie
	535: [23.1, 'R'], // Orthosie
	536: [23, 'R'], // Sponde
	537: [23, 'R'], // Kale
	538: [23.2, 'R'], // Pasithee
	539: [22.8, 'R'], // Hegemone
	540: [23.3, 'R'], // Mneme
	541: [22.5, 'R'], // Aoede
	542: [23.5, 'R'], // Thelxinoe
	543: [22.8, 'R'], // Arche
	544: [23.7, 'R'], // Kallichore
	545: [22.6, 'R'], // Helike
	546: [23, 'R'], // Carpo
	547: [22.6, 'R'], // Eukelade
	548: [23.2, 'R'], // Cyllene
	549: [23.6, 'R'], // Kore
	550: [23.4, 'R'], // Herse
	551: [23.2, 'R'], // S/2010 J1
	552: [24, 'R'], // S/2010 J2
	553: [22.4, 'R'], // Dia, listed as S/2000 J 11
	555: [23.4, 'R'], // S/2003 J18
	556: [23.5, 'R'], // S/2011 J2
	557: [22.4, 'R'], // Eirene, listed as S/2003 J 5
	558: [23.5, 'R'], // Philophrosyne, listed as S/2003 J 15
	560: [23.4, 'R'], // Eupheme, listed as S/2003 J 3
	561: [23.7, 'R'], // S/2003 J19
	572: [23.7, 'R'], // S/2011 J1
	601: [12.8, 'V'], // Mimas
	602: [11.8, 'V'], // Enceladus
	603: [10.2, 'V'], // Tethys
	604: [10.4, 'V'], // Dione
	605: [9.6, 'V'], // Rhea
	606: [8.4, 'V'], // Titan
	607: [14.4, 'V'], // Hyperion
	608: [11, 'V'], // Iapetus
	609: [16.4, 'V'], // Phoebe
	610: [14.4, 'V'], // Janus
	611: [15.6, 'V'], // Epimetheus
	612: [18.4, 'V'], // Helene
	613: [18.5, 'V'], // Telesto
	614: [18.7, 'V'], // Calypso
	615: [19, 'V'], // Atlas
	616: [15.8, 'V'], // Prometheus
	617: [16.4, 'V'], // Pandora
	618: [19.4, 'V'], // Pan
	619: [21.9, 'R'], // Ymir
	620: [21.1, 'R'], // Paaliaq
	621: [22.7, 'R'], // Tarvos
	622: [22.6, 'R'], // Ijiraq
	623: [23.9, 'R'], // Suttungr
	624: [22.1, 'R'], // Kiviuq
	625: [23.8, 'R'], // Mundilfari
	626: [20.5, 'R'], // Albiorix
	627: [23.6, 'R'], // Skadi, listed as Skathi
	628: [23.4, 'R'], // Erriapus
	629: [19.9, 'R'], // Siarnaq
	630: [23.9, 'R'], // Thrymr
	631: [23.8, 'R'], // Narvi
	636: [24.4, 'R'], // Aegir
	637: [24.1, 'R'], // Bebhionn
	638: [24.2, 'R'], // Bergelmir
	639: [23.8, 'R'], // Bestla
	640: [24.7, 'R'], // Farbauti
	641: [25, 'R'], // Fenrir
	642: [24.6, 'R'], // Fornjot
	643: [24.4, 'R'], // Hati
	644: [23.5, 'R'], // Hyrrokkin
	645: [23.9, 'R'], // Kari
	646: [24.6, 'R'], // Loge
	647: [24.5, 'R'], // Skoll
	648: [24.8, 'R'], // Surtur
	650: [24.7, 'R'], // Jarnsaxa
	651: [24.4, 'R'], // Greip
	652: [23.9, 'R'], // Tarqeq
	701: [13.7, 'V'], // Ariel
	702: [14.47, 'V'], // Umbriel
	703: [13.49, 'V'], // Titania
	704: [13.7, 'V'], // Oberon
	705: [15.79, 'V'], // Miranda
	706: [23.62, 'V'], // Cordelia
	707: [23.26, 'V'], // Ophelia
	708: [22.52, 'V'], // Bianca
	709: [21.58, 'V'], // Cressida
	710: [21.99, 'V'], // Desdemona
	711: [21.12, 'V'], // Juliet
	712: [20.42, 'V'], // Portia
	713: [21.79, 'V'], // Rosalind
	714: [21.47, 'V'], // Belinda
	715: [19.75, 'V'], // Puck
	716: [22.4, 'R'], // Caliban
	717: [20.8, 'R'], // Sycorax
	718: [23.2, 'R'], // Prospero
	719: [23.3, 'R'], // Setebos
	720: [24.1, 'R'], // Stephano
	721: [25.4, 'R'], // Trinculo
	722: [25, 'R'], // Francisco
	723: [25.2, 'R'], // Margaret
	724: [25.1, 'R'], // Ferdinand
	725: [23.6, 'V'], // Perdita
	726: [24.6, 'V'], // Mab
	727: [25.8, 'V'], // Cupid
	801: [13.54, 'V'], // Triton
	802: [19.2, 'R'], // Nereid
	803: [23.91, 'V'], // Naiad
	804: [23.32, 'V'], // Thalassa
	805: [22, 'V'], // Despina
	806: [21.85, 'V'], // Galatea
	807: [21.49, 'V'], // Larissa
	808: [19.75, 'V'], // Proteus
	809: [24.5, 'R'], // Halimede
	810: [25.5, 'R'], // Psamathe
	811: [25.5, 'R'], // Sao
	812: [25.5, 'R'], // Laomedeia
	813: [24.6, 'R'], // Neso
	814: [26.5, 'V'], // Hippocamp, listed as S/2004 N 1
	901: [17.26, 'V'], // Charon
	902: [23.4, 'V'], // Nix
	903: [22.9, 'V'], // Hydra
	904: [26.1, 'V'], // Kerberos
	905: [27, 'V'], // Styx
	55501: [23.2, 'R'], // S/2003 J2
	55502: [23, 'R'], // S/2003 J4
	55503: [23.7, 'R'], // S/2003 J9
	55504: [23.6, 'R'], // S/2003 J10
	55505: [23.9, 'R'], // S/2003 J12
	55506: [23.3, 'R'], // S/2003 J16
	55507: [23.6, 'R'], // S/2003 J23
	65085: [24.5, 'R'], // S/2004 S7
	65086: [24.8, 'R'], // S/2004 S12
	65087: [24.5, 'R'], // S/2004 S13
	65088: [25.2, 'R'], // S/2004 S17
	65089: [24.6, 'R'], // S/2006 S1
	65090: [24.6, 'R'], // S/2006 S3
	65091: [24.4, 'R'], // S/2007 S2
	65092: [24.9, 'R'], // S/2007 S3
}

// Mean heliocentric distance of each planet with satellites, and of Pluto, in AU, by the NAIF code of its centre (499 for
// Mars to 999 for Pluto): the semi-major axes of JPL's approximate planetary elements (Standish, valid 1800–2050), the
// mean opposition distance the opposition magnitudes refer to.
export const SATELLITE_SYSTEM_SEMI_MAJOR_AXES: Readonly<Record<number, number>> = { 499: 1.52371034, 599: 5.202887, 699: 9.53667594, 799: 19.18916464, 899: 30.06992276, 999: 39.48211675 }

// Computes the approximate apparent magnitude of a planetary satellite by its NAIF code (a three-digit code or a
// five-digit provisional one) from its heliocentric distance `r` and observer distance `delta` (AU), with
// satelliteMagnitude over its mean opposition magnitude and its planet's mean distance; in the band of that magnitude
// (SATELLITE_OPPOSITION_MAGNITUDES). Undefined for a satellite without an opposition magnitude. A planning estimate
// within a few tenths of JPL Horizons, which also applies a phase law to the major moons.
export function naturalSatelliteMagnitude(naif: number, r: number, delta: number) {
	const v0 = SATELLITE_OPPOSITION_MAGNITUDES[naif]
	const planet = naturalSatellitePlanet(naif)
	const a = planet === undefined ? undefined : SATELLITE_SYSTEM_SEMI_MAJOR_AXES[planet]
	return v0 && a ? satelliteMagnitude(v0[0], a, r, delta) : undefined
}
