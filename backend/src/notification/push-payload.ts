/**
 * FCM rejects topic messages over 2048 bytes (4096 for a single device token), and every push
 * here goes to a `/topics/user_<address>` topic.
 */
export const PUSH_PAYLOAD_LIMIT_BYTES = 2048;

const MAX_TITLE_BYTES = 256;
const TRUNCATION_SUFFIX = '… Open the app to view full details.';

export interface PushPayload {
  to: string;
  notification: { title: string; body: string; icon: string; click_action: string };
  data: Record<string, string>;
}

/** Longest prefix of `text` that fits in `maxBytes` of UTF-8 without splitting a character. */
function takeBytes(text: string, maxBytes: number, sizeOf: (char: string) => number): string {
  let used = 0;
  let end = 0;
  for (const char of text) {
    used += sizeOf(char);
    if (used > maxBytes) break;
    end += char.length;
  }
  return text.slice(0, end);
}

/** Size once JSON-encoded, where quotes, newlines and control characters grow. */
const jsonBytes = (text: string) => Buffer.byteLength(JSON.stringify(text)) - 2;

function truncate(text: string, maxBytes: number, suffix: string): string {
  if (jsonBytes(text) <= maxBytes) return text;
  const room = maxBytes - jsonBytes(suffix);
  return room > 0 ? takeBytes(text, room, jsonBytes).trimEnd() + suffix : '';
}

/**
 * Shortens the title and body so the serialized payload fits in `limitBytes` (#1107). A cut
 * body says so and points to the app, where `click_action` opens the full details.
 */
export function fitPushPayload(
  payload: PushPayload,
  limitBytes: number = PUSH_PAYLOAD_LIMIT_BYTES,
): PushPayload {
  if (Buffer.byteLength(JSON.stringify(payload)) <= limitBytes) return payload;

  const title = truncate(payload.notification.title, MAX_TITLE_BYTES, '…');
  const withBody = (body: string): PushPayload => ({
    ...payload,
    notification: { ...payload.notification, title, body },
  });
  const overhead = Buffer.byteLength(JSON.stringify(withBody('')));
  return withBody(truncate(payload.notification.body, limitBytes - overhead, TRUNCATION_SUFFIX));
}

/** Whether a provider error means the payload was over its size limit. */
export function isPayloadTooLarge(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /^HTTP 413\b|MessageTooBig|payload too large|message is too big/i.test(message);
}
