import { ArgumentMetadata, BadRequestException } from '@nestjs/common';
import { NoNullBytePipe } from './no-null-byte.pipe';

describe('NoNullBytePipe', () => {
  const pipe = new NoNullBytePipe();
  const meta = (type: ArgumentMetadata['type']): ArgumentMetadata => ({ type });

  it.each([
    ['a path value', 'param', 'LP-\u0000'],
    [
      'a query object',
      'query',
      Object.assign(Object.create(null), { q: '\u0000' }),
    ],
    ['a repeated query value', 'query', { id: ['a', 'b\u0000'] }],
    ['a nested body value', 'body', { a: { b: [{ c: 'x\u0000y' }] } }],
    ['a body key', 'body', { 'a\u0000': 1 }],
  ])('refuses %s', (_name, type, value) => {
    expect(() =>
      pipe.transform(value, meta(type as ArgumentMetadata['type'])),
    ).toThrow(BadRequestException);
  });

  it('passes ordinary input through unchanged, Burmese text included', () => {
    const body = { title: 'မြန်မာ', n: 0, list: ['0', null], ok: true };
    expect(pipe.transform(body, meta('body'))).toBe(body);
  });

  it('leaves bytes alone: a file or raw body may hold zero bytes', () => {
    const bytes = { buffer: Buffer.from([0, 1, 0]) };
    expect(pipe.transform(bytes, meta('body'))).toBe(bytes);
  });

  it('copes with very deep nesting', () => {
    let deep: unknown = '\u0000';
    for (let i = 0; i < 100_000; i += 1) deep = [deep];
    expect(() => pipe.transform(deep, meta('body'))).toThrow(
      BadRequestException,
    );
  });
});
