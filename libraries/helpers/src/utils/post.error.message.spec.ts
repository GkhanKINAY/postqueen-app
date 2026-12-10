import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  isUnconfirmedPostError,
  NOT_SENT_AGAIN,
  stoppedPostReason,
  UNCONFIRMED_POST_ERRORS,
  unconfirmedPostError,
} from './post.error.message.ts';

// A post that was sent but never confirmed may be live already. The composer
// asks its person to look before posting it again, and nothing else does.
describe('isUnconfirmedPostError', () => {
  it('knows every error the post workflows store for one', () => {
    assert.deepEqual(UNCONFIRMED_POST_ERRORS, [
      'Could not confirm the post status',
      'Could not publish after several attempts',
      'A previous publish attempt was interrupted',
    ]);
    for (const stored of UNCONFIRMED_POST_ERRORS) {
      assert.equal(isUnconfirmedPostError(stored), true, stored);
      assert.equal(isUnconfirmedPostError(`  ${stored} `), true, stored);
    }
  });

  it('knows the notice they are read as, for a post and a comment', () => {
    const post = unconfirmedPostError('post', 'Instagram', 'Bakery');
    assert.equal(
      post,
      "Your post was sent to Instagram, but we couldn't confirm it was published. Please check your Bakery account before posting again to avoid duplicates."
    );
    assert.equal(isUnconfirmedPostError(post), true);
    assert.equal(
      isUnconfirmedPostError(unconfirmedPostError('comment', 'X', 'Acme')),
      true
    );
  });

  // The network failed while taking the post, and it was not sent again.
  it('knows a refusal that may have gone out anyway', () => {
    assert.equal(
      isUnconfirmedPostError(
        `LinkedIn was unavailable while creating the post, and it may be live anyway. ${NOT_SENT_AGAIN} Check the profile or Page before posting again.`
      ),
      true
    );
  });

  it('leaves every other failure, and no error at all, alone', () => {
    for (const error of [
      'Refresh channel needed',
      'Channel disabled',
      'Subscription required',
      'The network refused the post.',
      'Could not confirm',
      '',
      null,
      undefined,
      { message: 'Could not confirm the post status' },
      '{"message":"Could not confirm the post status"}',
    ]) {
      assert.equal(isUnconfirmedPostError(error), false, String(error));
    }
  });
});

// The run stops a post before sending it when its channel cannot publish.
// The calendar translates the stored reason; the public API and the agent
// tools read it as a sentence (upstream bfad81eb8).
describe('stoppedPostReason', () => {
  it('names the network and the channel of a stopped post', () => {
    assert.equal(
      stoppedPostReason('Refresh channel needed', 'Instagram', 'Bakery'),
      "We couldn't post to Instagram because your Bakery channel needs to be reconnected."
    );
    assert.equal(
      stoppedPostReason(' Channel disabled ', 'LinkedIn Page', 'Acme'),
      "We couldn't post to LinkedIn Page because your Acme channel is disabled."
    );
    assert.equal(
      stoppedPostReason('Channel setup not finished', 'Facebook Page', 'Studio'),
      "We couldn't post to Facebook Page because connecting your Studio channel was never finished."
    );
  });

  it('leaves every other error to the reader', () => {
    for (const error of [
      'Subscription required',
      'Could not confirm the post status',
      'The network refused the post.',
      '{"message":"Refresh channel needed"}',
      '',
      null,
      undefined,
    ]) {
      assert.equal(stoppedPostReason(error, 'X', 'Acme'), undefined, String(error));
    }
  });
});
