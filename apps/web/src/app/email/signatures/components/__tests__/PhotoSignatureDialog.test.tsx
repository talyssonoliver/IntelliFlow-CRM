/** @vitest-environment jsdom */
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useState } from 'react';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import type { EmailSignatureDto } from '@intelliflow/validators';
import { PhotoSignatureDialog, type PhotoSignatureDialogProps } from '../PhotoSignatureDialog';

const PHOTO = 'https://pictures.example.invalid/ana.jpg';
const open = (over: Partial<PhotoSignatureDialogProps> = {}) => {
  const props = {
    open: true,
    onOpenChange: vi.fn(),
    target: { kind: 'create', scope: 'USER' } as const,
    existing: [{ id: 's1', name: 'Formal' }],
    onSave: vi.fn(async () => ({ ok: true })),
    ...over,
  };
  render(<PhotoSignatureDialog {...props} />);
  return props;
};
const type = (label: string | RegExp, value: string) =>
  fireEvent.change(screen.getByLabelText(label), { target: { value } });
const save = () => fireEvent.click(screen.getByRole('button', { name: 'Save Signature' }));

describe('the photo signature form (owner 25/12)', () => {
  it('saves what was filled in and leaves the empty optional fields out', async () => {
    const props = open();
    type('Signature name', 'With photo');
    type('Photo web address', PHOTO);
    type('Your name', 'Ana');
    type('Role (optional)', 'Founder');
    fireEvent.click(screen.getByLabelText('Use as my default'));
    save();
    await waitFor(() => expect(props.onSave).toHaveBeenCalledOnce());
    expect(props.onSave).toHaveBeenCalledWith({
      name: 'With photo',
      photo: { photoUrl: PHOTO, name: 'Ana', role: 'Founder' },
      isDefault: true,
    });
    await waitFor(() => expect(props.onOpenChange).toHaveBeenCalledWith(false));
  });

  it.each(['http://pictures.example.invalid/a.jpg', 'javascript:alert(1)', 'not an address', ''])(
    'refuses the photo address "%s" and saves nothing',
    async (address) => {
      const props = open();
      type('Signature name', 'With photo');
      type('Your name', 'Ana');
      type('Photo web address', address);
      save();
      const field = screen.getByLabelText('Photo web address');
      await waitFor(() => expect(field).toHaveFocus());
      expect(field).toHaveAttribute('aria-invalid', 'true');
      expect(props.onSave).not.toHaveBeenCalled();
      expect(screen.getByTestId('photo-signature-preview').querySelector('img')).toBeNull();
    }
  );

  it('offers the sign-in photo and never fills it in unasked', () => {
    open({ signInPhoto: PHOTO });
    const field = screen.getByLabelText('Photo web address');
    expect(field).toHaveValue('');
    fireEvent.click(screen.getByRole('button', { name: 'Use my sign-in photo' }));
    expect(field).toHaveValue(PHOTO);
    expect(screen.queryByRole('button', { name: 'Use my sign-in photo' })).toBeNull();
  });

  it("does not offer one person's photo for the organisation", () => {
    open({ signInPhoto: PHOTO, target: { kind: 'create', scope: 'ORG' } });
    expect(screen.queryByRole('button', { name: 'Use my sign-in photo' })).toBeNull();
  });

  it('says when the photo cannot be loaded, and tries another address afresh', () => {
    const tried: HTMLImageElement[] = [];
    const RealImage = globalThis.Image;
    vi.stubGlobal('Image', function Tried() {
      const picture = new RealImage();
      tried.push(picture);
      return picture;
    });
    onTestFinished(() => void vi.unstubAllGlobals());
    open();
    type('Photo web address', PHOTO);
    const picture = () => screen.getByTestId('photo-signature-preview').querySelector('img');
    expect(picture()).not.toBeNull();
    expect(tried.at(-1)!.src).toBe(PHOTO);
    fireEvent.error(tried.at(-1)!);
    expect(screen.getByRole('alert')).toHaveTextContent('could not be loaded');
    expect(picture()).toBeNull();
    type('Photo web address', 'https://pictures.example.invalid/other.jpg');
    expect(screen.queryByRole('alert')).toBeNull();
    expect(picture()).not.toBeNull();
  });

  it('refuses a name already used', async () => {
    const props = open();
    type('Signature name', 'Formal');
    type('Photo web address', PHOTO);
    type('Your name', 'Ana');
    save();
    await waitFor(() => expect(screen.getByLabelText('Signature name')).toHaveFocus());
    expect(props.onSave).not.toHaveBeenCalled();
  });

  it('asks for the company or team name in one everybody signs with', () => {
    open({ target: { kind: 'create', scope: 'ORG' } });
    expect(screen.getByLabelText('Company or team name')).toBeInTheDocument();
    expect(screen.queryByLabelText('Your name')).toBeNull();
    expect(screen.getByText(/it signs for everyone who has none of their own/)).toBeInTheDocument();
  });

  it('gives the keyboard back to the button that opened it', async () => {
    function Page() {
      const [shown, setShown] = useState(false);
      return (
        <>
          <button type="button" onClick={() => setShown(true)}>
            New
          </button>
          <PhotoSignatureDialog
            open={shown}
            onOpenChange={setShown}
            target={{ kind: 'create', scope: 'USER' }}
            existing={[]}
            onSave={vi.fn(async () => ({ ok: true }))}
          />
        </>
      );
    }
    render(<Page />);
    const opener = screen.getByRole('button', { name: 'New' });
    opener.focus();
    fireEvent.click(opener);
    fireEvent.keyDown(await screen.findByRole('dialog'), { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await waitFor(() => expect(opener).toHaveFocus());
  });

  it('opens a stored one with its values', () => {
    const signature: EmailSignatureDto = {
      id: 's2',
      scope: 'USER',
      name: 'With photo',
      html: '<p>Ana</p>',
      isDefault: false,
      updatedAt: '2026-12-26T00:00:00.000Z',
      photo: {
        photoUrl: PHOTO,
        name: 'Ana',
        company: 'Acme',
        link: 'https://acme.example.invalid',
      },
    };
    open({ target: { kind: 'edit', signature } });
    expect(screen.getByLabelText('Your name')).toHaveValue('Ana');
    expect(screen.getByLabelText('Company (optional)')).toHaveValue('Acme');
    expect(screen.queryByLabelText('Use as my default')).toBeNull();
  });
});
