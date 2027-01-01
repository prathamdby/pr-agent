import { AppError } from "../errors/appError.ts";

const INTEGER_TEXT_PATTERN = /^-?\d+$/;
const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);
const MIN_SAFE_BIGINT = BigInt(Number.MIN_SAFE_INTEGER);

function invalidBigint(field: string, value: unknown, reason: string): AppError {
  return new AppError({
    domain: "db",
    kind: "invalid_bigint",
    message: `Invalid bigint value for ${field}: ${reason}`,
    context: { field, valueType: typeof value },
  });
}

export function parsePgBigintSafe(value: unknown, field: string): number {
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value)) {
      throw invalidBigint(field, value, "not a safe integer");
    }
    return value;
  }
  if (typeof value === "bigint") {
    if (value > MAX_SAFE_BIGINT || value < MIN_SAFE_BIGINT) {
      throw invalidBigint(field, value, "exceeds JavaScript safe integer range");
    }
    return Number(value);
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!INTEGER_TEXT_PATTERN.test(trimmed)) {
      throw invalidBigint(field, value, "not an integer string");
    }
    const parsed = BigInt(trimmed);
    if (parsed > MAX_SAFE_BIGINT || parsed < MIN_SAFE_BIGINT) {
      throw invalidBigint(field, value, "exceeds JavaScript safe integer range");
    }
    return Number(parsed);
  }
  throw invalidBigint(field, value, "unsupported type");
}

export function parsePgPositiveBigint(value: unknown, field: string): number {
  const parsed = parsePgBigintSafe(value, field);
  if (parsed <= 0) {
    throw invalidBigint(field, value, "must be positive");
  }
  return parsed;
}

export function parsePgNonNegBigint(value: unknown, field: string): number {
  const parsed = parsePgBigintSafe(value, field);
  if (parsed < 0) {
    throw invalidBigint(field, value, "must be non-negative");
  }
  return parsed;
}

export function parsePgOptionalPositiveBigint(value: unknown, field: string): number | null {
  if (value == null) return null;
  return parsePgPositiveBigint(value, field);
}

export function parsePgOptionalNonNegBigint(value: unknown, field: string): number | null {
  if (value == null) return null;
  return parsePgNonNegBigint(value, field);
}

export function parsePgCount(value: unknown, field = "count"): number {
  return parsePgNonNegBigint(value, field);
}
