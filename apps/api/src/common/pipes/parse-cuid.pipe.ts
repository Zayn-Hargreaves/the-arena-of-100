import { PipeTransform, Injectable, BadRequestException } from "@nestjs/common";

/**
 * Pipe to validate if a string is a valid CUID.
 */
@Injectable()
export class ParseCuidPipe implements PipeTransform<string, string> {
  // CUID v1 (25 chars, starts with 'c') and v2 (24–32 chars, starts with [a-z])
  private readonly cuidRegex = /^[a-z][a-z0-9]{23,31}$/;

  transform(value: string): string {
    if (!value || !this.cuidRegex.test(value)) {
      throw new BadRequestException("Invalid ID format. Expected CUID.");
    }
    return value;
  }
}
