/**
 * How an address is asked for in a given country: what the region and postal
 * fields are called, whether they are required, and — where carriers expect a
 * code — the list of regions to choose from. Countries not listed get a
 * neutral, optional "State / province / region" and "Postal code".
 */
export interface AddressFormat {
  regionLabel: string
  /** Choose-from list as [code, name]; the code is what is stored and sent to carriers. */
  regions?: [string, string][]
  regionRequired: boolean
  postalLabel: string
  postalRequired: boolean
  /** Checked on the server and as the input's pattern. */
  postalPattern?: string
  postalExample?: string
}

const US_STATES: [string, string][] = [
  ['AL', 'Alabama'], ['AK', 'Alaska'], ['AZ', 'Arizona'], ['AR', 'Arkansas'], ['CA', 'California'], ['CO', 'Colorado'],
  ['CT', 'Connecticut'], ['DE', 'Delaware'], ['DC', 'District of Columbia'], ['FL', 'Florida'], ['GA', 'Georgia'], ['HI', 'Hawaii'],
  ['ID', 'Idaho'], ['IL', 'Illinois'], ['IN', 'Indiana'], ['IA', 'Iowa'], ['KS', 'Kansas'], ['KY', 'Kentucky'], ['LA', 'Louisiana'],
  ['ME', 'Maine'], ['MD', 'Maryland'], ['MA', 'Massachusetts'], ['MI', 'Michigan'], ['MN', 'Minnesota'], ['MS', 'Mississippi'],
  ['MO', 'Missouri'], ['MT', 'Montana'], ['NE', 'Nebraska'], ['NV', 'Nevada'], ['NH', 'New Hampshire'], ['NJ', 'New Jersey'],
  ['NM', 'New Mexico'], ['NY', 'New York'], ['NC', 'North Carolina'], ['ND', 'North Dakota'], ['OH', 'Ohio'], ['OK', 'Oklahoma'],
  ['OR', 'Oregon'], ['PA', 'Pennsylvania'], ['RI', 'Rhode Island'], ['SC', 'South Carolina'], ['SD', 'South Dakota'],
  ['TN', 'Tennessee'], ['TX', 'Texas'], ['UT', 'Utah'], ['VT', 'Vermont'], ['VA', 'Virginia'], ['WA', 'Washington'],
  ['WV', 'West Virginia'], ['WI', 'Wisconsin'], ['WY', 'Wyoming'],
  ['PR', 'Puerto Rico'], ['GU', 'Guam'], ['VI', 'U.S. Virgin Islands'], ['AS', 'American Samoa'], ['MP', 'Northern Mariana Islands'],
  ['AA', 'Armed Forces Americas'], ['AE', 'Armed Forces Europe'], ['AP', 'Armed Forces Pacific'],
]
const CA_PROVINCES: [string, string][] = [
  ['AB', 'Alberta'], ['BC', 'British Columbia'], ['MB', 'Manitoba'], ['NB', 'New Brunswick'], ['NL', 'Newfoundland and Labrador'],
  ['NS', 'Nova Scotia'], ['NT', 'Northwest Territories'], ['NU', 'Nunavut'], ['ON', 'Ontario'], ['PE', 'Prince Edward Island'],
  ['QC', 'Quebec'], ['SK', 'Saskatchewan'], ['YT', 'Yukon'],
]
const AU_STATES: [string, string][] = [
  ['ACT', 'Australian Capital Territory'], ['NSW', 'New South Wales'], ['NT', 'Northern Territory'], ['QLD', 'Queensland'],
  ['SA', 'South Australia'], ['TAS', 'Tasmania'], ['VIC', 'Victoria'], ['WA', 'Western Australia'],
]

const FORMATS: Record<string, AddressFormat> = {
  US: { regionLabel: 'State', regions: US_STATES, regionRequired: true, postalLabel: 'ZIP code', postalRequired: true, postalPattern: '^\\d{5}(-\\d{4})?$', postalExample: '89101' },
  CA: { regionLabel: 'Province', regions: CA_PROVINCES, regionRequired: true, postalLabel: 'Postal code', postalRequired: true, postalPattern: '^[A-Za-z]\\d[A-Za-z] ?\\d[A-Za-z]\\d$', postalExample: 'K1A 0B1' },
  AU: { regionLabel: 'State / territory', regions: AU_STATES, regionRequired: true, postalLabel: 'Postcode', postalRequired: true, postalPattern: '^\\d{4}$', postalExample: '2000' },
  // Outward code (A9, A99, A9A, AA9, AA99, AA9A) and inward code (9AA), plus Girobank's GIR 0AA.
  GB: { regionLabel: 'County (optional)', regionRequired: false, postalLabel: 'Postcode', postalRequired: true, postalPattern: '^([A-Za-z]{1,2}\\d[A-Za-z\\d]? ?\\d[A-Za-z]{2}|[Gg][Ii][Rr] ?0[Aa]{2})$', postalExample: 'SW1A 1AA' },
  // Eircode: a routing key (letter + two digits, or D6W) and a four-character unique identifier. Optional: many rural addresses are written without one.
  IE: { regionLabel: 'County', regionRequired: false, postalLabel: 'Eircode (optional)', postalRequired: false, postalPattern: '^[A-Za-z]\\d[\\dWw] ?[A-Za-z\\d]{4}$', postalExample: 'D02 X285' },
  NZ: { regionLabel: 'Region (optional)', regionRequired: false, postalLabel: 'Postcode', postalRequired: true, postalPattern: '^\\d{4}$', postalExample: '6011' },
  MX: { regionLabel: 'State', regionRequired: true, postalLabel: 'Postal code', postalRequired: true, postalPattern: '^\\d{5}$', postalExample: '06600' },
  BR: { regionLabel: 'State', regionRequired: true, postalLabel: 'CEP', postalRequired: true, postalPattern: '^\\d{5}-?\\d{3}$', postalExample: '01310-100' },
  JP: { regionLabel: 'Prefecture', regionRequired: true, postalLabel: 'Postal code', postalRequired: true, postalPattern: '^\\d{3}-?\\d{4}$', postalExample: '100-0001' },
  DE: { regionLabel: 'State (optional)', regionRequired: false, postalLabel: 'Postcode', postalRequired: true, postalPattern: '^\\d{5}$', postalExample: '10115' },
  FR: { regionLabel: 'Region (optional)', regionRequired: false, postalLabel: 'Postal code', postalRequired: true, postalPattern: '^\\d{5}$', postalExample: '75001' },
  IT: { regionLabel: 'Province (optional)', regionRequired: false, postalLabel: 'Postal code (CAP)', postalRequired: true, postalPattern: '^\\d{5}$', postalExample: '00184' },
  ES: { regionLabel: 'Province (optional)', regionRequired: false, postalLabel: 'Postal code', postalRequired: true, postalPattern: '^\\d{5}$', postalExample: '28013' },
  NL: { regionLabel: 'Province (optional)', regionRequired: false, postalLabel: 'Postcode', postalRequired: true, postalPattern: '^\\d{4} ?[A-Za-z]{2}$', postalExample: '1012 AB' },
  BE: { regionLabel: 'Province (optional)', regionRequired: false, postalLabel: 'Postal code', postalRequired: true, postalPattern: '^\\d{4}$', postalExample: '1000' },
  AT: { regionLabel: 'State (optional)', regionRequired: false, postalLabel: 'Postal code', postalRequired: true, postalPattern: '^\\d{4}$', postalExample: '1010' },
  CH: { regionLabel: 'Canton (optional)', regionRequired: false, postalLabel: 'Postal code', postalRequired: true, postalPattern: '^\\d{4}$', postalExample: '8001' },
  SE: { regionLabel: 'County (optional)', regionRequired: false, postalLabel: 'Postal code', postalRequired: true, postalPattern: '^\\d{3} ?\\d{2}$', postalExample: '114 55' },
  NO: { regionLabel: 'County (optional)', regionRequired: false, postalLabel: 'Postal code', postalRequired: true, postalPattern: '^\\d{4}$', postalExample: '0150' },
  DK: { regionLabel: 'Region (optional)', regionRequired: false, postalLabel: 'Postal code', postalRequired: true, postalPattern: '^\\d{4}$', postalExample: '1050' },
  FI: { regionLabel: 'Region (optional)', regionRequired: false, postalLabel: 'Postal code', postalRequired: true, postalPattern: '^\\d{5}$', postalExample: '00100' },
  PL: { regionLabel: 'Province (optional)', regionRequired: false, postalLabel: 'Postal code', postalRequired: true, postalPattern: '^\\d{2}-?\\d{3}$', postalExample: '00-950' },
  PT: { regionLabel: 'District (optional)', regionRequired: false, postalLabel: 'Postal code', postalRequired: true, postalPattern: '^\\d{4}-?\\d{3}$', postalExample: '1000-001' },
}
const DEFAULT_FORMAT: AddressFormat = { regionLabel: 'State / province / region', regionRequired: false, postalLabel: 'Postal code', postalRequired: false }

export function addressFormat(country: string | null | undefined): AddressFormat {
  return FORMATS[(country ?? '').toUpperCase()] ?? DEFAULT_FORMAT
}

/** Formats for a set of countries, for the checkout page to switch between without a round trip. */
export function addressFormats(countries: string[]): Record<string, AddressFormat> {
  return Object.fromEntries(countries.map((c) => [c.toUpperCase(), addressFormat(c)]))
}

/**
 * Field errors for an address against its country's format; also normalises
 * a region given by name ("Nevada") to its code ("NV"). Mutates `address`.
 */
export function checkAddressFormat(address: { country?: string; state?: string; postalCode?: string }): Record<string, string> {
  const f = addressFormat(address.country)
  const details: Record<string, string> = {}
  const state = address.state?.trim() ?? ''
  if (f.regions && state) {
    const hit = f.regions.find(([code, name]) => code.toLowerCase() === state.toLowerCase() || name.toLowerCase() === state.toLowerCase())
    if (hit) address.state = hit[0]
    else details['shipping_address.state'] = `is not a ${f.regionLabel.toLowerCase()}`
  } else if (f.regionRequired && !state) details['shipping_address.state'] = 'is required'
  const postal = address.postalCode?.trim() ?? ''
  if (!postal && f.postalRequired) details['shipping_address.postal_code'] = 'is required'
  else if (postal && f.postalPattern && !new RegExp(f.postalPattern).test(postal)) details['shipping_address.postal_code'] = `doesn't look like a ${f.postalLabel}${f.postalExample ? ` (e.g. ${f.postalExample})` : ''}`
  return details
}

/**
 * Countries where a US state name is also a real region, so it is no sign of a US address there:
 * Georgia the country, Florida the Uruguayan department, Montana the Bulgarian province.
 */
const US_NAME_ELSEWHERE: Record<string, string[]> = { georgia: ['GE'], florida: ['UY'], montana: ['BG'] }

/**
 * Countries whose addresses are not written with two-letter region codes, so a US state code in the state field
 * ("GA") is a sign of a US address. Countries that do write such codes (Italian and Brazilian provinces, Swiss
 * cantons: "CA" is Cagliari, "AR" Appenzell) are left out: there a code alone proves nothing.
 */
const NO_REGION_CODES = new Set(['GB', 'IE', 'NZ', 'DE', 'FR', 'NL', 'BE', 'AT', 'SE', 'NO', 'DK', 'FI', 'PL', 'PT', 'JP'])

const US_ZIP = /^\d{5}(-?\d{4})?$/
const CA_POSTAL = /^[A-Za-z]\d[A-Za-z] ?\d[A-Za-z]\d$/

const norm = (s: string | undefined) => (s ?? '').trim().toLowerCase().replace(/\./g, '').replace(/\s+/g, ' ')

/** Which other country an address looks like it belongs to, with the reason; null when nothing points elsewhere. */
export function lookalikeCountry(address: { country?: string; state?: string; postalCode?: string }): { country: 'US' | 'CA'; reason: string } | null {
  const country = (address.country ?? '').trim().toUpperCase()
  if (!country) return null
  const state = norm(address.state)
  const postal = (address.postalCode ?? '').trim()
  const own = FORMATS[country]
  // A region the country itself knows ("WA" in Australia, "ON" in Canada) is never evidence of another country.
  const ownRegion = !!own?.regions?.some(([code, name]) => code.toLowerCase() === state || name.toLowerCase() === state)
  const postalFitsOwn = !!own?.postalPattern && new RegExp(own.postalPattern).test(postal)

  if (country !== 'US') {
    const byName = US_STATES.find(([, name]) => name.toLowerCase() === state)
    if (byName && !ownRegion && !(US_NAME_ELSEWHERE[state] ?? []).includes(country)) return { country: 'US', reason: `${byName[1]} is a US state` }
    const byCode = state.length === 2 ? US_STATES.find(([code]) => code.toLowerCase() === state) : undefined
    if (byCode && !ownRegion && (own?.regions || NO_REGION_CODES.has(country))) return { country: 'US', reason: `${byCode[0]} is a US state` }
    // A bare ZIP only counts where the country has its own postcode shape and the ZIP does not fit it.
    if (US_ZIP.test(postal) && own?.postalPattern && !postalFitsOwn) return { country: 'US', reason: `${postal} is a US ZIP code` }
  }
  if (country !== 'CA') {
    const byName = CA_PROVINCES.find(([, name]) => name.toLowerCase() === state)
    if (byName && !ownRegion) return { country: 'CA', reason: `${byName[1]} is a Canadian province` }
    // A1A 1A1 is a shape no other country's postcode has.
    if (CA_POSTAL.test(postal) && !postalFitsOwn) return { country: 'CA', reason: `${postal.toUpperCase()} is a Canadian postal code` }
    const byCode = state.length === 2 ? CA_PROVINCES.find(([code]) => code.toLowerCase() === state) : undefined
    if (byCode && !ownRegion && (own?.regions || NO_REGION_CODES.has(country))) return { country: 'CA', reason: `${byCode[0]} is a Canadian province` }
  }
  return null
}

/**
 * Refuse an address that looks like it belongs to another country than the one chosen: a US state and ZIP with
 * "United Kingdom" picked (SXC15034: a mis-tap on the country list, or autofill), or a Canadian province or postal
 * code with a non-Canadian country. The error is on `shipping_address.country`; it names the likely country when the
 * store ships there. Run after `checkAddressFormat`, on an upper-cased country.
 */
export function checkAddressCountry(
  address: { country?: string; state?: string; postalCode?: string },
  options: { shipToCountries?: string[] } = {}
): Record<string, string> {
  const hit = lookalikeCountry(address)
  if (!hit) return {}
  const ships = (options.shipToCountries ?? []).map((c) => c.toUpperCase()).includes(hit.country)
  const name = countryName(hit.country)
  return {
    'shipping_address.country': ships
      ? `This looks like a ${hit.country === 'CA' ? 'Canadian' : name} address. Did you mean ${name}?`
      : `This address doesn't look like it is in the country chosen (${hit.reason}). Please check the country.`,
  }
}

/** A country's English (or `locale`) name; the code itself when the runtime has no names. */
export function countryName(code: string, locale = 'en'): string {
  try {
    return new Intl.DisplayNames([locale], { type: 'region' }).of(code) ?? code
  } catch {
    return code
  }
}
