import { Injectable, LoggerService } from '@nestjs/common';

export interface LogFields {
  [key: string]: unknown;
}

@Injectable()
export class AppLoggerService implements LoggerService {
  private readonly json = process.env.NODE_ENV === 'production';

  log(message: unknown, ...rest: unknown[]): void {
    this.emit('log', message, rest);
  }

  warn(message: unknown, ...rest: unknown[]): void {
    this.emit('warn', message, rest);
  }

  error(message: unknown, ...rest: unknown[]): void {
    this.emit('error', message, rest);
  }

  debug(message: unknown, ...rest: unknown[]): void {
    this.emit('debug', message, rest);
  }

  verbose(message: unknown, ...rest: unknown[]): void {
    this.emit('verbose', message, rest);
  }

  private emit(level: string, message: unknown, rest: unknown[]): void {
    const { context, stack, fields } = this.parseRest(rest);

    if (!this.json) {
      const prefix = context ? `[${context}] ` : '';
      const text = typeof message === 'string' ? message : JSON.stringify(message);
      const line = `${prefix}${text}`;
      if (stack) {
        console[level === 'log' ? 'log' : level === 'debug' || level === 'verbose' ? 'log' : level](line, stack);
      } else if (fields) {
        console[level === 'log' ? 'log' : level === 'debug' || level === 'verbose' ? 'log' : level](line, fields);
      } else {
        console[level === 'log' ? 'log' : level === 'debug' || level === 'verbose' ? 'log' : level](line);
      }
      return;
    }

    const entry: Record<string, unknown> = {
      level,
      message: typeof message === 'string' ? message : message instanceof Error ? message.message : message,
      timestamp: new Date().toISOString(),
    };
    if (context) entry.context = context;
    if (stack) entry.stack = stack;
    if (fields) Object.assign(entry, fields);

    const out = level === 'error' || level === 'warn' ? console.error : console.log;
    out(JSON.stringify(entry));
  }

  private parseRest(rest: unknown[]): { context?: string; stack?: string; fields?: LogFields } {
    let context: string | undefined;
    let stack: string | undefined;
    let fields: LogFields | undefined;

    for (let i = 0; i < rest.length; i++) {
      const value = rest[i];
      if (typeof value === 'string') {
        if (i === 0 && this.looksLikeStack(value)) {
          stack = value;
        } else {
          context = value;
        }
      } else if (value instanceof Error) {
        if (!stack && value.stack) stack = value.stack;
      } else if (value && typeof value === 'object') {
        fields = value as LogFields;
      }
    }

    return { context, stack, fields };
  }

  private looksLikeStack(value: string): boolean {
    return value.includes('\n    at ');
  }
}
