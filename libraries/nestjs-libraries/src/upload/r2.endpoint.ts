/**
 * R2's S3 endpoint depends on whether the bucket was created with a
 * jurisdiction. A jurisdictional bucket — EU, for data residency under GDPR —
 * is reachable *only* through its own hostname; the account-wide endpoint
 * cannot see it at all, and the failure surfaces as a missing bucket rather
 * than anything that points at the endpoint being wrong.
 *
 * Jurisdiction is fixed when the bucket is created and cannot be changed
 * afterwards, so this has to match how the bucket was made.
 *
 * Left unset, this returns the account-wide endpoint — the behaviour every
 * existing install already has.
 */
export function r2Endpoint(accountId: string, jurisdiction?: string): string {
  const jur = (jurisdiction || '').trim().toLowerCase();
  return jur
    ? `https://${accountId}.${jur}.r2.cloudflarestorage.com`
    : `https://${accountId}.r2.cloudflarestorage.com`;
}

/**
 * Timeouts for a client that writes to R2: a write that hangs fails instead
 * of holding its request open for good. The socket timeout counts silence,
 * not the whole request, so a large video that keeps moving uploads for as
 * long as it takes; requestTimeout counts the whole request up to the answer,
 * the upload included, which is why a writer does not use it (r2.reader.ts
 * does, for reads). The connection timeout also counts the time a request
 * waits in the agent's queue for a free socket, so it is generous: several
 * uploads at once must not fail for waiting their turn.
 */
export const R2_WRITER_TIMEOUTS = {
  connectionTimeout: 20 * 1000,
  socketTimeout: 60 * 1000,
};
