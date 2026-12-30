import { ArgumentMetadata, BadRequestException } from '@nestjs/common';
import { ObjectBodyPipe } from './object-body.pipe';

class SomeDto {}

describe('ObjectBodyPipe', () => {
  const pipe = new ObjectBodyPipe();
  const body: ArgumentMetadata = { type: 'body', metatype: SomeDto };

  it.each([
    ['an empty list', []],
    ['a list of objects', [{ title: 'a' }]],
  ])('refuses %s where the route reads one object', (_name, value) => {
    expect(() => pipe.transform(value, body)).toThrow(BadRequestException);
  });

  it.each([
    ['an object', { title: 'a', tags: [] }],
    ['no body at all', undefined],
    ['null', null],
  ])('passes %s on unchanged', (_name, value) => {
    expect(pipe.transform(value, body)).toBe(value);
  });

  it('passes a list where a list belongs', () => {
    const list = ['a'];
    for (const meta of [
      { type: 'body', metatype: Array },
      { type: 'body', metatype: Array, data: 'ids' },
      { type: 'query', metatype: SomeDto },
      { type: 'custom', metatype: SomeDto },
    ] as ArgumentMetadata[]) {
      expect(pipe.transform(list, meta)).toBe(list);
    }
  });
});
