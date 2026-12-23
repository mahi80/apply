const CATEGORY_RULES = {
  captcha_or_verification: {
    label: 'CAPTCHA / verification',
    autoRule: 'pause_platform',
    retryable: false,
    suggestion: 'Human verification is required. Pause this platform for the day; retry only after manually completing verification.'
  },
  login_required: {
    label: 'Login required',
    autoRule: 'require_relogin',
    retryable: false,
    suggestion: 'Refresh the platform session in Edge, then retry.'
  },
  portal_external_or_redirect: {
    label: 'External portal / redirect',
    autoRule: 'retry_once',
    retryable: true,
    suggestion: 'The apply flow left the job platform for a company site. Retry once; review the saved screenshot if it repeats.'
  },
  page_structure: {
    label: 'Page structure / description',
    autoRule: 'retry_with_refresh',
    retryable: true,
    suggestion: 'The page did not expose the expected job details. Retry with a fresh page load.'
  },
  llm_error: {
    label: 'Local model error',
    autoRule: 'retry_later',
    retryable: true,
    suggestion: 'Local Ollama/model did not return usable output. Retry after the model is responsive.'
  },
  timeout_or_network: {
    label: 'Timeout / network',
    autoRule: 'retry_once',
    retryable: true,
    suggestion: 'A page or network action timed out. Retry with a fresh page.'
  },
  form_validation: {
    label: 'Form validation',
    autoRule: 'retry_with_form_hints',
    retryable: true,
    suggestion: 'A form field was rejected. Retry after re-scanning fields and applying saved profile answers.'
  },
  other: {
    label: 'Other',
    autoRule: 'retry_once',
    retryable: true,
    suggestion: 'Review the saved failure screenshot and retry once.'
  }
}

export const FAILURE_LABELS = Object.fromEntries(
  Object.entries(CATEGORY_RULES).map(([key, value]) => [key, value.label])
)

export function getAutoRule(category) {
  return CATEGORY_RULES[category]?.autoRule || CATEGORY_RULES.other.autoRule
}

export function classifyFailure(message = '', context = {}) {
  const text = String(message || '').toLowerCase()
  let category = 'other'

  if (/captcha|verify you are human|security verification|not a robot|unusual activity|two-factor|verification code|enter otp|type below image|solve the captcha/.test(text)) {
    category = 'captcha_or_verification'
  } else if (/not logged in|login required|session expired|please sign in|sign in first|authentication required/.test(text)) {
    category = 'login_required'
  } else if (/did not show an application form|repeated "next"|apply on company|company site|external (job )?portal|redirected/.test(text)) {
    category = 'portal_external_or_redirect'
  } else if (/could not read the job description|description from the page|job details|selector/.test(text)) {
    category = 'page_structure'
  } else if (/ollama|model is not responding|scoring failed|invalid json|no json object|llm|empty response/.test(text)) {
    category = 'llm_error'
  } else if (/timeout|timed out|navigation|net::|econn|socket hang up|fetch failed/.test(text)) {
    category = 'timeout_or_network'
  } else if (/valid phone|please enter|required field|required input|validation|invalid (email|phone|number)|select an option|form field|answer/.test(text)) {
    category = 'form_validation'
  }

  const rule = CATEGORY_RULES[category]
  return {
    category,
    label: rule.label,
    suggestion: rule.suggestion,
    autoRule: rule.autoRule,
    retryable: rule.retryable,
    platform: context.platform || null
  }
}

export function shouldAutoRetry(job, { maxRetries = 2 } = {}) {
  if (!job) return false
  if (!['failed', 'needs_attention'].includes(job.status)) return false
  if (job.retryRequested || job.forceRetry) return true
  if (Number(job.retryCount || 0) >= maxRetries) return false
  const classification = job.failureCategory
    ? { category: job.failureCategory, autoRule: getAutoRule(job.failureCategory) }
    : classifyFailure(job.error || job.note || '', { platform: job.platform })
  if (classification.autoRule === 'pause_platform' || classification.autoRule === 'require_relogin') return false
  return true
}
