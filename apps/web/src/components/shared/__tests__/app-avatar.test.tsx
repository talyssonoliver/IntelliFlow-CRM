// @vitest-environment jsdom
import * as React from 'react';
import { describe, expect, it, vi } from 'vitest';
import { act, render, screen } from '@testing-library/react';
import { AppAvatar } from '../app-avatar';

vi.mock('@intelliflow/ui', () => ({
  cn: (...args: Array<string | undefined | null | false>) => args.filter(Boolean).join(' '),
}));

describe('AppAvatar', () => {
  it('renders initials when no source is provided', () => {
    render(<AppAvatar name="Sarah Jenkins" />);

    expect(screen.getByText('SJ')).toBeInTheDocument();
  });

  it('uses non-image source value as fallback label', () => {
    render(<AppAvatar name="Sarah Jenkins" src="S" />);

    expect(screen.getByText('S')).toBeInTheDocument();
  });

  it('proxies known external avatar hosts before rendering image source', () => {
    const raw =
      'https://lh3.googleusercontent.com/a/ACg8ocI1tAWmpksfd_bBrwfQ3yUxXxjaOpMU2BTlBd32zDO0WQIG9IDGWA=s96-c';
    const encoded = encodeURIComponent(raw);

    render(<AppAvatar name="Sarah Jenkins" src={raw} />);

    expect(screen.getByRole('img', { name: 'Sarah Jenkins' })).toHaveAttribute(
      'src',
      `/api/avatar-proxy?src=${encoded}`
    );
  });

  it('goes back to initials when the picture fails to load', () => {
    const probes: Array<{ onerror: (() => void) | null }> = [];
    vi.stubGlobal(
      'Image',
      class {
        onload = null;
        onerror: (() => void) | null = null;
        src = '';
        constructor() {
          probes.push(this);
        }
      }
    );
    try {
      render(<AppAvatar name="Sarah Jenkins" src="https://img.example.invalid/gone.png" />);
      expect(screen.getByRole('img', { name: 'Sarah Jenkins' })).toBeInTheDocument();

      act(() => probes.at(-1)?.onerror?.());

      expect(screen.getByText('SJ')).toBeInTheDocument();
      expect(screen.queryByRole('img')).not.toBeInTheDocument();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('prefers explicit fallbackText over derived initials', () => {
    render(<AppAvatar name="Sarah Jenkins" fallbackText="Agent" />);

    expect(screen.getByText('Agent')).toBeInTheDocument();
  });
});
