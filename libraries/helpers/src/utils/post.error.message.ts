/**
 * Turns whatever a publish threw into a line a user can read.
 *
 * Errors cross the Temporal workflow→activity boundary as JSON, and
 * `Error.message` is inherited and non-enumerable — it does not survive
 * `JSON.stringify`. What does survive on an ActivityFailure is
 * `cause.failure.message`, so reading only `message` produced '' for every real
 * provider error. Storing the raw object instead is worse: kilobytes of nested
 * ProtoFailure including stack traces, and `Post.error` is rendered straight
 * into a tooltip on the calendar.
 */
export const extractPostErrorMessage = (err: any): string => {
  const raw =
    typeof err === 'string'
      ? err
      : err?.message ||
        err?.cause?.message ||
        err?.cause?.failure?.message ||
        err?.failure?.message ||
        '';

  return String(raw).replace(/\s+/g, ' ').trim().slice(0, 300);
};

/**
 * Display side of the same field. Rows written before the extractor above went
 * in hold a serialized failure object, which is unreadable and leaks internals
 * — fall back to the generic message for those.
 */
export const postErrorText = (error: any, fallback: string): string => {
  const text = typeof error === 'string' ? error.trim() : '';
  if (!text || text.startsWith('{') || text.startsWith('[')) {
    return fallback;
  }

  return text;
};

// What the post workflows store (markUnconfirmed) for a post that was sent
// but never confirmed. The workflow files are frozen, so these stay as they
// are written there.
export const UNCONFIRMED_POST_ERRORS = [
  'Could not confirm the post status',
  'Could not publish after several attempts',
  'A previous publish attempt was interrupted',
];

const NOT_CONFIRMED = "but we couldn't confirm it was published";

/**
 * What a post shows while its run publishes it again after a failure of our
 * own (post.activity changeState, workflows v1.0.8 and up): it is not done,
 * and the next attempt may already be putting it live.
 */
export const INTERNAL_FAILURE_RETRYING =
  'Something went wrong while sending this post, and we are trying again. Please do not post it again yourself.';

/**
 * How the lists, the composer and the API read one of those: the notice the
 * person was sent about it, naming the network and the channel.
 */
export const unconfirmedPostError = (
  what: 'post' | 'comment',
  network: string,
  account: string
) =>
  `Your ${what} was sent to ${network}, ${NOT_CONFIRMED}. Please check your ${account} account before posting again to avoid duplicates.`;

/**
 * A post the run stopped before sending it, because its channel needs
 * reconnecting, is turned off or was never finished connecting, as the public
 * API and the agent tools read it: a sentence naming the network and the
 * channel. The stored reasons are fixed strings that post.activity and the
 * workflows compare and the calendar translates (usePostErrorText), so they
 * stay as they are everywhere else. Undefined for any other error.
 */
export const stoppedPostReason = (
  error: any,
  network: string,
  channel: string
): string | undefined => {
  switch (postErrorText(error, '')) {
    case 'Refresh channel needed':
      return `We couldn't post to ${network} because your ${channel} channel needs to be reconnected.`;
    case 'Channel disabled':
      return `We couldn't post to ${network} because your ${channel} channel is disabled.`;
    case 'Channel setup not finished':
      return `We couldn't post to ${network} because connecting your ${channel} channel was never finished.`;
    default:
      return undefined;
  }
};

/**
 * The sentence every refusal that may have gone out anyway carries: the
 * network failed on its side after taking the request, and PostQueen did not
 * send it again (the providers' mapped "may be live" refusals and
 * SERVER_ERROR_MAY_BE_LIVE in social.abstract.ts). The post workflows hand the
 * notice activity only the failure's text, so this sentence is the signal.
 */
export const NOT_SENT_AGAIN =
  'PostQueen did not send it again, so it does not appear twice.';

/**
 * Whether a failed post may be out already, from its error as stored or as
 * read: posting it again could post it twice. A post that was sent but never
 * confirmed, or one the network failed while taking.
 */
export const isUnconfirmedPostError = (error: any): boolean => {
  const text = postErrorText(error, '');
  return (
    UNCONFIRMED_POST_ERRORS.includes(text) ||
    text.includes(NOT_CONFIRMED) ||
    text.includes(NOT_SENT_AGAIN)
  );
};
