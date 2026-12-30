import { AppActorError } from './errors.js'
import type { WebPackage } from './types.js'

/** Formats a package's `amountMicros` and ISO `currency` code using `Intl.NumberFormat`. */
export function formatPackagePrice(
  pkg: Pick<WebPackage, 'amountMicros' | 'currency'>,
  locale?: string,
): string {
  if (
    typeof pkg !== 'object' ||
    pkg === null ||
    typeof pkg.amountMicros !== 'number' ||
    !Number.isFinite(pkg.amountMicros) ||
    typeof pkg.currency !== 'string' ||
    pkg.currency.trim().length === 0
  ) {
    throw new AppActorError({
      code: 'VALIDATION_ERROR',
      message: 'formatPackagePrice requires finite amountMicros and a valid currency code.',
      retryable: false,
      requestId: 'client_format_price',
    })
  }
  let normalizedLocale: string | undefined
  if (locale !== undefined) {
    if (typeof locale !== 'string') {
      throw new AppActorError({
        code: 'VALIDATION_ERROR',
        message: 'formatPackagePrice received an invalid currency code or locale.',
        retryable: false,
        requestId: 'client_format_price',
      })
    }
    const trimmed = locale.trim()
    normalizedLocale = trimmed.length > 0 ? trimmed.replace(/_/g, '-') : undefined
  }
  const currency = pkg.currency.trim().toUpperCase()
  try {
    const base = new Intl.NumberFormat(normalizedLocale, { style: 'currency', currency })
    const maxFrac = base.resolvedOptions().maximumFractionDigits ?? 2
    const rawAmount = pkg.amountMicros / 1_000_000
    const amount = Object.is(rawAmount, -0) ? 0 : rawAmount
    if (maxFrac < 6 && Number.isInteger(pkg.amountMicros)) {
      const unit = 1_000_000 / 10 ** maxFrac
      if (pkg.amountMicros % unit !== 0) {
        return new Intl.NumberFormat(normalizedLocale, {
          style: 'currency',
          currency,
          minimumFractionDigits: base.resolvedOptions().minimumFractionDigits ?? maxFrac,
          maximumFractionDigits: 6,
        }).format(amount)
      }
    }
    return base.format(amount)
  } catch (err) {
    if (err instanceof RangeError) {
      throw new AppActorError({
        code: 'VALIDATION_ERROR',
        message: 'formatPackagePrice received an invalid currency code or locale.',
        retryable: false,
        requestId: 'client_format_price',
      })
    }
    throw err
  }
}
