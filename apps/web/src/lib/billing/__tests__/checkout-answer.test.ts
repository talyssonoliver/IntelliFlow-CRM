import { describe, expect, it } from 'vitest';
import { PAYMENT_UNCONFIRMED_MESSAGE } from '@intelliflow/validators';
import { checkoutAnswer } from '../checkout-answer';

describe('checkoutAnswer', () => {
  it('hands over what the server answered', async () => {
    await expect(checkoutAnswer(Promise.resolve('sub_1'))).resolves.toBe('sub_1');
  });

  it('hands over the refusal of the server as it is', async () => {
    const refusal = Object.assign(new Error('Your card was not charged.'), {
      data: { code: 'BAD_REQUEST' },
    });
    await expect(checkoutAnswer(Promise.reject(refusal))).rejects.toBe(refusal);
  });

  it.each([
    ['a lost connection', new Error('Failed to fetch')],
    [
      'an answer that is not of our server',
      Object.assign(new Error('<html>'), { data: undefined }),
    ],
    ['anything else', 'aborted'],
  ])('says the payment is not confirmed after %s', async (_case, problem) => {
    await expect(checkoutAnswer(Promise.reject(problem))).rejects.toMatchObject({
      message: PAYMENT_UNCONFIRMED_MESSAGE,
      cause: problem,
    });
  });
});
