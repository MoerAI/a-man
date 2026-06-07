/**
 * Static, versioned ChatGPT DOM fixtures for the best-effort scrape collector.
 *
 * These intentionally mimic only the *shape* of the chatgpt.com limit banner DOM
 * — NOT the full page. The collector is a disallowed-tier fallback, so we test it
 * against a small set of fixtures rather than gold-plating every DOM variant.
 *
 * A fixture name suffix (`_V1`) marks the DOM revision it models; when ChatGPT
 * changes the DOM, add a new `_V2` fixture rather than mutating an existing one,
 * so the graceful-degradation path stays covered.
 */

/**
 * V1: explicit "limit reached" banner with a clock-style reset time.
 * Models the most common ChatGPT Plus cap notification.
 */
export const LIMIT_REACHED_V1 = `
<!doctype html>
<html lang="en">
  <head><title>ChatGPT</title></head>
  <body>
    <main>
      <div class="conversation">
        <article data-message-author-role="user"><div>How do I center a div?</div></article>
        <article data-message-author-role="assistant"><div>Use flexbox.</div></article>
      </div>
      <div class="composer">
        <div role="alert" class="limit-banner">
          You&#39;ve reached your GPT-5 limit. Your limit resets 3:00 PM.
        </div>
      </div>
    </main>
  </body>
</html>
`;

/**
 * V1: an explicit usage percentage in the banner text.
 * Models the "you've used N% of your limit" variant.
 */
export const PERCENT_USAGE_V1 = `
<!doctype html>
<html lang="en">
  <body>
    <div role="alert" class="usage-banner">
      You&#39;ve used 80% of your GPT-5 limit for this 5 hour window.
    </div>
  </body>
</html>
`;

/**
 * V1: a "usage cap" banner with a relative reset hint ("in 45 minutes").
 */
export const RELATIVE_RESET_V1 = `
<!doctype html>
<html lang="en">
  <body>
    <div class="notice">
      You&#39;ve hit the current usage cap for GPT-5. Try again in 45 minutes.
    </div>
  </body>
</html>
`;

/**
 * V1: a normal, fully-functional chat page with NO limit banner.
 * Models the "unknown / unchanged DOM" path the collector must degrade on.
 */
export const NO_BANNER_V1 = `
<!doctype html>
<html lang="en">
  <body>
    <main>
      <div class="conversation">
        <article data-message-author-role="user"><div>What is the capital of France?</div></article>
        <article data-message-author-role="assistant"><div>Paris.</div></article>
      </div>
      <form class="composer"><textarea placeholder="Message ChatGPT"></textarea></form>
    </main>
  </body>
</html>
`;

/**
 * V1: a banner whose phrasing the collector does not recognize.
 * Models a DOM/copy change that should degrade gracefully (isStale), not throw.
 */
export const UNKNOWN_BANNER_V1 = `
<!doctype html>
<html lang="en">
  <body>
    <div role="alert" class="banner">
      Heads up: a brand new completely reworded notice with no known signal here.
    </div>
  </body>
</html>
`;

/**
 * Sentinel string embedded ONLY in message content. Used to prove the collector
 * never copies conversation text into its emitted metric.
 */
export const MESSAGE_CONTENT_SENTINEL = 'TOP_SECRET_PRIVATE_MESSAGE_BODY_XYZZY';

/**
 * V1: a limit banner alongside private message content carrying a sentinel.
 */
export const MESSAGE_CONTENT_V1 = `
<!doctype html>
<html lang="en">
  <body>
    <main>
      <div class="conversation">
        <article data-message-author-role="user"><div>${MESSAGE_CONTENT_SENTINEL}</div></article>
        <article data-message-author-role="assistant"><div>Here is a reply ${MESSAGE_CONTENT_SENTINEL}</div></article>
      </div>
      <div role="alert" class="limit-banner">
        You&#39;ve reached your GPT-5 limit. Your limit resets 3:00 PM.
      </div>
    </main>
  </body>
</html>
`;

/**
 * Secret-shaped strings embedded in the DOM (a cookie/token that a naive scraper
 * might capture). Used to prove the collector never leaks raw secrets/DOM.
 */
export const LEAKED_TOKEN_SENTINEL = 'sk-ant-LEAKED0000000000000000';
export const LEAKED_JWT_SENTINEL = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.LEAKED';

/**
 * V1: a limit banner on a page that also contains secret-shaped strings in a
 * hidden element + script. The collector must still emit only the derived number.
 */
export const DOM_WITH_SECRET_V1 = `
<!doctype html>
<html lang="en">
  <body>
    <div class="hidden" aria-hidden="true">
      session token: ${LEAKED_TOKEN_SENTINEL} bearer ${LEAKED_JWT_SENTINEL}
    </div>
    <div role="alert" class="limit-banner">
      You&#39;ve reached your GPT-5 limit. Your limit resets 3:00 PM.
    </div>
    <script>window.__token = "${LEAKED_TOKEN_SENTINEL}";</script>
  </body>
</html>
`;
