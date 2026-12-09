import { Resend } from 'resend';
import {
  EmailExtras,
  EmailInterface,
} from '@gitroom/nestjs-libraries/emails/email.interface';

const resend = new Resend(process.env.RESEND_API_KEY || 're_132');

export class ResendProvider implements EmailInterface {
  name = 'resend';
  validateEnvKeys = ['RESEND_API_KEY'];
  async sendEmail(
    to: string,
    subject: string,
    html: string,
    emailFromName: string,
    emailFromAddress: string,
    replyTo?: string,
    extras?: EmailExtras,
  ) {
    const sends = await resend.emails.send(
      {
        from: `${emailFromName} <${emailFromAddress}>`,
        to,
        subject,
        html,
        ...(extras?.text && { text: extras.text }),
        ...(extras?.headers && { headers: extras.headers }),
        // `replyTo`, not the API's `reply_to`: the SDK builds the request body
        // from its own camelCase fields and drops any other key without an
        // error, so a `reply_to` here never reached Resend.
        // https://resend.com/docs/api-reference/emails/send-email
        ...(replyTo && { replyTo }),
      },
      extras?.idempotencyKey
        ? { idempotencyKey: extras.idempotencyKey }
        : undefined,
    );

    // The SDK returns API errors (like a 429 rate limit) instead of throwing.
    // Throw on the ones a retry can fix (a rate limit, 5xx, no response), so
    // sendEmailSync tries again. Any other 4xx (an invalid address or key)
    // fails the same way every time: log it once and give up. So does a
    // used-up quota, although Resend answers it with a 429 too (see
    // ownerAlert). One 409 is retryable: concurrent_idempotent_requests means
    // the first send with this idempotency key is still in progress, and
    // asking again later answers with that send instead of sending another.
    // https://resend.com/docs/api-reference/errors
    if (sends.error) {
      const { name, message, statusCode } = sends.error;
      const retryable =
        !statusCode ||
        statusCode >= 500 ||
        (statusCode === 429 && !this.ownerAlert(sends.error)) ||
        name === 'concurrent_idempotent_requests';
      if (!retryable) {
        console.error(`[email] Resend refused the email: ${name}: ${message}`);
        return sends;
      }
      throw new Error(`${name}: ${message}`);
    }

    return sends;
  }

  // The account's own quotas: every email is refused until the day (UTC) or
  // the month turns, or the plan changes, so trying again only repeats it.
  // https://resend.com/docs/api-reference/rate-limit
  ownerAlert(error: { name?: string }) {
    if (error?.name === 'daily_quota_exceeded') {
      return "Resend refused an email because PostQueen's daily sending quota is used up. Every email fails until it resets at midnight UTC, or the plan is upgraded at https://resend.com.";
    }
    if (error?.name === 'monthly_quota_exceeded') {
      return "Resend refused an email because PostQueen's monthly sending quota is used up. Every email fails until the plan is upgraded or pay-as-you-go is on at https://resend.com.";
    }
    return undefined;
  }
}
