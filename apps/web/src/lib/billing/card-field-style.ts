import { useMemo, useSyncExternalStore } from 'react';
import type { StripeElementStyle } from '@stripe/stripe-js';

/**
 * How the card number, expiry and CVC look. Stripe draws them in frames of its own, where the
 * variables of our stylesheet do not exist: it has to be given plain values, and new ones when the
 * page goes from light to dark. An update of the style keeps what was typed.
 */

type Hsl = readonly [hue: number, saturation: number, lightness: number];

/** From here on 14px. An iPhone zooms into every field with less than 16px. */
const ROOMY = '(min-width: 640px) and (pointer: fine)';

/** The text size of our own fields in the same form, by the same rule. */
export const CARD_FORM_INPUT_CLASS = 'text-base sm:pointer-fine:text-sm';

/** The box around a field. No flex: it would make Stripe's frame one pixel wide. */
export const CARD_FIELD_BOX_CLASS =
  'block h-10 w-full rounded-md border border-input bg-background px-3 py-2.5';

/** Used when a colour of the page is missing or cannot be read. They are those of globals.css. */
const SAFE = {
  light: { background: [0, 0, 96.5], text: [215, 28, 17], example: [215, 16, 43] },
  dark: { background: [215, 47, 11], text: [210, 40, 98], example: [215, 20, 65] },
} as const;
const SAFE_RED: Hsl = [0, 84, 60];

/** A colour of the page, which globals.css keeps as `215 28% 17%`. */
function pageColour(name: string, safe: Hsl): Hsl {
  const value = getComputedStyle(document.documentElement).getPropertyValue(name);
  const parts = /^(\d+(?:\.\d+)?) (\d+(?:\.\d+)?)% (\d+(?:\.\d+)?)%$/.exec(value.trim());
  const [hue = 0, saturation = 0, lightness = 0] = (parts ?? []).slice(1).map(Number);
  const isColour = !!parts && hue <= 360 && saturation <= 100 && lightness <= 100;
  return isColour ? [hue, saturation, lightness] : safe;
}

/** Red, green and blue, each from 0 to 1. */
function channelsOf([hue, saturation, lightness]: Hsl): [number, number, number] {
  const light = lightness / 100;
  const spread = (saturation / 100) * Math.min(light, 1 - light);
  const channel = (offset: number): number => {
    const turn = (offset + hue / 30) % 12;
    return light - spread * Math.max(-1, Math.min(turn - 3, 9 - turn, 1));
  };
  return [channel(0), channel(8), channel(4)];
}

/** `#1f2937`. Stripe draws no field at all when a colour has a sign like % in it. */
const toHex = (colour: Hsl): string =>
  `#${channelsOf(colour)
    .map((value) =>
      Math.round(value * 255)
        .toString(16)
        .padStart(2, '0')
    )
    .join('')}`;

/** Contrast as in WCAG 2. */
function contrastOf(one: Hsl, other: Hsl): number {
  const [low = 0, high = 0] = [one, other]
    .map((colour) => {
      const [red, green, blue] = channelsOf(colour).map((value) =>
        value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4
      ) as [number, number, number];
      return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
    })
    .sort((first, second) => first - second);
  return (high + 0.05) / (low + 0.05);
}

/** The page's red is made for areas. As text it moves away from the background until it reads. */
function asText([hue, saturation, red]: Hsl, background: Hsl): Hsl {
  const step = background[2] < 50 ? 1 : -1;
  let lightness = red;
  // A little more than the 4.5 asked for, because hex rounds.
  while (contrastOf([hue, saturation, lightness], background) < 4.6) {
    if (lightness <= 0 || lightness >= 100) break;
    lightness += step;
  }
  return [hue, saturation, lightness];
}

/** One string, so that React sees at once whether anything has changed. */
function currentLook(): string {
  const isRoomy = globalThis.matchMedia?.(ROOMY)?.matches === true;
  const safe = SAFE[document.documentElement.classList.contains('dark') ? 'dark' : 'light'];
  const background = pageColour('--background', safe.background);
  return [
    isRoomy ? '14px' : '16px',
    toHex(pageColour('--foreground', safe.text)),
    toHex(pageColour('--muted-foreground', safe.example)),
    toHex(asText(pageColour('--destructive', SAFE_RED), background)),
  ].join('|');
}

function onLookChange(notify: () => void): () => void {
  const observer = new MutationObserver(notify);
  observer.observe(document.documentElement, {
    attributes: true,
    attributeFilter: ['class', 'style'],
  });
  const media = globalThis.matchMedia?.(ROOMY);
  media?.addEventListener('change', notify);
  return () => {
    observer.disconnect();
    media?.removeEventListener('change', notify);
  };
}

/** Before there is a page to read, on the server. */
const FIRST_LOOK = '16px|#1f2937|#5c6b7f|#dd1313';

/** The style for Stripe's card fields, in the colours the page has now. */
export function useCardFieldStyle(): StripeElementStyle {
  const look = useSyncExternalStore(onLookChange, currentLook, () => FIRST_LOOK);
  return useMemo(() => {
    const [fontSize, text, example, error] = look.split('|');
    return {
      base: { fontSize, color: text, '::placeholder': { color: example } },
      invalid: { color: error },
    };
  }, [look]);
}
