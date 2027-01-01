'use client';

/**
 * Create / edit a signature with a round photo (MVP-012, owner 25/12: "same as designed emails").
 * The person fills in a form and the server writes the signature from it, because a pasted one loses
 * its round photo when it is cleaned. Uploading a photo comes with the uploads work: until then it is
 * a web address the receiver can open, and the sign-in photo is offered, never filled in unasked.
 */
import { useEffect, useRef, useState, type FormEvent } from 'react';
import {
  Button,
  Checkbox,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Input,
  Label,
} from '@intelliflow/ui';
import {
  buildSignatureNameSchema,
  photoSignatureSchema,
  type PhotoSignature,
} from '@intelliflow/validators';
import type { SignatureDialogTarget, SignatureSaveResult } from './SignatureDialog';

export interface PhotoSignatureSaveInput {
  name: string;
  photo: PhotoSignature;
  isDefault: boolean;
}

export interface PhotoSignatureDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  target: SignatureDialogTarget;
  /** The other signatures in the same scope, for the duplicate-name check. */
  existing: ReadonlyArray<{ id: string; name: string }>;
  /** The photo of the account the person signs in with, when it has one. */
  signInPhoto?: string | null;
  onSave: (input: PhotoSignatureSaveInput) => Promise<SignatureSaveResult>;
}

type Field = 'label' | keyof PhotoSignature;
type Errors = Partial<Record<Field, string>>;

const FIELDS: ReadonlyArray<{ field: Field; label: string; hint?: string; url?: boolean }> = [
  {
    field: 'label',
    label: 'Signature name',
    hint: 'Not part of the email. It tells signatures apart.',
  },
  {
    field: 'photoUrl',
    label: 'Photo web address',
    hint: 'A square photo that anyone can open, starting with https://',
    url: true,
  },
  { field: 'name', label: 'Your name' },
  { field: 'role', label: 'Role (optional)' },
  { field: 'company', label: 'Company (optional)' },
  { field: 'link', label: 'Company web address (optional)', url: true },
];
const idOf = (field: Field) => `photo-signature-${field}`;

/** The form as the server takes it: an empty optional field is left out. */
function photoFrom(values: Record<Field, string>) {
  const filled = (value: string) => value.trim() || undefined;
  return photoSignatureSchema.safeParse({
    photoUrl: values.photoUrl,
    name: values.name,
    role: filled(values.role),
    company: filled(values.company),
    link: filled(values.link),
  });
}

/** True once the picture at this address failed to load; another address is tried afresh. */
function usePhotoBroken(address: string): boolean {
  const [broken, setBroken] = useState<string | null>(null);
  useEffect(() => {
    const photo = photoSignatureSchema.shape.photoUrl.safeParse(address);
    if (!photo.success) return;
    const picture = new Image();
    picture.referrerPolicy = 'no-referrer';
    picture.onerror = () => setBroken(address);
    picture.src = photo.data;
    return () => {
      picture.onerror = null;
    };
  }, [address]);
  return broken !== null && broken === address;
}

function Preview({
  values,
  broken,
  emptyName,
}: Readonly<{ values: Record<Field, string>; broken: boolean; emptyName: string }>) {
  const photo = photoSignatureSchema.shape.photoUrl.safeParse(values.photoUrl);
  const role = values.role.trim();
  const company = values.company.trim();
  return (
    // White on purpose, like the mail it goes into.
    <div
      className="flex items-center gap-3.5 rounded-md border border-border bg-white p-4 text-slate-900"
      data-testid="photo-signature-preview"
    >
      {photo.success && !broken ? (
        // A plain img: any public address, shown as mail does.

        <img
          src={photo.data}
          alt=""
          width={56}
          height={56}
          referrerPolicy="no-referrer"
          className="h-14 w-14 shrink-0 rounded-full object-cover"
        />
      ) : (
        <span className="h-14 w-14 shrink-0 rounded-full bg-slate-200" aria-hidden="true" />
      )}
      <div className="min-w-0 break-words">
        <p className="text-[15px] font-bold leading-5">{values.name.trim() || emptyName}</p>
        {(role || company) && (
          <p className="mt-0.5 text-sm leading-5 text-slate-600">
            {role}
            {role && company ? ', ' : ''}
            {company && <span className="underline">{company}</span>}
          </p>
        )}
      </div>
    </div>
  );
}

export function PhotoSignatureDialog({
  open,
  onOpenChange,
  target,
  existing,
  signInPhoto,
  onSave,
}: Readonly<PhotoSignatureDialogProps>) {
  const editing = target.kind === 'edit' ? target.signature : null;
  const scope = editing?.scope ?? (target.kind === 'create' ? target.scope : 'USER');
  const stored = editing?.photo;
  const [values, setValues] = useState<Record<Field, string>>({
    label: editing?.name ?? '',
    photoUrl: stored?.photoUrl ?? '',
    name: stored?.name ?? '',
    role: stored?.role ?? '',
    company: stored?.company ?? '',
    link: stored?.link ?? '',
  });
  const [isDefault, setIsDefault] = useState(false);
  const [errors, setErrors] = useState<Errors>({});
  const [saving, setSaving] = useState(false);
  const photoBroken = usePhotoBroken(values.photoUrl);
  const [focusField, setFocusField] = useState<Field | null>(null);
  /** The button that opened the form: the page opens it, so the dialog does not know it. */
  const openerRef = useRef<Element | null>(null);

  useEffect(() => {
    if (!focusField) return;
    document.getElementById(idOf(focusField))?.focus();
    setFocusField(null);
  }, [focusField]);

  const set = (field: Field, value: string) =>
    setValues((current) => ({ ...current, [field]: value }));
  const fail = (found: Errors) => {
    setErrors(found);
    setFocusField(FIELDS.find(({ field }) => found[field])?.field ?? null);
  };

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    const label = buildSignatureNameSchema(existing, editing?.id).safeParse({ name: values.label });
    const photo = photoFrom(values);
    const found: Errors = {};
    if (!label.success) {
      found.label =
        label.error.issues.find((i) => i.path[0] === 'name' && i.code === 'custom')?.message ??
        'Enter a name.';
    }
    if (!photo.success) {
      for (const issue of photo.error.issues) {
        found[issue.path[0] as keyof PhotoSignature] ??= issue.message;
      }
    }
    fail(found);
    if (!label.success || !photo.success) return;

    setSaving(true);
    try {
      const result = await onSave({ name: values.label.trim(), photo: photo.data, isDefault });
      if (result.ok) onOpenChange(false);
      else if (result.nameError) fail({ label: result.nameError });
    } finally {
      setSaving(false);
    }
  };

  const offerSignInPhoto =
    scope === 'USER' &&
    values.photoUrl.trim() === '' &&
    photoSignatureSchema.shape.photoUrl.safeParse(signInPhoto).success;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        className="max-h-[90svh] overflow-y-auto sm:max-w-lg"
        onOpenAutoFocus={() => {
          openerRef.current = document.activeElement;
        }}
        onCloseAutoFocus={(event) => {
          const opener = openerRef.current;
          if (!(opener instanceof HTMLElement) || !opener.isConnected) return;
          event.preventDefault();
          opener.focus();
        }}
      >
        <form noValidate onSubmit={(e) => void handleSubmit(e)} className="space-y-4">
          <DialogHeader>
            <DialogTitle>{editing ? 'Edit photo signature' : 'New photo signature'}</DialogTitle>
            <DialogDescription>
              {scope === 'ORG'
                ? 'Everyone in the organisation can use this signature. As the default it signs for everyone who has none of their own, so use the name of the company or team.'
                : 'Only you can use this signature.'}
            </DialogDescription>
          </DialogHeader>

          <Preview
            values={values}
            broken={photoBroken}
            emptyName={scope === 'ORG' ? 'Company or team name' : 'Your name'}
          />

          {FIELDS.map(({ field, label, hint, url }) => {
            const id = idOf(field);
            const described = [hint && `${id}-hint`, errors[field] && `${id}-error`].filter(
              Boolean
            );
            return (
              <div key={field} className="space-y-1.5">
                <Label htmlFor={id}>
                  {field === 'name' && scope === 'ORG' ? 'Company or team name' : label}
                </Label>
                <Input
                  id={id}
                  type={url ? 'url' : 'text'}
                  value={values[field]}
                  autoComplete="off"
                  aria-invalid={errors[field] ? true : undefined}
                  aria-describedby={described.join(' ') || undefined}
                  onChange={(e) => set(field, e.currentTarget.value)}
                />
                {hint && (
                  <p id={`${id}-hint`} className="text-xs text-muted-foreground">
                    {hint}
                  </p>
                )}
                {field === 'photoUrl' && photoBroken && (
                  <p role="alert" className="text-xs text-red-700 dark:text-red-300">
                    This photo could not be loaded. Use the address of the picture itself, not of a
                    page that shows it.
                  </p>
                )}
                {field === 'photoUrl' && offerSignInPhoto && (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    onClick={() => set('photoUrl', signInPhoto ?? '')}
                  >
                    Use my sign-in photo
                  </Button>
                )}
                {errors[field] && (
                  <p id={`${id}-error`} className="text-xs text-red-700 dark:text-red-300">
                    {errors[field]}
                  </p>
                )}
              </div>
            );
          })}

          {!editing && (
            <div className="flex items-center gap-2">
              <Checkbox
                id="photo-signature-default"
                checked={isDefault}
                onCheckedChange={(v) => setIsDefault(v === true)}
              />
              <Label htmlFor="photo-signature-default">
                {scope === 'ORG' ? 'Use as the organisation default' : 'Use as my default'}
              </Label>
            </div>
          )}

          <DialogFooter>
            <Button type="button" variant="outline" size="sm" onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button type="submit" size="sm" disabled={saving}>
              {saving ? 'Saving…' : 'Save Signature'}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
