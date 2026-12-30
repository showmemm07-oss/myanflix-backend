import {
  ArgumentMetadata,
  BadRequestException,
  Injectable,
  PipeTransform,
} from '@nestjs/common';

export const LIST_BODY_MESSAGE = 'The request body must be an object';

/**
 * Refuses a list sent where a route reads the body as one object. The
 * ValidationPipe checks a DTO's fields only on an object, so `[]` went
 * through as a DTO with nothing in it, and the handler then failed with a
 * 500 (PUT /movies/:id and PUT /series/:id, 2026-12-30).
 *
 * A route that really wants a list declares it (`@Body() items: Dto[]`), and
 * a list inside the body (`@Body('ids')`) is not the body itself: both pass.
 */
@Injectable()
export class ObjectBodyPipe implements PipeTransform {
  transform(
    value: unknown,
    { type, metatype, data }: ArgumentMetadata,
  ): unknown {
    if (
      type === 'body' &&
      data === undefined &&
      metatype !== Array &&
      Array.isArray(value)
    ) {
      throw new BadRequestException(LIST_BODY_MESSAGE);
    }
    return value;
  }
}
