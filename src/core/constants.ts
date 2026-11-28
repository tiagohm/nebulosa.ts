import type { Ellipsoid, EllipsoidParameters } from '../astronomy/observer/location'

// Shared physical, astronomical, and unit-conversion constants used across the library.
// Angles are radians, distances AU, times days/seconds, and the rotation matrices are row-major
// 3x3 frame transforms (stored as flat length-9 tuples) expressed in the convention of mat3.ts.
// Values are sourced from IAU/IERS standards and named reference ephemerides; the source is noted
// next to each block when relevant. Treat every export as an immutable compile-time constant.

// The number π. This is the ratio of the circumference of a circle to its diameter.
export const PI = Math.PI

// The number π divided by 2.
export const PIOVERTWO = PI / 2

// The number π divided by 4.
export const PIOVERFOUR = PI / 4

// The number τ. This is the ratio of the circumference of a circle to its radius.
export const TAU = PI * 2

// The reciprocal of the number τ.
export const ONE_OVER_TAU = 1 / TAU

// Reference epoch (J2000.0), Julian Date.
export const J2000 = 2451545

// Reference epoch (B1900.0), Julian Date.
export const B1900 = 2415020.3135

// Reference epoch (B1950.0), Julian Date.
export const B1950 = 2433282.4235

// Seconds per day.
export const DAYSEC = 86400

// Sidereal seconds per day.
export const SIDEREAL_DAYSEC = 86164.0905

// Sidereal tracking drift rate (radians/second).
export const SIDEREAL_DRIFT_RATE = TAU / SIDEREAL_DAYSEC

// One SI second expressed in days.
export const ONE_SECOND = 1 / DAYSEC

// Minutes per day.
export const DAYMIN = 1440

// Days per Julian year.
export const DAYSPERJY = 365.25

// Days per Julian century.
export const DAYSPERJC = 36525

// Days per Julian millennium.
export const DAYSPERJM = 365250

// Julian Date of Modified Julian Date zero.
export const MJD0 = 2400000.5

// Reference epoch (J2000.0), Modified Julian Date.
export const MJD2000 = 51544.5

// 1977 Jan 1.0 as MJD.
export const MJD1977 = 43144

// Length of tropical year B1900 (days).
export const DAYSPERTY = 365.242198781

// Length of the sidereal year at J2000 (days): one revolution of the Earth
// relative to the fixed stars, slightly longer than the tropical year because
// of the precession of the equinoxes.
export const DAYSPERSY = 365.256363004

// Period that takes the Moon to return to a similar position among the stars, in days.
export const MOON_SIDEREAL_DAYS = 27.321661

// Period between two same successive lunar phases, in days.
export const MOON_SYNODIC_DAYS = 29.53058867

// The time that elapses between two passages of the Moon at its perigee/apogee, in days.
// Librations in longitude have same periodicity too.
export const MOON_ANOMALISTIC_DAYS = 27.55455

// The period in which the Moon returns to the same node of its orbit, in days.
// Librations in latitude have same periodicity too.
export const MOON_DRACONIC_DAYS = 27.2122204

// Length of saros cycle, in days.
export const SAROS = 6585.3211

// Average apparent daily motion of the Moon, among the stars, in radians per day.
export const MOON_AVERAGE_DAILY_MOTION = TAU / MOON_SIDEREAL_DAYS

// TT minus TAI (s).
export const TTMINUSTAI = 32.184

// L_G = 1 - d(TT)/d(TCG).
export const ELG = 6.969290134e-10

// L_B = 1 - d(TDB)/d(TCB).
export const ELB = 1.550519768e-8

// TDB (s) at TAI 1977/1/1.0.
export const TDB0 = -6.55e-5

// Astronomical unit (m, IAU 2012).
export const AU_M = 149597870700

// Astronomical unit (km, IAU 2012).
export const AU_KM = AU_M / 1000

// Speed of light (m/s).
export const SPEED_OF_LIGHT = 299792458

// Light time for 1 AU in s.
export const LIGHT_TIME_AU = AU_M / SPEED_OF_LIGHT

// Schwarzschild radius of the Sun (AU).
// 2 * 1.32712440041e20 / (2.99792458e8)^2 / 1.49597870700e11
export const SCHWARZSCHILD_RADIUS_OF_THE_SUN = 1.974125743363687131156424e-8

// Speed of light (AU per day).
export const SPEED_OF_LIGHT_AU_DAY = (SPEED_OF_LIGHT * DAYSEC) / AU_M

// Equatorial reference radius, 6378.135 km, the same scale as the WGS72 equatorial radius below.
// Spherical eclipse, parallax, and occulting-disk calculations use this value. It is not the
// semi-major axis of the geodetic ellipsoid selected by ELLIPSOID_PARAMETERS.
export const EARTH_RADIUS_KM = 6378.135

// EARTH_RADIUS_KM in AU. Same equatorial reference radius, not a geodetic ellipsoid radius.
export const EARTH_RADIUS_AU = EARTH_RADIUS_KM / AU_KM

// Solar photospheric radius in km (IAU 2015 nominal radius).
export const SUN_RADIUS_KM = 695700

// Solar photospheric radius in AU (IAU 2015 nominal radius).
export const SUN_RADIUS_AU = SUN_RADIUS_KM / AU_KM

// Jupiter's equatorial radius in km at the 1-bar level (IAU WGCCRE 2015).
export const JUPITER_EQUATORIAL_RADIUS_KM = 71492

// Jupiter's polar radius in km at the 1-bar level (IAU WGCCRE 2015).
export const JUPITER_POLAR_RADIUS_KM = 66854

// Jupiter's equatorial radius in AU (IAU WGCCRE 2015, 1 bar).
export const JUPITER_EQUATORIAL_RADIUS_AU = JUPITER_EQUATORIAL_RADIUS_KM / AU_KM

// Jupiter's polar radius in AU (IAU WGCCRE 2015, 1 bar).
export const JUPITER_POLAR_RADIUS_AU = JUPITER_POLAR_RADIUS_KM / AU_KM

// Saturn's equatorial radius in km at the 1-bar level (IAU WGCCRE 2015).
export const SATURN_EQUATORIAL_RADIUS_KM = 60268

// Saturn's polar radius in km at the 1-bar level (IAU WGCCRE 2015).
export const SATURN_POLAR_RADIUS_KM = 54364

// Saturn's equatorial radius in AU (IAU WGCCRE 2015, 1 bar).
export const SATURN_EQUATORIAL_RADIUS_AU = SATURN_EQUATORIAL_RADIUS_KM / AU_KM

// Saturn's polar radius in AU (IAU WGCCRE 2015, 1 bar).
export const SATURN_POLAR_RADIUS_AU = SATURN_POLAR_RADIUS_KM / AU_KM

// Mercury's equatorial radius in km (IAU WGCCRE 2015, Archinal et al. 2018; BODY199_RADII of NAIF pck00011).
export const MERCURY_EQUATORIAL_RADIUS_KM = 2440.53

// Mercury's polar radius in km (IAU WGCCRE 2015).
export const MERCURY_POLAR_RADIUS_KM = 2438.26

// Mercury's equatorial radius in AU (IAU WGCCRE 2015).
export const MERCURY_EQUATORIAL_RADIUS_AU = MERCURY_EQUATORIAL_RADIUS_KM / AU_KM

// Mercury's polar radius in AU (IAU WGCCRE 2015).
export const MERCURY_POLAR_RADIUS_AU = MERCURY_POLAR_RADIUS_KM / AU_KM

// Venus's mean radius in km, a sphere at the solid surface (IAU WGCCRE 2015); the visible cloud tops lie about 70 km
// higher.
export const VENUS_RADIUS_KM = 6051.8

// Venus's mean radius in AU (IAU WGCCRE 2015).
export const VENUS_RADIUS_AU = VENUS_RADIUS_KM / AU_KM

// Mars's equatorial radius in km (IAU WGCCRE 2015).
export const MARS_EQUATORIAL_RADIUS_KM = 3396.19

// Mars's polar radius in km (IAU WGCCRE 2015).
export const MARS_POLAR_RADIUS_KM = 3376.2

// Mars's equatorial radius in AU (IAU WGCCRE 2015).
export const MARS_EQUATORIAL_RADIUS_AU = MARS_EQUATORIAL_RADIUS_KM / AU_KM

// Mars's polar radius in AU (IAU WGCCRE 2015).
export const MARS_POLAR_RADIUS_AU = MARS_POLAR_RADIUS_KM / AU_KM

// Uranus's equatorial radius in km at the 1-bar level (IAU WGCCRE 2015).
export const URANUS_EQUATORIAL_RADIUS_KM = 25559

// Uranus's polar radius in km at the 1-bar level (IAU WGCCRE 2015).
export const URANUS_POLAR_RADIUS_KM = 24973

// Uranus's equatorial radius in AU (IAU WGCCRE 2015, 1 bar).
export const URANUS_EQUATORIAL_RADIUS_AU = URANUS_EQUATORIAL_RADIUS_KM / AU_KM

// Uranus's polar radius in AU (IAU WGCCRE 2015, 1 bar).
export const URANUS_POLAR_RADIUS_AU = URANUS_POLAR_RADIUS_KM / AU_KM

// Neptune's equatorial radius in km at the 1-bar level (IAU WGCCRE 2015).
export const NEPTUNE_EQUATORIAL_RADIUS_KM = 24764

// Neptune's polar radius in km at the 1-bar level (IAU WGCCRE 2015).
export const NEPTUNE_POLAR_RADIUS_KM = 24341

// Neptune's equatorial radius in AU (IAU WGCCRE 2015, 1 bar).
export const NEPTUNE_EQUATORIAL_RADIUS_AU = NEPTUNE_EQUATORIAL_RADIUS_KM / AU_KM

// Neptune's polar radius in AU (IAU WGCCRE 2015, 1 bar).
export const NEPTUNE_POLAR_RADIUS_AU = NEPTUNE_POLAR_RADIUS_KM / AU_KM

// Pluto's mean radius in km, a sphere (IAU WGCCRE 2015, from New Horizons).
export const PLUTO_RADIUS_KM = 1188.3

// Pluto's mean radius in AU (IAU WGCCRE 2015).
export const PLUTO_RADIUS_AU = PLUTO_RADIUS_KM / AU_KM

// Radians to degrees.
export const RAD2DEG = 180 / PI

// Degrees to radians.
export const DEG2RAD = PI / 180

// Arcminutes to radians.
export const AMIN2RAD = PI / 180 / 60

// Arcsecconds to radians.
export const ASEC2RAD = PI / 180 / 3600

// Milliarcsecconds to radians.
export const MILLIASEC2RAD = PI / 180 / 3600000

// Hour angle to radians.
export const HOUR2RAD = PI / 12

// Radians to hour angle.
export const RAD2HOUR = 12 / PI

// Angular velocity in radians/s.
export const ANGVEL = 7.292115e-5

// Arcseconds in a full circle.
export const TURNAS = 1296000

// 1 parsec in AU.
export const ONE_PARSEC = 206264.80624709635515647335733078
export const ARCSEC_PER_RADIAN = ONE_PARSEC // same as TURNAS / TAU

// 1000 parsecs in AU.
export const ONE_KILOPARSEC = 1000 * ONE_PARSEC

// 1000000 parsecs in AU.
export const ONE_MEGAPARSEC = 1000000 * ONE_PARSEC

// 1000000000 parsecs in AU.
export const ONE_GIGAPARSEC = 1000000000 * ONE_PARSEC

// Standard gravity (m/s²)
export const G = 9.80665

// 1 ATM.
export const ONE_ATM = 1013.25

// Sidereal rate in arcseconds per mean solar second.
export const SIDEREAL_RATE = 1296000 / SIDEREAL_DAYSEC // 360° = 1296000 arcseconds

// Earth's nominal rotation rate in rad/day.
export const ANGVEL_PER_DAY = DAYSEC * ANGVEL
export const EARTH_ANGULAR_VELOCITY_VECTOR = [0, 0, ANGVEL_PER_DAY] as const
// Earth rotation operator dR/dt * R^T for the GCRS->ITRS spin about Z, in radians per day. Applied to an
// ITRS/PEF position r it yields the rotating-frame velocity correction (dR/dt * R^T) r = -(omega x r). Note
// this is the negative of the angular-velocity cross-product matrix [omega x], not [omega x] itself.
export const EARTH_DRDT_TIMES_RT_MATRIX = [0, ANGVEL_PER_DAY, 0, -ANGVEL_PER_DAY, 0, 0, 0, 0, 0] as const

// Obliquity of the Ecliptic at J2000.0.
export const OBL_J2000 = (23 + 26 / 60 + 21.41146 / 3600) * DEG2RAD

// Cosine of obliquity of the Ecliptic at J2000.
export const COS_OBL_J2000 = 0.917482132728603919223615

// Sine of obliquity of the Ecliptic at J2000.
export const SIN_OBL_J2000 = 0.397776992954309036773996

// Solar gravitational parameter (GM_Sun) in km³/s², from Pitjeva (2005).
export const GM_SUN_PITJEVA_2005_KM3_S2 = 1.3271244004193938e11
// Solar gravitational parameter (GM_Sun) in AU³/day², from Pitjeva (2005).
export const GM_SUN_PITJEVA_2005 = (GM_SUN_PITJEVA_2005_KM3_S2 * DAYSEC * DAYSEC) / AU_KM / AU_KM / AU_KM // AU³/day²
// Conversion factor for a gravitational parameter from km³/s² to AU³/day².
export const MU_KM3_S2_TO_AU3_D2 = (DAYSEC * DAYSEC) / AU_KM / AU_KM / AU_KM
// Conversion factor for a gravitational parameter from AU³/day² to km³/s².
export const MU_AU3_D2_TO_KM3_S2 = (AU_KM * AU_KM * AU_KM) / (DAYSEC * DAYSEC)

// Earth gravitational parameter (GM_Earth) in km³/s², the 398600.435436 of JPL DE430/DE431 (BODY399_GM of
// NAIF gm_de431.tpc), 7e-5 km³/s² below the DE440 value GM_EARTH_DE440_KM3_S2.
export const GM_EARTH_KM3_S2 = 398600.435436
// Earth gravitational parameter (GM_Earth) in AU³/day², from GM_EARTH_KM3_S2.
export const GM_EARTH = GM_EARTH_KM3_S2 * MU_KM3_S2_TO_AU3_D2

// Gravitational parameters (km³/s²) of JPL DE440, copied from NAIF gm_de440.tpc ("ASTRO-VALUES" of the
// DE440 NAVIO file). A "system" value is the GM of a planet and its satellites, the mass that acts at the
// planetary barycenter; Mercury and Venus have no satellites, so their system and body values are equal.
// Solar gravitational parameter (BODY10_GM), slightly different from GM_SUN_PITJEVA_2005_KM3_S2.
export const GM_SUN_DE440_KM3_S2 = 1.3271244004127942e11
// Earth (BODY399_GM).
export const GM_EARTH_DE440_KM3_S2 = 3.9860043550702266e5
// Mercury (BODY199_GM = BODY1_GM).
export const GM_MERCURY_KM3_S2 = 2.2031868551400003e4
// Venus (BODY299_GM = BODY2_GM).
export const GM_VENUS_KM3_S2 = 3.24858592e5
// Moon (BODY301_GM).
export const GM_MOON_KM3_S2 = 4.9028001184575496e3
// Mars system, at the Mars barycenter (BODY4_GM).
export const GM_MARS_SYSTEM_KM3_S2 = 4.2828375815756102e4
// Jupiter system, at the Jupiter barycenter (BODY5_GM).
export const GM_JUPITER_SYSTEM_KM3_S2 = 1.2671276409999998e8
// Saturn system, at the Saturn barycenter (BODY6_GM).
export const GM_SATURN_SYSTEM_KM3_S2 = 3.7940584841799997e7
// Uranus system, at the Uranus barycenter (BODY7_GM).
export const GM_URANUS_SYSTEM_KM3_S2 = 5.7945563999999985e6
// Neptune system, at the Neptune barycenter (BODY8_GM).
export const GM_NEPTUNE_SYSTEM_KM3_S2 = 6.8365271005803989e6
// Pluto system, at the Pluto barycenter (BODY9_GM).
export const GM_PLUTO_SYSTEM_KM3_S2 = 9.755e2
// Pluto alone, at its centre (GM of PLU060, Brozović & Jacobson 2024, AJ 167:256, as JPL SSD lists it).
export const GM_PLUTO_KM3_S2 = 869.3
// Charon alone (GM of PLU060, Brozović & Jacobson 2024); with GM_PLUTO_KM3_S2 it places the Pluto-Charon barycenter on
// the line of centres.
export const GM_CHARON_KM3_S2 = 106.1

// Heliocentric gravitational constant in meters^3 / second^2, from DE-405.
export const GS = 1.32712440017987e20

// Apparent sidereal motion rate in arcseconds per mean solar second (≈15.041"/s).
export const SIDEREAL_ARCSEC_PER_SECOND = 15.041

// Identity rotation (ICRS to ICRS), as a row-major flat 3x3 matrix.
export const ICRS_MATRIX = [1, 0, 0, 0, 1, 0, 0, 0, 1] as const
// Rotation from ICRS to the mean equator and equinox of B1950, as a row-major flat 3x3 matrix.
export const MEAN_EQUATOR_AND_EQUINOX_AT_B1950_MATRIX = [0.99992570795236291, 0.011178938126427691, 0.0048590038414544293, -0.011178938137770135, 0.9999375133499887, -2.715792625851078e-5, -0.0048590038153592712, -2.7162594714247048e-5, 0.9999881946023742] as const
// Rotation from ICRS to the B1950 ecliptic frame, as a row-major flat 3x3 matrix.
export const ECLIPTIC_B1950_MATRIX = [0.99992570795236291, 0.011178938126427691, 0.0048590038414544293, -0.012189277138214926, 0.91736881787898283, 0.39785157220522011, -9.9405009203520217e-6, -0.3978812427417045, 0.91743692784599817] as const
// Rotation from the J2000 equator to the J2000 ecliptic (rotation by the mean obliquity), row-major flat 3x3 matrix.
export const ECLIPTIC_J2000_MATRIX = [1, 0, 0, 0, COS_OBL_J2000, SIN_OBL_J2000, 0, -SIN_OBL_J2000, COS_OBL_J2000] as const
// Rotation from ICRS to the FK4 (B1950) frame, as a row-major flat 3x3 matrix.
export const FK4_MATRIX = [0.9999256809514446605, 0.011181371756303229, 0.0048589607363144413, -0.011181372206268162, 0.999937486137318374, -0.000027073328547607, -0.0048589597008613673, -0.0000272585320447865, 0.9999881948141177111] as const
// Rotation from ICRS to the FK5 (J2000) frame, as a row-major flat 3x3 matrix (a sub-milliarcsecond frame bias).
export const FK5_MATRIX = [0.9999999999999928638, -0.0000001110223329741, -0.000000044118044981, 0.0000001110223372305, 0.9999999999999891831, 0.0000000964779225408, 0.0000000441180342698, -0.0000000964779274389, 0.9999999999999943728] as const
// Rotation from ICRS to galactic coordinates, as a row-major flat 3x3 matrix.
export const GALACTIC_MATRIX = [-0.0548756577126196781, -0.8734370519557791298, -0.4838350736164183803, 0.4941094371971076412, -0.4448297212220537635, 0.7469821839845094133, -0.8676661375571625615, -0.1980763372750705946, 0.4559838136911523476] as const
// Rotation from ICRS to supergalactic coordinates, as a row-major flat 3x3 matrix.
export const SUPERGALACTIC_MATRIX = [0.3750155557060191496, 0.3413588718572082374, 0.8618801851666388868, -0.8983204377254853439, -0.0957271002509969235, 0.4287851600069993011, 0.2288749093788964371, -0.9350456902643365859, 0.2707504994914917474] as const

// GRS80 reference ellipsoid equatorial radius (AU) and flattening (dimensionless).
export const GRS80_RADIUS = 6378137 / AU_M
export const GRS80_FLATTENING = 1 / 298.257222101

// WGS72 reference ellipsoid equatorial radius (AU) and flattening (dimensionless).
export const WGS72_RADIUS = 6378135 / AU_M
export const WGS72_FLATTENING = 1 / 298.26

// WGS84 reference ellipsoid equatorial radius (AU) and flattening (dimensionless).
export const WGS84_RADIUS = 6378137 / AU_M
export const WGS84_FLATTENING = 1 / 298.257223563

// IERS 2010 reference ellipsoid equatorial radius (AU) and flattening (dimensionless).
export const IERS2010_RADIUS = 6378136.6 / AU_M
export const IERS2010_FLATTENING = 1 / 298.25642

// Geodetic parameters for each supported reference ellipsoid, keyed by the `Ellipsoid` enum.
// `oneMinusFlattening` (1 - f) is precomputed because it is the recurring factor in geodetic-to-geocentric
// conversions; radii are in AU and flattening is dimensionless.
export const ELLIPSOID_PARAMETERS: Readonly<Record<Ellipsoid, EllipsoidParameters>> = {
	0: {
		radius: GRS80_RADIUS,
		flattening: GRS80_FLATTENING,
		oneMinusFlattening: 1 - GRS80_FLATTENING,
	},
	1: {
		radius: WGS72_RADIUS,
		flattening: WGS72_FLATTENING,
		oneMinusFlattening: 1 - WGS72_FLATTENING,
	},
	2: {
		radius: WGS84_RADIUS,
		flattening: WGS84_FLATTENING,
		oneMinusFlattening: 1 - WGS84_FLATTENING,
	},
	3: {
		radius: IERS2010_RADIUS,
		flattening: IERS2010_FLATTENING,
		oneMinusFlattening: 1 - IERS2010_FLATTENING,
	},
}
