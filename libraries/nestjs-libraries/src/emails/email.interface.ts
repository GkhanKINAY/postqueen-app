/** Parts of an email beyond the HTML body. */
export interface EmailExtras {
  /** The plain-text part. Mailboxes trust an email more when it has one. */
  text?: string;
  /** Extra headers, e.g. List-Unsubscribe. */
  headers?: Record<string, string>;
  /**
   * The same key on a retry makes a provider that supports it (Resend)
   * answer with the first send instead of sending again. Others ignore it.
   */
  idempotencyKey?: string;
}

export interface EmailInterface {
  name: string;
  validateEnvKeys: string[];
  /**
   * A refusal only PostQueen can fix, such as its own sending quota with the
   * provider running out: the warning for the alerts channel in Slack, or
   * nothing. Asked with the `error` of a send the provider refused; the same
   * warning goes out at most once an hour.
   */
  ownerAlert?(error: { name?: string }): string | undefined;
  sendEmail(
    to: string,
    subject: string,
    html: string,
    emailFromName: string,
    emailFromAddress: string,
    replyTo?: string,
    extras?: EmailExtras,
  ): Promise<any>;
}
