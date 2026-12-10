import { HttpError } from './http.js';

const B64URL = /^[A-Za-z0-9_-]+$/;

// Validates the six-digit code payload a browser sends (see public/js/shared/code.js):
// a hash of the code, and a key wrapped with a key derived from the code.
// Transfers and chats share one code namespace, so a typed code opens either.
export function validateCodePayload(code, required) {
  if (code == null) {
    if (required) throw new HttpError(400, 'invalid_code', 'A code is required');
    return null;
  }
  const { lookup, salt, wrapped, iterations } = code;
  const ok =
    isLookup(lookup) &&
    typeof salt === 'string' && salt.length === 22 && B64URL.test(salt) &&
    typeof wrapped === 'string' && wrapped.length === 80 && B64URL.test(wrapped) &&
    Number.isSafeInteger(iterations) && iterations >= 10_000 && iterations <= 2_000_000;
  if (!ok) throw new HttpError(400, 'invalid_code', 'Malformed code data');
  return { lookup, salt, wrapped, iterations };
}

export function isLookup(lookup) {
  return typeof lookup === 'string' && lookup.length === 43 && B64URL.test(lookup);
}

export function codeTaken() {
  return new HttpError(409, 'code_taken', 'That code is in use, pick another');
}
