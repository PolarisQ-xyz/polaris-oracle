import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { isProduction } from '../config/configuration';

const SEND_TIMEOUT_MS = 10_000;

/** The provider never answered, so the email may or may not be on its way. Any other error from `send` means it isn't. */
export class EmailDeliveryUnknownError extends Error {}

export interface EmailSender {
  send(to: string, subject: string, textBody: string): Promise<void>;
}

/** DI token for the active `EmailSender` implementation — see `market.module.ts` for which one is bound, chosen by `EMAIL_PROVIDER`. */
export const EMAIL_SENDER = Symbol('EMAIL_SENDER');

/**
 * Local development sender — no real delivery, just logs the code where the
 * person testing can read it. Refuses to run in production.
 */
@Injectable()
export class ConsoleEmailSender implements EmailSender {
  private readonly logger = new Logger('EmailSender(console)');

  async send(to: string, subject: string, textBody: string): Promise<void> {
    // The body holds a live login code. `emailLoginEnabled` already keeps
    // requests from getting here in production; this is the backstop.
    if (isProduction()) throw new Error('no email provider is configured');
    this.logger.log(`Would send to ${to} — "${subject}"\n${textBody}`);
  }
}

/**
 * Real delivery via Resend's HTTP API (https://resend.com) — chosen over a
 * full SDK dependency since the entire integration is one POST. Needs
 * `RESEND_API_KEY` and a verified sending domain in a real deployment;
 * until then this class exists but is never selected (see
 * `EMAIL_SENDER_PROVIDER` in `market.module.ts`).
 */
@Injectable()
export class ResendEmailSender implements EmailSender {
  private readonly logger = new Logger('EmailSender(resend)');

  constructor(private readonly config: ConfigService) {}

  async send(to: string, subject: string, textBody: string): Promise<void> {
    const apiKey = this.config.get<string>('resendApiKey');
    const from = this.config.get<string>('emailFrom')!;
    if (!apiKey) {
      throw new Error('RESEND_API_KEY is required when EMAIL_PROVIDER=resend');
    }
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from, to, subject, text: textBody }),
      signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
    }).catch((err: Error) => {
      throw new EmailDeliveryUnknownError(`no answer from Resend: ${err.message}`);
    });
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      this.logger.error(`Resend send failed: ${res.status} ${body}`);
      throw new Error(`email delivery failed (${res.status})`);
    }
  }
}
