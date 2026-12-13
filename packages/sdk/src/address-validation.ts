import type { Address } from './types'

/**
 * Server-side address validation: a seam the store calls at checkout (`createOrder`) for the countries the service
 * covers. It only ever FLAGS: an address it cannot confirm still becomes an order, with an `address_unconfirmed`
 * review reason, and a service that is slow or down changes nothing (the caller fails open). The format checks in
 * `address.ts` are what refuse an address.
 *
 * Like a payment adapter, it is built by the caller and handed to the store (`createStore({ addressValidator })`),
 * with the network injected as a fetch-like function: the SDK holds no credentials and no HTTP stack of its own.
 */
export interface AddressValidator {
  readonly id: string
  /** Whether the service covers this country (ISO 3166-1 alpha-2, upper case). */
  supports(country: string): boolean
  /**
   * Check the address. Only the address fields are sent (never the name, email or phone). Throw on a network
   * error or timeout: the store logs it and takes the order without a verdict.
   */
  validate(address: Address): Promise<AddressValidationResult>
}

export interface AddressValidationResult {
  provider: string
  /** The service could confirm the address as one it can deliver to. */
  confirmed: boolean
  /** Why not, in short phrases ("the postal code looks wrong"); empty when confirmed. */
  problems: string[]
  /** The country the service places the address in when it is not the one given, said with confidence; else null. */
  otherCountry: string | null
}

/** What the store needs from `fetch`: enough to POST JSON and read JSON back. */
export type FetchLike = (
  url: string,
  init: { method: string; headers: Record<string, string>; body: string; signal?: AbortSignal }
) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>

/** The countries Google's Address Validation API covers (developers.google.com/maps/documentation/address-validation/coverage). */
export const GOOGLE_ADDRESS_VALIDATION_COUNTRIES: readonly string[] = [
  'AR', 'AT', 'AU', 'BE', 'BG', 'BR', 'CA', 'CH', 'CL', 'CO', 'CZ', 'DE', 'DK', 'EE', 'ES', 'FI', 'FR', 'GB', 'HR', 'HU',
  'IE', 'IN', 'IT', 'JP', 'LT', 'LU', 'LV', 'MX', 'MY', 'NL', 'NO', 'NZ', 'PL', 'PR', 'PT', 'SE', 'SG', 'SI', 'SK', 'US',
]

export interface GoogleAddressValidationOptions {
  /** A server key restricted to the Address Validation API. */
  apiKey: string
  /** `globalThis.fetch` (bound), or any function of the same shape. */
  fetch: FetchLike
  /** Give up after this long; the order goes through without a verdict. Default 2500. */
  timeoutMs?: number
  /** Override the covered countries. */
  countries?: readonly string[]
  endpoint?: string
}

const COMPONENT_LABELS: Record<string, string> = {
  country: 'country',
  administrative_area_level_1: 'state or region',
  postal_code: 'postal code',
  locality: 'city',
  postal_town: 'town',
  route: 'street',
  street_number: 'street number',
}

/** Google Address Validation (v1:validateAddress). */
export function googleAddressValidation(options: GoogleAddressValidationOptions): AddressValidator {
  const countries = new Set((options.countries ?? GOOGLE_ADDRESS_VALIDATION_COUNTRIES).map((c) => c.toUpperCase()))
  const endpoint = options.endpoint ?? 'https://addressvalidation.googleapis.com/v1:validateAddress'
  const timeoutMs = options.timeoutMs ?? 2500
  return {
    id: 'google',
    supports: (country) => countries.has(country.toUpperCase()),
    async validate(address) {
      const country = (address.country ?? '').toUpperCase()
      const body = {
        address: {
          regionCode: country,
          addressLines: [address.line1, address.line2].filter((l): l is string => !!l),
          ...(address.city ? { locality: address.city } : {}),
          ...(address.state ? { administrativeArea: address.state } : {}),
          ...(address.postalCode ? { postalCode: address.postalCode } : {}),
        },
        ...(country === 'US' || country === 'PR' ? { enableUspsCass: true } : {}),
      }
      const controller = typeof AbortController === 'function' ? new AbortController() : null
      let timer: ReturnType<typeof setTimeout> | undefined
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          controller?.abort()
          reject(new Error(`address validation timed out after ${timeoutMs} ms`))
        }, timeoutMs)
      })
      try {
        const res = await Promise.race([
          options.fetch(`${endpoint}?key=${encodeURIComponent(options.apiKey)}`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(body),
            ...(controller ? { signal: controller.signal } : {}),
          }),
          timeout,
        ])
        if (!res.ok) throw new Error(`address validation answered HTTP ${res.status}`)
        return interpretGoogleValidation(await Promise.race([res.json(), timeout]), country)
      } finally {
        clearTimeout(timer)
      }
    },
  }
}

interface GoogleComponent {
  componentName?: { text?: string }
  componentType?: string
  confirmationLevel?: string
  inferred?: boolean
  replaced?: boolean
}
interface GoogleValidation {
  result?: {
    verdict?: { addressComplete?: boolean; possibleNextAction?: string; hasReplacedComponents?: boolean }
    address?: { postalAddress?: { regionCode?: string }; addressComponents?: GoogleComponent[]; missingComponentTypes?: string[] }
    uspsData?: { dpvConfirmation?: string }
  }
}

/** Turn a validateAddress response into a verdict. Exported for tests. */
export function interpretGoogleValidation(raw: unknown, givenCountry: string): AddressValidationResult {
  const result = (raw as GoogleValidation | null)?.result
  if (!result?.verdict) throw new Error('address validation returned no verdict')
  const problems: string[] = []
  const v = result.verdict
  const missing = (result.address?.missingComponentTypes ?? []).map((t) => COMPONENT_LABELS[t] ?? t.replace(/_/g, ' '))
  const dpv = result.uspsData?.dpvConfirmation
  // USPS confirming delivery to the exact unit, with Google suggesting ACCEPT, outranks a missing addressComplete:
  // Google withholds it for text it could not place, such as a unit typed on both lines (VLD4212, "Unit 10" twice).
  const uspsConfirmed = dpv === 'Y' && v.possibleNextAction === 'ACCEPT'
  if (v.addressComplete !== true && (missing.length > 0 || !uspsConfirmed))
    problems.push(missing.length ? `the address is incomplete (no ${missing.join(', ')})` : 'the address is incomplete')
  if (v.possibleNextAction === 'FIX') problems.push('it may not be deliverable as entered')
  if (dpv === 'N') problems.push('USPS cannot deliver to it')
  else if (dpv === 'D') problems.push('USPS needs an apartment or suite number')
  for (const c of result.address?.addressComponents ?? []) {
    const label = c.componentType ? COMPONENT_LABELS[c.componentType] : undefined
    if (!label) continue
    if (c.confirmationLevel === 'UNCONFIRMED_AND_SUSPICIOUS') problems.push(`the ${label} looks wrong`)
    else if (c.replaced && c.componentType !== 'route' && c.componentType !== 'street_number')
      problems.push(`the ${label} does not match the rest of the address (Google suggests "${c.componentName?.text ?? '?'}")`)
  }
  const placed = result.address?.postalAddress?.regionCode?.toUpperCase() ?? null
  const countryComponent = (result.address?.addressComponents ?? []).find((c) => c.componentType === 'country')
  const otherCountry = placed && placed !== givenCountry.toUpperCase() && countryComponent?.confirmationLevel === 'CONFIRMED' && !countryComponent.inferred ? placed : null
  return { provider: 'google', confirmed: problems.length === 0 && !otherCountry, problems: [...new Set(problems)], otherCountry }
}
