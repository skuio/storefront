import { countryName } from './address'
import type { AddressValidationResult } from './address-validation'
import type { Address, AddressReview, AddressReviewReason } from './types'

/** Postcodes compared as a person would: case, spaces and dashes ignored; a ZIP+4 is its five-digit ZIP. */
function samePostcode(a: string | undefined, b: string | undefined): boolean {
  const n = (s: string | undefined) => {
    const t = (s ?? '').toUpperCase().replace(/[\s-]/g, '')
    return /^\d{9}$/.test(t) ? t.slice(0, 5) : t
  }
  return !!n(a) && n(a) === n(b)
}

/**
 * Compare the processor's billing address with the shipping address. A different country is
 * `billing_country_mismatch`. The same country with a different postcode is NOT a reason: people ship to work and
 * family. `billing_postcode_mismatch` is the narrower SXC15034 signature: the billing postcode IS the shipping
 * postcode, but the countries differ, which almost always means the buyer picked the wrong country.
 */
export function billingReviewReasons(shipping: Address, billing: Address | null | undefined): AddressReviewReason[] {
  const shipCountry = (shipping.country ?? '').toUpperCase()
  const billCountry = (billing?.country ?? '').toUpperCase()
  if (!shipCountry || !billCountry || shipCountry === billCountry) return []
  const ship = countryName(shipCountry)
  const bill = countryName(billCountry)
  const reasons: AddressReviewReason[] = [
    { code: 'billing_country_mismatch', message: `The payment's billing address is in ${bill}, but the order ships to ${ship}.` },
  ]
  if (samePostcode(billing?.postalCode, shipping.postalCode)) {
    reasons.push({
      code: 'billing_postcode_mismatch',
      message: `The billing postcode ${billing!.postalCode!.trim()} (${bill}) is the same as the shipping postcode, but the order ships to ${ship}: the buyer probably picked the wrong country.`,
    })
  }
  return reasons
}

/** An address validation verdict as review reasons: `address_unconfirmed`, or none when the address was confirmed. */
export function validationReviewReasons(result: AddressValidationResult, shipping: Address): AddressReviewReason[] {
  if (result.confirmed) return []
  const parts: string[] = []
  if (result.otherCountry) parts.push(`it places this address in ${countryName(result.otherCountry)}, not ${countryName((shipping.country ?? '').toUpperCase())}`)
  parts.push(...result.problems)
  const who = result.provider === 'google' ? 'Google Address Validation' : 'Address validation'
  return [{ code: 'address_unconfirmed', message: `${who} could not confirm this address: ${parts.join('; ')}.` }]
}

/**
 * Add reasons to a review. A code already on it is kept as it was; `flaggedAt` moves to `now` only when something
 * was added. Null when there is nothing to review.
 */
export function mergeAddressReview(existing: AddressReview | null | undefined, reasons: AddressReviewReason[], now: string): AddressReview | null {
  const have = existing?.reasons ?? []
  const added = reasons.filter((r, i) => !have.some((h) => h.code === r.code) && reasons.findIndex((x) => x.code === r.code) === i)
  if (!have.length && !added.length) return null
  return { reasons: [...have, ...added], flaggedAt: added.length ? now : existing!.flaggedAt }
}

/** One line for an email or a page: "⚠ Address needs review before shipping: …". */
export function addressReviewSummary(review: AddressReview): string {
  return `⚠ Address needs review before shipping: ${review.reasons.map((r) => r.message).join(' ')}`
}
