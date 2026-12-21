import { AbmError } from '../org.js';

/** Apple refused a field name in fields[...] (HTTP 400, PARAMETER_ERROR.INVALID "... is not a valid field name"). */
export function isUnknownField(e: unknown): boolean {
  return e instanceof AbmError && e.kind === 'rejected' && /is not a valid field name/i.test(e.message);
}

/** Runs read with the full field list, and once more with the basic one if Apple refuses a field name. */
export async function withFieldFallback<T>(full: string, basic: string, read: (fields: string) => Promise<T>): Promise<{ result: T; basic: boolean }> {
  try {
    return { result: await read(full), basic: false };
  } catch (e) {
    if (!isUnknownField(e)) throw e;
    return { result: await read(basic), basic: true };
  }
}
