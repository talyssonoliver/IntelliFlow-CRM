/**
 * @vitest-environment jsdom
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { act, render, renderHook, screen, waitFor } from '@testing-library/react';
import type { StripeElementStyle } from '@stripe/stripe-js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mounted = vi.hoisted(() => vi.fn());
vi.mock('@stripe/react-stripe-js', async () => {
  const { useEffect } = await import('react');
  const Field = ({ options }: Readonly<{ options: { style: StripeElementStyle } }>) => {
    useEffect(() => mounted(), []);
    return <i data-testid="field" data-style={JSON.stringify(options.style)} />;
  };
  return {
    CardNumberElement: Field,
    CardExpiryElement: Field,
    CardCvcElement: Field,
    Elements: ({ children }: Readonly<{ children: React.ReactNode }>) => children,
    useStripe: () => null,
    useElements: () => null,
  };
});
vi.mock('@/lib/trpc', () => ({
  trpc: {
    billing: { createCheckoutSubscription: { useMutation: () => ({ mutateAsync: vi.fn() }) } },
  },
}));
vi.mock('@/lib/auth/AuthContext', () => ({ useAuth: () => ({}) }));

import { AddCardForm } from '@/components/billing/payment-methods';
import { CheckoutForm } from '@/components/billing/checkout-form';
import { CARD_FORM_INPUT_CLASS, useCardFieldStyle } from '../card-field-style';

const css = readFileSync(resolve(__dirname, '../../../app/globals.css'), 'utf8');
const NAMES = ['--background', '--foreground', '--muted-foreground', '--destructive'];
const COLOURS = {
  light: css.slice(css.indexOf('  :root {'), css.indexOf('  .dark {')),
  dark: css.slice(css.indexOf('  .dark {')),
};
type Mode = keyof typeof COLOURS;
const root = document.documentElement;

/** The page's own colours of that mode, as they stand in globals.css. */
function setMode(mode: Mode) {
  for (const name of NAMES) {
    const value = new RegExp(`${name}: ([^;]+);`).exec(COLOURS[mode])?.[1];
    if (!value) throw new Error(`${name} is not in globals.css`);
    root.style.setProperty(name, value);
  }
  root.classList.toggle('dark', mode === 'dark');
}
const PLAIN = /^#[0-9a-f]{6}$/;
/** WCAG 2, counted here again from what Stripe is given. */
function luminance(hex: string | undefined): number {
  if (!hex || !PLAIN.test(hex)) throw new Error(`${hex} is not a plain colour`);
  const [red = 0, green = 0, blue = 0] = [1, 3, 5].map((at) => {
    const value = Number.parseInt(hex.slice(at, at + 2), 16) / 255;
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
}
/** The background of the page in globals.css: `0 0% 96.5%`, and `215 47% 11%` in the dark. */
const BACKGROUND = { light: '#f6f6f6', dark: '#0f1b29' };
const contrast = (colour: string | undefined, mode: Mode) => {
  const [low = 0, high = 0] = [luminance(colour), luminance(BACKGROUND[mode])].sort(
    (one, other) => one - other
  );
  return (high + 0.05) / (low + 0.05);
};
/** Every colour that goes to Stripe. */
const coloursOf = ({ base, invalid }: StripeElementStyle) => [
  base?.color,
  base?.['::placeholder']?.color,
  invalid?.color,
];
beforeEach(() => mounted.mockClear());
afterEach(() => {
  root.removeAttribute('style');
  root.removeAttribute('class');
  vi.unstubAllGlobals();
});

describe.each<Mode>(['light', 'dark'])('the card fields in %s mode', (mode) => {
  const readable = (style: StripeElementStyle) => {
    // Stripe draws no field at all when a colour has a sign like % in it.
    for (const colour of coloursOf(style)) expect(colour).toMatch(PLAIN);
    const [text, example, error] = coloursOf(style).map((colour) => contrast(colour, mode));
    expect(text).toBeGreaterThan(10);
    expect(example).toBeGreaterThanOrEqual(4.5);
    expect(error).toBeGreaterThanOrEqual(4.5);
    // An example looks like one, and not like something that was typed.
    expect(Number(text) / Number(example)).toBeGreaterThan(2);
  };

  it('get the colours of the page, as plain hex', () => {
    setMode(mode);
    const style = renderHook(useCardFieldStyle).result.current;
    readable(style);
    expect(style.base?.color).toBe({ light: '#1f2937', dark: '#f8fafc' }[mode]);
  });

  it.each([
    '',
    'red',
    '215deg 28% 17%',
    'var(--other)',
    '215 28 17',
    '1.2.3 4% 5%',
    '400 300% 200%',
  ])('stay plain and readable when the page has "%s" for a colour', (broken) => {
    setMode(mode);
    for (const name of NAMES) root.style.setProperty(name, broken);
    readable(renderHook(useCardFieldStyle).result.current);
  });
});
describe('the size of the text', () => {
  it.each([
    [true, '14px'],
    [false, '16px'],
  ])('with room and a mouse: %s, is %s', (matches, size) => {
    vi.stubGlobal('matchMedia', () => ({
      ...{ matches, addEventListener: vi.fn(), removeEventListener: vi.fn() },
    }));
    expect(renderHook(useCardFieldStyle).result.current.base?.fontSize).toBe(size);
  });
});

describe.each([
  [
    'Add Payment Method and the form for another card',
    <AddCardForm
      key="1"
      onSuccess={vi.fn()}
      onClose={vi.fn()}
      isAdding={false}
      setIsAdding={vi.fn()}
    />,
  ],
  [
    'Checkout',
    <CheckoutForm
      {...{ key: '2', planId: 'professional', planName: 'Professional', billingCycle: 'monthly' }}
      priceMonthly={7_900}
      priceAnnual={79_000}
    />,
  ],
])('%s', (_name, form) => {
  const colours = () =>
    screen.getAllByTestId('field').map((field) => {
      const style: StripeElementStyle = JSON.parse(field.dataset.style ?? '{}');
      return style.base?.color;
    });

  it('follows the page from light to dark in the same fields, so nothing typed is lost', async () => {
    setMode('light');
    render(form);
    const light = colours();
    expect(light).toHaveLength(3);
    act(() => setMode('dark'));
    await waitFor(() => expect(colours()).not.toContain(light[0]));
    expect(new Set(colours()).size).toBe(1);
    expect(contrast(colours()[0], 'dark')).toBeGreaterThan(10);
    expect(mounted).toHaveBeenCalledTimes(3);
  });

  it('leaves the fields their full width, and does not make an iPhone zoom in', () => {
    render(form);
    for (const field of screen.getAllByTestId('field')) {
      expect(field.parentElement).not.toHaveClass('flex');
    }
    for (const input of screen.getAllByRole('textbox')) {
      expect(input).toHaveClass(...CARD_FORM_INPUT_CLASS.split(' '));
      expect(input).not.toHaveClass('text-sm');
    }
  });
});
