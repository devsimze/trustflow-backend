import {
  fitPushPayload,
  isPayloadTooLarge,
  PUSH_PAYLOAD_LIMIT_BYTES,
  PushPayload,
} from './push-payload';

function payload(title: string, body: string): PushPayload {
  return {
    to: '/topics/user_GADDR',
    notification: { title, body, icon: '/icon.png', click_action: 'https://trustflow.xyz/gigs/1' },
    data: { type: 'milestone', url: 'https://trustflow.xyz/gigs/1' },
  };
}
const size = (p: PushPayload) => Buffer.byteLength(JSON.stringify(p));

describe('fitPushPayload (#1107)', () => {
  it('leaves a payload within the limit unchanged', () => {
    const p = payload('Title', 'Body');
    expect(fitPushPayload(p)).toBe(p);
  });

  it.each([
    ['ASCII', 'a'],
    ['multi-byte text', 'é漢'],
    ['emoji', '🎉'],
    ['characters JSON escapes', '"\n\\\u0001'],
  ])('fits %s, using nearly all of the limit', (_name, unit) => {
    const fitted = fitPushPayload(payload('Title', unit.repeat(5000)));
    expect(size(fitted)).toBeLessThanOrEqual(PUSH_PAYLOAD_LIMIT_BYTES);
    expect(size(fitted)).toBeGreaterThan(PUSH_PAYLOAD_LIMIT_BYTES - 20);
  });

  it('never cuts an emoji in half', () => {
    const { body } = fitPushPayload(payload('Title', '🎉'.repeat(5000))).notification;
    expect(body).toMatch(/^(?:🎉)+… Open the app to view full details\.$/u);
  });

  it('also shortens an oversized title', () => {
    const fitted = fitPushPayload(payload('t'.repeat(5000), 'Short body'));
    expect(size(fitted)).toBeLessThanOrEqual(PUSH_PAYLOAD_LIMIT_BYTES);
    expect(fitted.notification.title).toMatch(/^t+…$/);
    expect(fitted.notification.body).toBe('Short body');
  });
});

describe('isPayloadTooLarge', () => {
  it.each([
    ['HTTP 413: FCM API returned: ', true],
    ['HTTP 400: FCM API returned: payload too large', true],
    ['FCM API rejected the message: MessageTooBig', true],
    ['HTTP 400: FCM API returned: invalid token', false],
    ['ECONNRESET', false],
  ])('%s → %s', (message, expected) => {
    expect(isPayloadTooLarge(new Error(message))).toBe(expected);
  });
});
