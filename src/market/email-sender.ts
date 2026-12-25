import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

export interface EmailSender {
  send(to: string, subject: string, html: string): Promise<void>;
}

const RESEND_TIMEOUT_MS = 10_000;

@Injectable()
export class ResendEmailSender implements EmailSender {
  private readonly logger = new Logger(ResendEmailSender.name);

  constructor(private readonly config: ConfigService) {}

  async send(to: string, subject: string, html: string): Promise<void> {
    const apiKey = this.config.get<string>('resendApiKey');
    const from = this.config.get<string>('emailFrom') ?? 'no-reply@example.com';
    if (!apiKey) {
      this.logger.warn('Resend API key not configured; skipping email send');
      return;
    }

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), RESEND_TIMEOUT_MS);
    try {
      const res = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ from, to, subject, html }),
        signal: controller.signal,
      });
      if (!res.ok) {
        const body = await res.text();
        throw new Error(`resend email failed: ${res.status} ${body}`);
      }
    } catch (err) {
      if ((err as { name?: string })?.name === 'AbortError') {
        this.logger.warn(`Resend request timed out after ${RESEND_TIMEOUT_MS}ms`);
        throw new Error('resend email failed: timeout');
      }
      throw err;
    } finally {
      clearTimeout(timeout);
    }
  }
}
