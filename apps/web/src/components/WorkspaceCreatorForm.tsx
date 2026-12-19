'use client';

import { useState, type FormEvent } from 'react';
import { CreateWorkspaceRequestSchema, type WorkspaceDto } from '@flowforge/contracts';
import { ApiClientError } from '../lib/errors';
import { useWorkspace } from '../lib/workspace-context';
import { ErrorAlert } from './ui';

function suggestSlugFromName(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .replace(/-{2,}/g, '-')
    .slice(0, 64);
}

export function WorkspaceCreatorForm({
  onCreated,
}: {
  readonly onCreated?: (workspace: WorkspaceDto) => void;
}) {
  const { createWorkspace } = useWorkspace();
  const [name, setName] = useState('');
  const [slug, setSlug] = useState('');
  const [slugEdited, setSlugEdited] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<unknown>(null);

  const handleNameChange = (nextName: string) => {
    setName(nextName);
    if (!slugEdited) {
      setSlug(suggestSlugFromName(nextName));
    }
  };

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setError(null);

    const parsed = CreateWorkspaceRequestSchema.safeParse({ name, slug });
    if (!parsed.success) {
      setError(
        new ApiClientError(
          400,
          'Validation Failed',
          'Please fix workspace form validation errors.',
          parsed.error.issues.map((issue) => ({
            path: issue.path.filter(
              (s): s is string | number => typeof s === 'string' || typeof s === 'number',
            ),
            message: issue.message,
          })),
        ),
      );
      return;
    }

    setSubmitting(true);
    try {
      const created = await createWorkspace(parsed.data);
      setName('');
      setSlug('');
      setSlugEdited(false);
      onCreated?.(created);
    } catch (err) {
      setError(err);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <form
      onSubmit={(e) => {
        void handleSubmit(e);
      }}
      style={{ display: 'flex', flexDirection: 'column', gap: '0.9rem' }}
      noValidate
    >
      <ErrorAlert error={error} />
      <div className="ff-field">
        <label className="ff-label" htmlFor="ws-name">
          Workspace Name
        </label>
        <input
          id="ws-name"
          name="name"
          type="text"
          className="ff-input"
          value={name}
          onChange={(e) => handleNameChange(e.target.value)}
          placeholder="Core Platform Engineering"
          disabled={submitting}
          required
        />
      </div>

      <div className="ff-field">
        <label className="ff-label" htmlFor="ws-slug">
          Workspace Slug
        </label>
        <input
          id="ws-slug"
          name="slug"
          type="text"
          className="ff-input ff-mono"
          value={slug}
          onChange={(e) => {
            setSlugEdited(true);
            setSlug(e.target.value);
          }}
          placeholder="core-platform"
          disabled={submitting}
          required
        />
        <span className="ff-help">
          3-64 characters: lowercase letters, numbers, and single hyphens only.
        </span>
      </div>

      <div>
        <button type="submit" className="ff-btn ff-btn-primary" disabled={submitting}>
          {submitting ? 'Creating Workspace...' : 'Create Workspace'}
        </button>
      </div>
    </form>
  );
}
