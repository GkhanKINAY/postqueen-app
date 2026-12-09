import { Injectable } from '@nestjs/common';
import { EmailInterface } from '@gitroom/nestjs-libraries/emails/email.interface';
import { ResendProvider } from '@gitroom/nestjs-libraries/emails/resend.provider';
import { EmptyProvider } from '@gitroom/nestjs-libraries/emails/empty.provider';
import { NodeMailerProvider } from '@gitroom/nestjs-libraries/emails/node.mailer.provider';
import { SesProvider } from '@gitroom/nestjs-libraries/emails/ses.provider';
import { TemporalService } from 'nestjs-temporal-core';
import { timer } from '@gitroom/helpers/utils/timer';
import { createHash, randomUUID } from 'crypto';
import { isBillingEnabled } from '@gitroom/helpers/utils/billing.enabled';
import {
  EmailContent,
  EmailStream,
  emailUnsubscribeKind,
  readEmailContent,
} from '@gitroom/nestjs-libraries/emails/email.content';
import { AuthService } from '@gitroom/helpers/auth/auth.service';
import {
  EmailEnv,
  renderEmail,
  renderLegacyEmail,
} from '@gitroom/nestjs-libraries/emails/email.layout';
import { OpsAlertService } from '@gitroom/nestjs-libraries/track/ops.alert.service';

@Injectable()
export class EmailService {
  emailService: EmailInterface;
  constructor(
    private _temporalService: TemporalService,
    private _opsAlertService: OpsAlertService
  ) {
    this.emailService = this.selectProvider(process.env.EMAIL_PROVIDER!);
    console.log('Email service provider:', this.emailService.name);
    for (const key of this.emailService.validateEnvKeys) {
      if (!process.env[key]) {
        console.error(`Missing environment variable: ${key}`);
      }
    }
  }

  /**
   * Whether this installation can actually deliver mail.
   *
   * The from-address half matters as much as the provider. `sendEmail` below
   * returns early when `EMAIL_FROM_ADDRESS` or `EMAIL_FROM_NAME` is missing, and
   * both ship commented out in `.env.example` — so a provider set without them
   * looked configured to every caller while delivering nothing. With
   * activation required (the default) that combination writes accounts
   * `activated: false`, never sends the link, and answers `{success: true}` to
   * every resend request: a permanent lockout with no error anywhere. Same
   * shape locks out passwordless login when it is the only sign-in method.
   */
  hasProvider() {
    return (
      !(this.emailService instanceof EmptyProvider) &&
      !!process.env.EMAIL_FROM_ADDRESS &&
      !!process.env.EMAIL_FROM_NAME
    );
  }

  /**
   * Notifications go out from their own address when one is set, so a
   * mailbox that learns to file publishing updates away never learns it about
   * sign-in codes. Replies still reach the support inbox.
   */
  private sender(stream: EmailStream) {
    const account = process.env.EMAIL_FROM_ADDRESS!;
    const notifications = process.env.EMAIL_NOTIFICATIONS_FROM_ADDRESS;
    if (stream === 'notifications' && notifications) {
      return { from: notifications, replyTo: account };
    }
    return { from: account, replyTo: undefined };
  }

  /**
   * One-click unsubscribe for the emails a person can turn off in Settings:
   * the page the footer links to, and the List-Unsubscribe headers mailboxes
   * act on (RFC 8058), so people switch these off instead of reporting them
   * as spam. The token names the address and what to switch off.
   */
  private unsubscribe(to: string, content: EmailContent) {
    const kind = emailUnsubscribeKind(content.footer);
    if (!kind || !process.env.FRONTEND_URL) {
      return undefined;
    }
    const token = encodeURIComponent(
      AuthService.signJWT({ email: to, purpose: 'email_off', kind })
    );
    const backend = process.env.NEXT_PUBLIC_BACKEND_URL;
    return {
      page: `${process.env.FRONTEND_URL}/unsubscribe?token=${token}`,
      headers: backend?.startsWith('https://')
        ? {
            'List-Unsubscribe': `<${backend}/public/emails/unsubscribe?token=${token}>`,
            'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
          }
        : undefined,
    };
  }

  /**
   * Links and company details in every footer. Hosted PostQueen falls back to
   * its own site, the way the app's legal and support links do; a self-hosted
   * install shows only what it configures.
   */
  private layoutEnv(): EmailEnv {
    const hosted = isBillingEnabled();
    return {
      frontendUrl: process.env.FRONTEND_URL || '',
      fromName: process.env.EMAIL_FROM_NAME || 'PostQueen',
      supportEmail: process.env.SUPPORT_EMAIL || process.env.EMAIL_FROM_ADDRESS,
      legalUrl:
        process.env.LEGAL_URL || (hosted ? 'https://postqueen.ai' : undefined),
      helpUrl: hosted ? 'https://docs.postqueen.ai' : undefined,
      postalAddress: process.env.EMAIL_POSTAL_ADDRESS,
    };
  }

  selectProvider(provider: string) {
    switch (provider) {
      case 'resend':
        return new ResendProvider();
      case 'nodemailer':
        return new NodeMailerProvider();
      case 'ses':
        return new SesProvider();
      default:
        return new EmptyProvider();
    }
  }

  async sendEmail(
    to: string,
    subject: string,
    html: string,
    addTo: 'top' | 'bottom',
    replyTo?: string
  ) {
    // The old singleton dropped these when they reached its queue.
    if (!to || !subject) {
      return;
    }

    // One execution per email: the rate limit lives on the email task
    // queues, so nothing waits behind one shared workflow.
    return this._temporalService.client
      .getRawClient()
      ?.workflow.start('sendSingleEmailWorkflowV1', {
        taskQueue: 'main',
        workflowId: `send_email_${randomUUID()}`,
        args: [{ to, subject, html, replyTo, addTo }],
      });
  }

  async sendEmailSync(
    to: string,
    subject: string,
    html: string,
    replyTo?: string
  ) {
    const result = await this.deliverEmail(to, subject, html, replyTo);
    if ('error' in result) {
      console.log(`Email to ${to} failed after 3 attempts:`, result.error);
    }
  }

  /**
   * sendEmailSync, answering whether the provider accepted the email.
   * `refused`: the provider answered with an error (Resend refusing an
   * address), which sending again will not change. `error`: every attempt
   * threw; sendEmailSync logs it with the address, this leaves that to the
   * caller, which can log an id instead. The provider's answer is still logged
   * on each send, as it always was (with Resend, an email id).
   * `idempotencyKey`: see EmailExtras. Without one, this call makes its own,
   * so with Resend its three attempts are one email: an attempt that throws
   * after Resend accepted it (a dropped connection) is not sent twice.
   */
  async deliverEmail(
    to: string,
    subject: string,
    html: string,
    replyTo?: string,
    options?: { idempotencyKey?: string }
  ): Promise<{ accepted: boolean; refused?: boolean; error?: unknown }> {
    if (to.indexOf('@') === -1) {
      return { accepted: false };
    }

    if (!process.env.EMAIL_FROM_ADDRESS || !process.env.EMAIL_FROM_NAME) {
      console.log(
        'Email sender information not found in environment variables'
      );
      return { accepted: false };
    }

    const content = readEmailContent(html);
    const env = this.layoutEnv();
    const unsubscribe = content && this.unsubscribe(to, content);
    const rendered = content
      ? renderEmail(env, subject, content, unsubscribe?.page)
      : renderLegacyEmail(env, subject, html);
    const sender = this.sender(content?.stream || 'account');
    const idempotencyKey = options?.idempotencyKey || randomUUID();

    let lastErr: unknown;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const sends = await this.emailService.sendEmail(
          to,
          subject,
          rendered.html,
          process.env.EMAIL_FROM_NAME,
          sender.from,
          replyTo || sender.replyTo,
          {
            text: rendered.text,
            headers: unsubscribe?.headers,
            idempotencyKey,
          }
        );
        console.log(sends);
        if (sends?.error) {
          await this.alertOwner(sends.error);
          return { accepted: false, refused: true };
        }
        return { accepted: !(this.emailService instanceof EmptyProvider) };
      } catch (err) {
        lastErr = err;
        console.log(`Email attempt ${attempt + 1}/3 failed:`, err);
        if (attempt < 2) {
          await timer(700);
        }
      }
    }
    return { accepted: false, error: lastErr };
  }

  // A refusal only PostQueen can fix (the provider's ownerAlert, such as its
  // sending quota running out): the alerts channel hears of it, the same
  // warning at most once an hour. Never fails the send it reports.
  private async alertOwner(error: { name?: string }) {
    const alert = this.emailService.ownerAlert?.(error);
    if (!alert) {
      return;
    }
    await this._opsAlertService
      .alertOnce(
        `owner:email-${this.emailService.name}:${createHash('sha256').update(alert).digest('hex').slice(0, 16)}`,
        60 * 60,
        alert
      )
      .catch(() => false);
  }
}
