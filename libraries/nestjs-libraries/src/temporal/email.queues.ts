// Resend allows 10 requests per second by default, for the whole team: every
// API key on it shares that, so the sign-in code and sign-up activation emails
// the backend sends directly (sendEmailSync, outside these queues) and the
// product news contact calls draw on the same budget as these queues.
// https://resend.com/docs/api-reference/rate-limit
// The limits are enforced by the Temporal server across every worker polling
// the queue; it splits a queue's rate over its partitions, so after an idle
// period a burst can briefly go above it. 1.5/s together is the pace the old
// `send_email` singleton kept (one send per ~700ms), chosen when Resend's
// limit was 2 per second. It stays: it is well inside the team limit, and
// sending faster is a decision of its own. A send Resend refuses with a 429
// rate limit is tried again by sendEmailSync; a used-up quota is not.
export const emailQueues = {
  // Password resets, notifications, billing, invites ('top')
  priority: { taskQueue: 'email', perSecond: 1 },
  // Digests, streak and welcome emails ('bottom')
  bulk: { taskQueue: 'email-bulk', perSecond: 0.5 },
};
