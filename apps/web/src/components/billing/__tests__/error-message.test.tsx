/**
 * Error text on the billing screens can be read in light and dark, on the background it stands on.
 */
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { ERROR_TEXT_CLASS, ErrorMessage } from '../error-message';

type Rgb = readonly [number, number, number];
type Mode = 'light' | 'dark';

const SRC = path.resolve(__dirname, '../../..');
const globals = readFileSync(path.join(SRC, 'app/globals.css'), 'utf8');
const palette = readFileSync(createRequire(__filename).resolve('tailwindcss/theme.css'), 'utf8');

const toLinear = (value: number) =>
  value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
const toSrgb = (value: number) => {
  const inside = Math.min(1, Math.max(0, value));
  return inside <= 0.0031308 ? inside * 12.92 : 1.055 * inside ** (1 / 2.4) - 0.055;
};

/** A colour of Tailwind, such as `red-700`, from its own list. */
function tailwind(name: string): Rgb {
  const [, light, chroma, hue] = new RegExp(
    String.raw`--color-${name}: oklch\(([\d.]+)% ([\d.]+) ([\d.]+)\)`
  ).exec(palette)!;
  const turn = (Number(hue) * Math.PI) / 180;
  const [l, a, b] = [
    Number(light) / 100,
    Number(chroma) * Math.cos(turn),
    Number(chroma) * Math.sin(turn),
  ];
  const long = (l + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const medium = (l - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const short = (l - 0.0894841775 * a - 1.291485548 * b) ** 3;
  return [
    toSrgb(4.0767416621 * long - 3.3077115913 * medium + 0.2309699292 * short),
    toSrgb(-1.2684380046 * long + 2.6097574011 * medium - 0.3413193965 * short),
    toSrgb(-0.0041960863 * long - 0.7034186147 * medium + 1.707614701 * short),
  ];
}

/** A colour of the page, such as `--card`, from globals.css. */
function page(name: string, mode: Mode): Rgb {
  const block = globals.slice(globals.indexOf(mode === 'dark' ? '  .dark {' : '  :root {'));
  const [, hue, saturation, lightness] = new RegExp(
    String.raw`--${name}: ([\d.]+) ([\d.]+)% ([\d.]+)%`
  ).exec(block)!;
  const light = Number(lightness) / 100;
  const spread = (Number(saturation) / 100) * Math.min(light, 1 - light);
  const channel = (offset: number) => {
    const turn = (offset + Number(hue) / 30) % 12;
    return light - spread * Math.max(-1, Math.min(turn - 3, 9 - turn, 1));
  };
  return [channel(0), channel(8), channel(4)];
}

const over = (top: Rgb, alpha: number, under: Rgb): Rgb => [
  top[0] * alpha + under[0] * (1 - alpha),
  top[1] * alpha + under[1] * (1 - alpha),
  top[2] * alpha + under[2] * (1 - alpha),
];
const luminance = (colour: Rgb) =>
  0.2126 * toLinear(colour[0]) + 0.7152 * toLinear(colour[1]) + 0.0722 * toLinear(colour[2]);
const contrast = (one: Rgb, other: Rgb) => {
  const [low = 0, high = 0] = [luminance(one), luminance(other)].sort((x, y) => x - y);
  return (high + 0.05) / (low + 0.05);
};

const [, lightRed = '', darkRed = ''] =
  /^text-(red-\d+) dark:text-(red-\d+)$/.exec(ERROR_TEXT_CLASS) ?? [];

describe.each<Mode>(['light', 'dark'])('error text in %s mode', (mode) => {
  const text = () => tailwind(mode === 'dark' ? darkRed : lightRed);

  it.each(['background', 'card', 'popover'])('can be read on %s, plain and in its box', (name) => {
    const plain = page(name, mode);
    const box = over(page('destructive', mode), 0.1, plain);
    expect(contrast(text(), plain)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(text(), box)).toBeGreaterThanOrEqual(4.5);
  });
});

describe('ErrorMessage', () => {
  it('is an alert in the readable colours', () => {
    render(<ErrorMessage>It was refused.</ErrorMessage>);
    const alert = screen.getByRole('alert');
    expect(alert).toHaveTextContent('It was refused.');
    expect(alert).toHaveClass(...ERROR_TEXT_CLASS.split(' '));
  });
});

describe('the billing screens', () => {
  it.each([
    'components/billing/cancel-flow.tsx',
    'components/billing/checkout-form.tsx',
    'components/billing/other-card.tsx',
    'components/billing/pause-subscription-modal.tsx',
    'components/billing/payment-methods.tsx',
    'components/billing/plan-change.tsx',
    'components/billing/plan-pause.tsx',
    'components/billing/subscription-manager.tsx',
    'components/billing/upgrade-flow.tsx',
    'components/onboarding/OnboardingWelcome.tsx',
    'app/billing/checkout/page.tsx',
  ])('%s has no text in the red that is made for areas', (file) => {
    const source = readFileSync(path.join(SRC, file), 'utf8');
    // `hover:` colours the bin of a card, which is an icon.
    expect(source.match(/(?<![\w:-])text-destructive(?!-)/g)).toBeNull();
  });
});
