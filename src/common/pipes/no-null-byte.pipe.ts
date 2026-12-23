import {
  ArgumentMetadata,
  BadRequestException,
  Injectable,
  PipeTransform,
} from '@nestjs/common';

export const NULL_BYTE_MESSAGE =
  'Text contains a character that is not allowed';

/**
 * Postgres cannot store or compare the zero byte, so text carrying one fails
 * inside the database and would be answered 500. No real input has one, so
 * it is refused here for every path, query and body value.
 */
@Injectable()
export class NoNullBytePipe implements PipeTransform {
  transform(value: unknown, { type }: ArgumentMetadata): unknown {
    // `custom` is our own decorators (@CurrentUser), not the client's input.
    if (type !== 'custom' && hasNullByte(value)) {
      throw new BadRequestException(NULL_BYTE_MESSAGE);
    }
    return value;
  }
}

/** A loop, not recursion: a deeply nested body must not overflow the stack. */
function hasNullByte(input: unknown): boolean {
  const pending: unknown[] = [input];
  while (pending.length > 0) {
    const value = pending.pop();
    if (typeof value === 'string') {
      if (value.includes('\u0000')) return true;
    } else if (Array.isArray(value) || isPlainObject(value)) {
      for (const [key, item] of Object.entries(value)) pending.push(key, item);
    }
  }
  return false;
}

/** Parsed JSON, query and form objects; not files or raw bytes, where zero is ordinary. */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object') return false;
  const proto = Object.getPrototypeOf(value) as unknown;
  return proto === null || proto === Object.prototype;
}
