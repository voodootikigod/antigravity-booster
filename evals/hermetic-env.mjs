/**
 * Shared environment-variable list for hermetic offline benchmarks and test runners.
 * Scrubs System-1 Decision Engine toggles and provider credentials so ambient shell
 * keys never trigger live external network calls during offline runs.
 */
export const HERMETIC_DECISION_ENV_KEYS = Object.freeze([
  'AGB_DECISION_ENGINE',
  'AGB_DECISION_PROVIDER',
  'AGB_DECISION_BATCH',
  'GEMINI_API_KEY',
  'TYPESAFE_API_KEY',
  'AGB_KEV_API_KEY',
  'AGB_KEV_BASE_URL',
]);
