const { readNotificationContext, validateTag } = require('./context');

describe('validateTag', () => {
  test.each([
    ['  v1.2.3  ', 'v1.2.3'],
    ['   ', ''],
  ])('normalizes the tag %j', (input, expected) => {
    expect(validateTag(input)).toBe(expected);
  });

  test.each(['1.2.3', 'V1.2.3'])('requires a lowercase v prefix in %j', (input) => {
    expect(() => validateTag(input)).toThrow('tag must start with v.');
  });

  test('requires a string', () => {
    expect(() => validateTag(123)).toThrow('tag must be a string.');
  });
});

describe('readNotificationContext', () => {
  const context = {
    channel_id: 'C123',
    message_ts: '1234567890.123456',
    tracked_purposes: ['stage', 'prod'],
  };

  function setContext(input) {
    jest.replaceProperty(process, 'env', { ...process.env, INPUT_CONTEXT: JSON.stringify(input) });
  }

  afterEach(() => jest.restoreAllMocks());

  test('reads and trims the tag from the post context', () => {
    setContext({ ...context, tag: ' v1.2.3 ' });
    expect(readNotificationContext().tag).toBe('v1.2.3');
  });

  test('defaults an omitted context tag to an empty string', () => {
    setContext(context);
    expect(readNotificationContext().tag).toBe('');
  });

  test('rejects an invalid tag in the context', () => {
    setContext({ ...context, tag: '1.2.3' });
    expect(readNotificationContext).toThrow('tag must start with v.');
  });
});
