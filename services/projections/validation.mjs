export class ProjectionError extends Error {
  constructor(code) { super(code); this.code = code; this.name = 'ProjectionError'; }
}
export const fail = code => { throw new ProjectionError(code); };
export const uint = (value, max = Number.MAX_SAFE_INTEGER, min = 0) => {
  if (typeof value !== 'string' || !/^(0|[1-9][0-9]{0,77})$/.test(value) || BigInt(value) > BigInt(max) || BigInt(value) < BigInt(min)) fail('INVALID_ARGUMENT');
  return value;
};
export const integer = (value, max = Number.MAX_SAFE_INTEGER, min = 0) => {
  if (!Number.isSafeInteger(value) || value < min || value > max) fail('INVALID_ARGUMENT');
  return value;
};
export const walletOf = value => {
  if (typeof value !== 'string' || !/^0x[0-9a-fA-F]{40}$/.test(value)) fail('INVALID_ARGUMENT');
  return value.toLowerCase();
};
export const hashOf = value => {
  if (typeof value !== 'string' || !/^0x[0-9a-f]{64}$/.test(value)) fail('INVALID_ARGUMENT');
  return value;
};
// Dates must also fit the JS Date range used by the UTC browser contract.
export const MAX_EPOCH = 14_000_000;
export const epochOfInput = value => uint(value, MAX_EPOCH);
export const pageLimit = (value = 50) => integer(value, 100, 1);
export function keys(value, allowed, required = []) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(k => !allowed.includes(k)) || required.some(k => !Object.hasOwn(value, k))) fail('INVALID_ARGUMENT');
  return value;
}
