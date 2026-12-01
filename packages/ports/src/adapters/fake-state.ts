import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

export const FAKE_PDF_RESERVATION_MS = 30_000;

/** JSON state shared by the fake adapters, keyed by provider reference. */
export type FakePdfClaim = { key: string; token: string; unknownPut: boolean };

export interface FakeStateStore {
  get(ref: string): Promise<unknown>;
  /** Creates once. Returns the saved state, or undefined for a closed operation. */
  create(ref: string, value: unknown): Promise<unknown>;
  /** Closes the operation and returns unfiled keys for deletion outside the transaction. */
  cleanup(ref: string, retainPdfKey: string | null): Promise<FakePdfClaim[]>;
  /** Conditionally saves a provider answer, preserving any other PDF reservations. */
  replace(ref: string, expected: unknown, next: unknown): Promise<boolean>;
  /** Records a PDF key before any bytes are written. */
  reserveArtifact(ref: string, key: string): Promise<boolean>;
  /** Fences a reserved artifact against promotion before deleting its bytes. */
  abandonArtifact(ref: string, key: string, uploadSettled?: boolean): Promise<FakePdfClaim | null>;
  extendArtifactClaim(claim: FakePdfClaim): Promise<boolean>;
  /** Releases the claim and retains the key for retry if deletion failed. */
  releaseArtifact(claim: FakePdfClaim, deleted?: boolean): Promise<void>;
}

export class MemoryFakeStateStore implements FakeStateStore {
  private readonly artifactExpiry = new Map<string, number>();
  private readonly values = new Map<string, unknown>();
  private readonly operations = new Set<string>();
  private readonly claims = new Map<string, { ref: string; token: string; until: number }>();
  private readonly cleanupKeys = new Map<string, Set<string>>();

  get(ref: string): Promise<unknown> {
    return Promise.resolve(structuredClone(this.values.get(ref)));
  }

  create(ref: string, value: unknown): Promise<unknown> {
    if (!this.operations.has(ref)) {
      this.operations.add(ref);
      this.values.set(ref, structuredClone(value));
    }
    return this.get(ref);
  }

  cleanup(ref: string, retainPdfKey: string | null): Promise<FakePdfClaim[]> {
    this.operations.add(ref);
    const saved = this.values.get(ref);
    this.values.delete(ref);
    const keys = this.cleanupKeys.get(ref) ?? new Set<string>();
    if (
      isRecord(saved) &&
      typeof saved.signedPdfKey === 'string' &&
      saved.signedPdfKey !== retainPdfKey
    ) {
      keys.add(saved.signedPdfKey);
    }
    for (const [artifact, value] of this.values) {
      if (isRecord(value) && value.envelopeRef === ref && typeof value.signedPdfKey === 'string') {
        this.values.set(artifact, { ...value, discarded: true });
        keys.add(value.signedPdfKey);
      }
    }
    if (keys.size > 0) this.cleanupKeys.set(ref, keys);
    return Promise.resolve(
      [...keys].flatMap((key) =>
        (this.claims.get(key)?.until ?? 0) > Date.now() ? [] : [this.claim(ref, key)],
      ),
    );
  }

  replace(ref: string, expected: unknown, next: unknown): Promise<boolean> {
    const current = this.values.get(ref);
    if (current === undefined || !isDeepStrictEqual(current, expected))
      return Promise.resolve(false);
    const key = isRecord(next) ? next.signedPdfKey : undefined;
    if (typeof key === 'string') {
      const reservation = this.values.get(artifactRef(key));
      if (
        !isRecord(reservation) ||
        reservation.envelopeRef !== ref ||
        reservation.discarded === true ||
        !this.isLive(key)
      )
        return Promise.resolve(false);
      this.artifactExpiry.delete(key);
      this.values.delete(artifactRef(key));
    }
    this.values.set(ref, structuredClone(next));
    return Promise.resolve(true);
  }

  reserveArtifact(ref: string, key: string): Promise<boolean> {
    const value = this.values.get(ref);
    if (!isRecord(value) || value.status !== 'sent') return Promise.resolve(false);
    const count = [...this.values.values()].filter(
      (entry) =>
        isRecord(entry) &&
        entry.kind === 'esign-artifact' &&
        entry.envelopeRef === ref &&
        typeof entry.signedPdfKey === 'string' &&
        this.isLive(entry.signedPdfKey),
    ).length;
    if (count >= 16 || this.values.has(artifactRef(key))) return Promise.resolve(false);
    this.artifactExpiry.set(key, Date.now() + FAKE_PDF_RESERVATION_MS);
    this.values.set(artifactRef(key), {
      kind: 'esign-artifact',
      envelopeRef: ref,
      signedPdfKey: key,
    });
    return Promise.resolve(true);
  }

  abandonArtifact(ref: string, key: string, uploadSettled = false): Promise<FakePdfClaim | null> {
    const value = this.values.get(artifactRef(key));
    if (!isRecord(value) || value.envelopeRef !== ref) return Promise.resolve(null);
    this.values.set(artifactRef(key), {
      ...value,
      discarded: true,
      ...(uploadSettled ? { uploadSettled: true } : {}),
    });
    return Promise.resolve(
      uploadSettled && (this.claims.get(key)?.until ?? 0) <= Date.now()
        ? this.claim(ref, key)
        : null,
    );
  }

  private claim(ref: string, key: string): FakePdfClaim {
    const token = randomUUID();
    this.claims.set(key, { ref, token, until: Date.now() + 300_000 });
    return { key, token, unknownPut: false };
  }

  extendArtifactClaim({ key, token }: FakePdfClaim): Promise<boolean> {
    const claim = this.claims.get(key);
    if (claim?.token !== token || claim.until <= Date.now()) return Promise.resolve(false);
    claim.until = Date.now() + 300_000;
    return Promise.resolve(true);
  }

  releaseArtifact({ key, token }: FakePdfClaim, deleted = true): Promise<void> {
    const claim = this.claims.get(key);
    if (claim?.token !== token || claim.until <= Date.now()) return Promise.resolve();
    this.claims.delete(key);
    if (!deleted) return Promise.resolve();
    const value = this.values.get(artifactRef(key));
    if (
      isRecord(value) &&
      value.envelopeRef === claim.ref &&
      value.discarded === true &&
      value.uploadSettled === true
    ) {
      this.values.delete(artifactRef(key));
      this.artifactExpiry.delete(key);
    }
    const keys = this.cleanupKeys.get(claim.ref);
    keys?.delete(key);
    if (keys?.size === 0) this.cleanupKeys.delete(claim.ref);
    return Promise.resolve();
  }

  private isLive(key: string): boolean {
    return (this.artifactExpiry.get(key) ?? 0) > Date.now();
  }

  delete(ref: string): void {
    this.values.delete(ref);
  }
}

const artifactRef = (key: string) => `fake-artifact-${key}`;

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function safeReturnUrl(value: string, expertAppUrl: string): string {
  const origin = new URL(expertAppUrl).origin;
  const url = URL.parse(value, origin);
  if (
    url === null ||
    url.origin !== origin ||
    !['https:', 'http:'].includes(url.protocol) ||
    url.username !== '' ||
    url.password !== ''
  ) {
    throw new Error('The return URL must belong to the expert app.');
  }
  return url.href;
}

export class FakeStateUnavailable extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'FakeStateUnavailable';
  }
}

export function operationReference(kind: 'idv' | 'env', operationId: string): string {
  if (
    typeof operationId !== 'string' ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[47][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(operationId)
  ) {
    throw new Error('Expected an opaque operation UUID');
  }
  return `fake-${kind}-${operationId.toLowerCase()}`;
}
