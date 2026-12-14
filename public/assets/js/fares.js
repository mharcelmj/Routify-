/**
 * Passenger fares for the Mati–Davao corridor.
 *
 * Only the end-to-end fares are official: Mati ⇄ Davao costs ₱450 on an aircon bus
 * and ₱400 on a non-aircon bus. Fares between intermediate terminals are ESTIMATES,
 * worked out in proportion to the approximate road distance between the two
 * terminals and rounded to the nearest ₱5. Students, PWDs and senior citizens with
 * a valid ID get 20% off.
 *
 * To adjust: change BASE_FARE, or the approximate kilometre markers below.
 */

export const BASE_FARE = { ac: 450, non_ac: 400 };
export const DISCOUNT_RATE = 0.2;
export const DISCOUNT_GROUPS = 'Students, PWDs and senior citizens (with valid ID)';
const MINIMUM_FARE = { ac: 30, non_ac: 25 };

/** Approximate road distance (km) of each terminal from Mati, along the corridor. */
export const KM_FROM_MATI = {
    MATI: 0,
    MANIKLING: 24,
    LUPON: 47,
    BANAYBANAY: 60,
    PANTUKAN: 88,
    MABINI: 100,
    MACO: 114,
    TAGUM: 128,
    CARMEN: 140,
    PANABO: 152,
    DAVAO: 168,
};
const FULL_KM = KM_FROM_MATI.DAVAO - KM_FROM_MATI.MATI;

export function hasFare(code) {
    return Object.prototype.hasOwnProperty.call(KM_FROM_MATI, String(code || '').toUpperCase());
}

export function distanceKm(fromCode, toCode) {
    if (!hasFare(fromCode) || !hasFare(toCode)) return null;
    return Math.abs(KM_FROM_MATI[toCode.toUpperCase()] - KM_FROM_MATI[fromCode.toUpperCase()]);
}

const round5 = (n) => Math.round(n / 5) * 5;

/**
 * Fare between two terminals (either direction).
 * Returns { regular, discounted, km, official } or null when unknown.
 */
export function fareBetween(fromCode, toCode, busType = 'ac') {
    const km = distanceKm(fromCode, toCode);
    if (km === null || km === 0) return null;
    const type = busType === 'non_ac' ? 'non_ac' : 'ac';
    const official = km === FULL_KM;
    const regular = official ? BASE_FARE[type] : Math.max(MINIMUM_FARE[type], round5((BASE_FARE[type] * km) / FULL_KM));
    const discounted = Math.round(regular * (1 - DISCOUNT_RATE));
    return { regular, discounted, km, official };
}

export function peso(n) {
    return `₱${Number(n).toLocaleString('en-PH')}`;
}
