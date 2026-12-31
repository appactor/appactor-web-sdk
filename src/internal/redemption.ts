import type { GuestRedemptionLinkOptions, RedemptionLinkOptions, RequestOptions } from '../types.js'
import type { ClientCore } from './core.js'
import { assertStillActive, isPlainObject, redactEmailFromError } from './shared.js'
import {
  assertSessionAllowed,
  requireValidUrl,
  resolveRedirectUrl,
  validateAttemptId,
  validateEmail,
  validationError,
} from './validation.js'

type AnyRedemptionLinkOptions = Partial<GuestRedemptionLinkOptions>

export async function requestRedemptionLink(
  core: ClientCore,
  attemptId: string,
  opts?: RedemptionLinkOptions,
): Promise<{ readonly url: string }> {
  const rawOpts = opts as AnyRedemptionLinkOptions | undefined
  core.assertActive(rawOpts?.signal)
  assertSessionAllowed(core, 'createRedemptionLink()', ['backend', 'guest'])
  const requestEpoch = core.getEpoch()
  const id = validateAttemptId(attemptId)
  if (rawOpts?.regenerate !== undefined && typeof rawOpts.regenerate !== 'boolean') {
    throw validationError('regenerate must be a boolean when provided.')
  }

  let res
  if (core.config.session === 'backend') {
    res = await core.http.requestJson<unknown>({
      url: `${core.config.basePath}/checkout/${encodeURIComponent(id)}/redemption-link`,
      method: 'POST',
      credentials: 'same-origin',
      csrf: true,
      body: rawOpts?.regenerate !== undefined ? { regenerate: rawOpts.regenerate } : {},
      signal: rawOpts?.signal,
    })
    assertStillActive(core, requestEpoch, rawOpts?.signal, res.requestId)
  } else {
    const bounceBaseUrl = resolveRedirectUrl(rawOpts?.bounceBaseUrl, 'bounceBaseUrl', core.config.environment)
    res = await core.billing.request({
      path: '/v1/billing/guest/redemption-links',
      method: 'POST',
      body: {
        environment: core.config.environment,
        attemptId: id,
        bounceBaseUrl,
        ...(rawOpts?.regenerate !== undefined ? { regenerate: rawOpts.regenerate } : {}),
      },
      signal: rawOpts?.signal,
    })
    assertStillActive(core, res.epoch, rawOpts?.signal, res.requestId)
  }
  if (!isPlainObject(res.data)) {
    throw validationError('Invalid redemption link response.', res.requestId)
  }
  return {
    url: requireValidUrl(res.data.redemptionUrl, 'redemptionUrl', res.requestId, core.config.environment),
  }
}

export async function requestGuestRedemptionEmail(
  core: ClientCore,
  email: string,
  opts?: RequestOptions,
): Promise<{ readonly accepted: true }> {
  core.assertActive(opts?.signal)
  assertSessionAllowed(core, 'requestRedemptionEmail()', ['backend', 'guest'])
  const trimmedEmail = validateEmail(email)
  const requestEpoch = core.getEpoch()

  let res
  try {
    res = core.config.session === 'backend'
      ? await core.http.requestJson<unknown>({
          url: `${core.config.basePath}/redemption-links/recover`,
          method: 'POST',
          credentials: 'same-origin',
          csrf: true,
          body: { email: trimmedEmail },
          signal: opts?.signal,
        })
      : await core.billing.request({
          path: '/v1/billing/guest/redemption-links/recover',
          method: 'POST',
          anonymous: true,
          body: { environment: core.config.environment, email: trimmedEmail },
          signal: opts?.signal,
        })
  } catch (err) {
    throw redactEmailFromError(err, trimmedEmail)
  }
  assertStillActive(core, requestEpoch, opts?.signal, res.requestId)
  if (!isPlainObject(res.data) || res.data.accepted !== true) {
    throw validationError('Invalid redemption email recovery response.', res.requestId)
  }
  return { accepted: true }
}
