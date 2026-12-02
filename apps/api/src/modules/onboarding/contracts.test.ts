import { createHash } from 'node:crypto';
import {
  agreementAddenda,
  applications,
  applicationSteps,
  assessmentAttempts,
  contracts,
  contractTemplates,
  contractTemplateVersions,
  eraseExpertPersonalData,
  events,
  ExpertErasedError,
  expertProfiles,
  fakeOperations,
  fakePdfArtifacts,
  fakeProviderStates,
  files,
  identityVerifications,
  jobs,
  lockExpertsForPersonalData,
  newId,
  offers,
  outboxMessages,
  projectConsents,
  projects,
  providerOperations,
  rateLimits,
  users,
  type Db,
  type RateUnit,
  type Tx,
} from '@aptura/db';
import type * as PortsModule from '@aptura/ports';
import { AgreementTextError, checkAgreement, FakeESign, FakeIdentity } from '@aptura/ports';
import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  makeApplication,
  makeApplicationStep,
  makeAssessment,
  makeJob,
  makeJobStep,
  makeProject,
} from '../../../../../packages/db/src/testing/fixtures.js';
import {
  normaliseSpaces,
  readPdfPages,
} from '../../../../../packages/ports/src/adapters/signed-pdf-test-text.js';
import type { ReadOfferTerms } from '../../contracts/provider-work.js';
import { AppError } from '../../core/errors/app-error.js';
import type * as VerifyUpload from '../../core/files/verify-upload.js';
import { verifyUploadInWorker } from '../../core/files/verify-upload.js';
import { readLatestOperation } from '../../core/pipeline/proof.js';
import { agreedTermsText, NO_VOLUME_PROMISE, pickTerms } from '../../core/pipeline/terms.js';
import { buildJobHandlers } from '../../job-handlers.js';
import { createTestApp, insertAccount, TestBrowser, type TestApp } from '../../testing/app.js';
import { insertUser, useTestDatabase } from '../../testing/database.js';
import { latch, lockRace, raceErasure, userForUpdate } from '../../testing/lock-race.js';
import type * as AgreementText from './agreement-text.js';
import { hasAgreementText } from './agreement-text.js';
import { cleanUpOperation, createProviderWork } from './cleanup.js';
import {
  checkContract,
  openContract,
  refreshContract,
  startContract,
  termsChanged,
} from './contracts.js';
import { checkIdentity, refreshIdentity, startIdentity } from './identity.js';
import { buildMsaData, readSigner, renderMsa } from './msa.js';
import type * as Operations from './operations.js';
import {
  advanceAll,
  downloadAgreement,
  lockExpertWork,
  readExpertProof,
  readMyProof,
  readOperation,
  reopenOperation,
  retryingWrite,
  type ProviderDeps,
} from './operations.js';

/** The real check. Tests can see its calls, or replace one answer. */
vi.mock('../../core/files/verify-upload.js', async (importOriginal) => {
  const actual = await importOriginal<typeof VerifyUpload>();
  return { ...actual, verifyUploadInWorker: vi.fn(actual.verifyUploadInWorker) };
});

/** The real checks. Tests can replace their answers, as newer rules would. */
vi.mock('./agreement-text.js', async (importOriginal) => {
  const actual = await importOriginal<typeof AgreementText>();
  return { ...actual, hasAgreementText: vi.fn(actual.hasAgreementText) };
});
vi.mock('@aptura/ports', async (importOriginal) => {
  const actual = await importOriginal<typeof PortsModule>();
  return { ...actual, checkAgreement: vi.fn(actual.checkAgreement) };
});

/**
 * Gives HTTP requests a typed reader. It reads the same saved offers as the real
 * one, but doesn't prove that `seams.ts` connects it.
 */
vi.mock('./operations.js', async (importOriginal) => ({
  ...(await importOriginal<typeof Operations>()),
  connectedOfferTerms: () => readSavedOffers,
}));

const database = useTestDatabase();
const BODY = [
  '# Services agreement',
  '',
  'Made on {{effective_date}} with {{legal_name}} of {{country}}.',
  '<script>alert("template")</script>',
  '',
  '1. The Expert keeps all client material confidential.',
  '',
  '{{pay_terms}}',
  'Signed: {{signer_name}}',
].join('\n');
const KEPT_SEPARATELY = 'Terms you accept in other offers or invitations are kept separately.';
const LEGAL_NAME = 'Zoë <b>O’Neil</b> {{country}}';

let target: TestApp;
let templateId: string;
let versionId: string;

beforeAll(async () => {
  const ops = await insertUser(database.db, 'ops');
  templateId = newId();
  versionId = newId();
  await database.db
    .insert(contractTemplates)
    .values({ id: templateId, key: 'msa', name: 'MSA', createdBy: ops.id });
  await database.db.insert(contractTemplateVersions).values([
    {
      id: versionId,
      templateId,
      version: 1,
      body: BODY,
      publishedAt: new Date(),
      createdBy: ops.id,
    },
    { templateId, version: 2, body: 'Unpublished draft', createdBy: ops.id },
  ]);
});

beforeEach(async () => {
  target = createTestApp(database.db);
  await database.db.delete(rateLimits);
});

/**
 * A typed test reader, so these tests don't depend on unfinished offer code. It
 * follows the published contract, but doesn't prove the real connection.
 */
const readSavedOffers: ReadOfferTerms = async (tx, expertId) => {
  const rows = await tx
    .select({ offer: offers })
    .from(offers)
    .innerJoin(applications, eq(applications.id, offers.applicationId))
    .where(
      and(
        eq(applications.expertId, expertId),
        eq(offers.status, 'accepted'),
        inArray(applications.status, ['onboarding', 'ready', 'staffed']),
      ),
    )
    .orderBy(asc(offers.id));
  return rows.map(({ offer }) => ({ offerId: offer.id, terms: pickTerms(offer) }));
};

function providerDeps(
  db: Db = database.db,
  readOfferTerms: ReadOfferTerms | null = readSavedOffers,
): ProviderDeps {
  const { env, ports, seams } = target.deps;
  return {
    db,
    env,
    ports: { ...ports },
    lifecycle: seams.applicationLifecycle,
    readOfferTerms,
    signal: new AbortController().signal,
    write: retryingWrite(db),
  };
}

async function makeExpert() {
  const expert = await insertAccount(database.db, 'expert');
  await database.db
    .update(expertProfiles)
    .set({ legalName: LEGAL_NAME, countryCode: 'GB' })
    .where(eq(expertProfiles.userId, expert.id));
  return expert;
}

async function addApplication(expertId: string) {
  const { db } = database;
  const ops = await insertUser(db, 'ops');
  const job = await makeJob(db, ops.id);
  const application = await makeApplication(db, expertId, job.id);
  await db
    .update(applications)
    .set({ status: 'onboarding', submittedAt: new Date() })
    .where(eq(applications.id, application.id));
  const jobStep = await makeJobStep(db, job.id, 1, 'contract');
  const step = await makeApplicationStep(db, application, jobStep.id);
  return { id: application.id, stepId: step.id, jobId: job.id, opsId: ops.id };
}

async function acceptOffer(
  db: Db | Tx,
  applicationId: string,
  rateMinor: number,
  currency: string,
  rateUnit: RateUnit,
) {
  const ops = await insertUser(database.db, 'ops');
  const id = newId();
  await db.insert(offers).values({
    id,
    applicationId,
    status: 'accepted',
    rateMinor,
    currency,
    rateUnit,
    hoursPerWeek: 12,
    startsOn: '2027-01-04',
    sentAt: new Date(),
    respondedAt: new Date(),
    createdBy: ops.id,
  });
  return id;
}

function fakeESign(): FakeESign {
  const { esign } = target.deps.ports;
  if (!(esign instanceof FakeESign)) throw new Error('Expected the fake provider');
  return esign;
}

const savedContracts = (expertId: string) =>
  database.db
    .select()
    .from(contracts)
    .where(eq(contracts.expertId, expertId))
    .orderBy(asc(contracts.createdAt), asc(contracts.id));

const operations = (expertId: string) =>
  database.db
    .select()
    .from(providerOperations)
    .where(eq(providerOperations.expertId, expertId))
    .orderBy(asc(providerOperations.createdAt), asc(providerOperations.id));

const contractEvents = (expertId: string) =>
  database.db
    .select({ type: events.type, subjectId: events.subjectId, payload: events.payload })
    .from(events)
    .where(
      and(
        eq(events.expertId, expertId),
        inArray(events.type, [
          'contract.sent',
          'contract.signed',
          'contract.declined',
          'contract.voided',
        ]),
      ),
    )
    .orderBy(asc(events.id));

const cleanups = (operationId: string) =>
  database.db
    .select({ payload: outboxMessages.payload })
    .from(outboxMessages)
    .where(
      and(
        eq(outboxMessages.jobName, 'pipeline.cleanup_provider'),
        sql`${outboxMessages.payload}->>'operationId' = ${operationId}`,
      ),
    );

async function started(expertId: string) {
  await startContract(providerDeps(), expertId);
  const contract = (await savedContracts(expertId)).at(-1);
  const operation = (await operations(expertId)).at(-1);
  if (contract?.esignReference == null || operation === undefined) {
    throw new Error('No contract was started');
  }
  return { contract, operation, ref: contract.esignReference };
}

/**
 * A refresh that has passed its first account check. The next user lock it
 * takes is the one for saving, so races on that lock are about the save.
 */
async function saveAnswer(deps: ProviderDeps, expertId: string) {
  const live = (await operations(expertId)).at(-1);
  if (live === undefined) throw new Error('Missing operation');
  await checkContract(deps, live, { id: expertId, role: 'expert' });
}

/** A start from an open step prepares first, so its second write saves the work. */
const openSteps = (expertId: string) =>
  database.db
    .update(applicationSteps)
    .set({ status: 'available' })
    .where(
      inArray(
        applicationSteps.applicationId,
        database.db
          .select({ id: applications.id })
          .from(applications)
          .where(eq(applications.expertId, expertId)),
      ),
    );

/** Runs `before` just before the nth write. */
function beforeWrite(deps: ProviderDeps, nth: number, before: () => Promise<unknown>) {
  const { write } = deps;
  let calls = 0;
  deps.write = async (work) => {
    calls += 1;
    if (calls === nth) await before();
    return write(work);
  };
  return deps;
}

describe('the agreement text', () => {
  const input = {
    body: BODY,
    effectiveDate: '2026-12-01',
    legalName: '<img src=x> {{country}} & Co',
    country: 'GB',
    email: 'ada@example.test',
    offerTerms: [],
  };

  it('escapes all text, fills each field once, and says when there are no offers', () => {
    const { contractText, html } = renderMsa(buildMsaData(input));
    expect(contractText).toContain('with <img src=x> {{country}} & Co of GB.');
    expect(contractText).toContain(
      'Offer terms when signed\n\nNo offer terms were active when this agreement was created.',
    );
    expect(contractText.endsWith(KEPT_SEPARATELY)).toBe(true);
    expect(html).not.toMatch(/<(?!\/?pre>)/);
    expect(html).toContain('&lt;script&gt;alert(&quot;template&quot;)&lt;/script&gt;');
    expect(html).toContain('&lt;img src=x&gt; {{country}} &amp; Co');
  });

  it('refuses unknown or broken fields and saved data that is incomplete', () => {
    for (const body of ['{{bank_account}}', '{{constructor}}', '{{legal_name', 'legal_name}}']) {
      expect(() => buildMsaData({ ...input, body }), body).toThrow(
        'The agreement template cannot be used',
      );
    }
    const data = buildMsaData(input);
    expect(() => renderMsa({ ...data, offer_terms: null })).toThrow();
    expect(() => renderMsa({ ...data, contract_text: undefined })).toThrow();
  });

  it('makes the page and PDF versions from one cleaned text, escaped once', () => {
    const saved = '﻿ \t\r\n Terms\r\n\r\n  two  spaces\rA & B &amp; <i> €45 ₹750\r\n \t';
    expect(renderMsa({ ...buildMsaData(input), contract_text: saved })).toEqual({
      contractText: 'Terms\n\n  two  spaces\nA & B &amp; <i> €45 ₹750',
      html: '<pre>Terms\n\n  two  spaces\nA &amp; B &amp;amp; &lt;i&gt; €45 ₹750</pre>',
    });
    // New text is already clean when it's saved.
    const data = buildMsaData({ ...input, body: `\r\n${BODY.replaceAll('\n', '\r\n')}\r\n` });
    expect(renderMsa(data).contractText).toBe(data.contract_text);
  });

  it('only uses the saved terms and their real wording, then keeps that exact text', () => {
    const terms = {
      rateMinor: 1_250,
      currency: 'GBP',
      rateUnit: 'task' as const,
      hoursPerWeek: 12,
      startsOn: '2027-01-04',
    };
    const offerId = newId();
    const data = buildMsaData({ ...input, offerTerms: [{ offerId, terms }] });
    expect(data.offer_terms).toEqual([{ offerId, terms }]);
    const { contractText, html } = renderMsa(data);
    expect(contractText).toBe(data.contract_text);
    expect(contractText).toContain(agreedTermsText(terms));
    expect(html).toContain(agreedTermsText(terms));
    // Nothing is worked out again, so later wording changes can't alter it.
    expect(renderMsa({ ...data, contract_text: 'Saved <earlier>' })).toEqual({
      contractText: 'Saved <earlier>',
      html: '<pre>Saved &lt;earlier&gt;</pre>',
    });
  });
});

describe('starting a contract', () => {
  it.each(['signed', 'declined'] as const)(
    'is refused without a reader, but a saved answer (%s) can still finish',
    async (answer) => {
      const expert = await makeExpert();
      await addApplication(expert.id);
      const off = providerDeps(database.db, null);
      expect(await refusalOf(startContract(off, expert.id))).toBe('provider_unavailable');
      expect(await savedContracts(expert.id)).toEqual([]);

      const { contract, operation, ref } = await started(expert.id);
      await fakeESign().resolve(ref, answer);
      expect(await refusalOf(startContract(off, expert.id))).toBe('provider_unavailable');
      expect(await savedContracts(expert.id)).toEqual([contract]);
      expect(await operations(expert.id)).toEqual([operation]);

      await refreshContract(off, expert.id);
      expect(await savedContracts(expert.id)).toMatchObject([
        { id: contract.id, status: answer, mergeData: contract.mergeData },
      ]);
      expect(await cleanups(operation.id)).toEqual([]);
    },
  );

  it('over HTTP, returns the same link after the terms change', async () => {
    const { expert, first } = await makeTwoApplications();
    const browser = new TestBrowser(target);
    await browser.signIn('expert', expert.email);
    const start = () =>
      browser.mutate('expert', 'onboarding.startContract', { expectedExpertId: expert.id });
    const opened = await start();
    expect(opened.status, opened.raw).toBe(200);
    const saved = await savedContracts(expert.id);
    await saveClosed(database.db, first.id);
    const again = await start();
    expect(again.status, again.raw).toBe(200);
    expect(again.data).toEqual(opened.data);
    expect(await savedContracts(expert.id)).toEqual(saved);
  });

  it('starts with the reader it is given, and the same reader decides if terms changed', async () => {
    const expert = await makeExpert();
    const application = await addApplication(expert.id);
    const offerId = await acceptOffer(database.db, application.id, 1_000, 'GBP', 'hour');
    const { url } = await startContract(providerDeps(), expert.id);
    expect(await operations(expert.id)).toMatchObject([{ state: 'open', url }]);
    const [contract] = await savedContracts(expert.id);
    expect(contract).toMatchObject({ status: 'sent', offerId });
    const work = createProviderWork(readSavedOffers);
    const changed = await retryingWrite(database.db)(async (tx) => {
      await lockExpertWork(tx, target.deps.seams.applicationLifecycle, { expertId: expert.id });
      return work.termsChanged(tx, { expertId: expert.id });
    });
    expect(changed).toBe(false);
    expect(await savedContracts(expert.id)).toEqual([contract]);
  });

  it('pins the published version and reuses one contract after a lost reply', async () => {
    const expert = await makeExpert();
    const application = await addApplication(expert.id);
    const offerId = await acceptOffer(database.db, application.id, 1_000, 'GBP', 'hour');
    const create = fakeESign().createEnvelope.bind(fakeESign());
    const spy = vi.spyOn(fakeESign(), 'createEnvelope').mockImplementationOnce(async (input) => {
      const [saved] = await savedContracts(expert.id);
      expect(saved).toMatchObject({ status: 'draft', id: input.contractId });
      const expected = renderMsa(saved?.mergeData);
      expect(input).toMatchObject({
        html: expected.html,
        contractText: expected.contractText,
      });
      await create(input);
      throw new Error('lost reply');
    });
    await expect(startContract(providerDeps(), expert.id)).rejects.toMatchObject({
      reason: 'provider_unavailable',
    });
    const [unsent] = await operations(expert.id);
    if (unsent === undefined) throw new Error('Nothing was saved');
    const operationId = unsent.id;
    const status = () => readMyProof(database.db, expert.id, { signingAvailable: true });
    expect((await status()).contract).toMatchObject({ state: 'starting', operationId });
    const opened = await startContract(providerDeps(), expert.id);
    expect(opened).toEqual({ operationId, url: expect.any(String) });
    expect(await startContract(providerDeps(), expert.id)).toEqual(opened);
    expect((await status()).contract).toMatchObject({ state: 'open', operationId });
    expect((await status()).identity.operationId).toBeNull();
    expect(spy).toHaveBeenCalledTimes(2);
    expect(spy.mock.calls[0]).toEqual(spy.mock.calls[1]);

    const [contract, ...others] = await savedContracts(expert.id);
    const [operation] = await operations(expert.id);
    expect(others).toEqual([]);
    expect(contract).toMatchObject({
      status: 'sent',
      templateVersionId: versionId,
      offerId,
      esignProvider: 'fake',
      esignReference: `fake-env-${operation?.id}`,
    });
    expect(operation).toMatchObject({
      state: 'open',
      contractId: contract?.id,
      url: opened.url,
    });
    expect(await contractEvents(expert.id)).toEqual([
      {
        type: 'contract.sent',
        subjectId: contract?.id,
        payload: { operationId: operation?.id, templateVersionId: versionId },
      },
    ]);
  });

  it('two prepared starts save one contract, and the second waits for the user lock', async () => {
    const expert = await makeExpert();
    await addApplication(expert.id);
    await openSteps(expert.id);
    // Both have prepared new work before either one can save it.
    const secondPrepared = latch();
    const [first, second] = await lockRace(database, {
      first: (db) =>
        startContract(
          beforeWrite(providerDeps(db), 2, () => secondPrepared.promise),
          expert.id,
        ),
      pauseAfter: userForUpdate,
      skipMatches: 1,
      userId: expert.id,
      second: (db, firstPaused) =>
        startContract(
          beforeWrite(providerDeps(db), 2, () => {
            secondPrepared.resolve();
            return firstPaused;
          }),
          expert.id,
        ),
      startSecondEarly: true,
      waitsOn: userForUpdate,
    });
    expect(first).toEqual(second);
    expect(await savedContracts(expert.id)).toMatchObject([{ status: 'sent', offerId: null }]);
    expect(await operations(expert.id)).toHaveLength(1);
    expect(await contractEvents(expert.id)).toHaveLength(1);
  });
});

describe('signing', () => {
  it('saves real PDF text for task GBP, case EUR and INR, matching the saved contract', async () => {
    const expert = await makeExpert();
    for (const [minor, currency, unit] of [
      [1_250, 'GBP', 'task'],
      [4_500, 'EUR', 'case'],
      [75_000, 'INR', 'hour'],
    ] as const) {
      const application = await addApplication(expert.id);
      await acceptOffer(database.db, application.id, minor, currency, unit);
    }
    const { contract, operation, ref } = await started(expert.id);
    expect(contract.offerId).toBeNull();
    const envelope = await fakeESign().getEnvelope(ref);
    const rendered = renderMsa(contract.mergeData);
    expect(envelope).toMatchObject({
      contractText: rendered.contractText,
      html: rendered.html,
      signer: { name: LEGAL_NAME, email: expert.email },
    });
    const current = await readSavedOffers(database.db, expert.id);
    expect(contract.mergeData).toMatchObject({ offer_terms: current });
    const texts = [
      `Pay: £12.50 per task (GBP)\nEstimated hours per week: 12\nStart date: 4 January 2027\n${NO_VOLUME_PROMISE}`,
      `Pay: €45 per case (EUR)\nEstimated hours per week: 12\nStart date: 4 January 2027\n${NO_VOLUME_PROMISE}`,
      'Pay: ₹750 per hour (INR)\nEstimated hours per week: 12\nStart date: 4 January 2027',
    ];
    expect(current.map(({ terms }) => agreedTermsText(terms))).toEqual(texts);
    const places = texts.map((text) => rendered.contractText.indexOf(text));
    expect(places).toEqual([...places].sort((a, b) => a - b));
    expect(places).not.toContain(-1);

    await fakeESign().resolve(ref, 'signed');
    await refreshContract(providerDeps(), expert.id);
    const [signed] = await savedContracts(expert.id);
    if (signed?.signedFileId == null) throw new Error('The PDF was not saved');
    const [file] = await database.db.select().from(files).where(eq(files.id, signed.signedFileId));
    if (file === undefined) throw new Error('The file was not saved');
    const bytes = await target.deps.ports.blob.get(file.storageKey);
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    expect(signed).toMatchObject({
      status: 'signed',
      signedSha256: sha256,
      signerName: LEGAL_NAME,
      signerIp: null,
      mergeData: contract.mergeData,
    });
    expect(file).toMatchObject({
      ownerUserId: expert.id,
      kind: 'contract',
      sha256,
      sizeBytes: bytes.length,
      contentType: 'application/pdf',
    });
    const pages = await readPdfPages(bytes);
    const drawn = normaliseSpaces(
      pages.flatMap((page) => page.drawn.map(({ text }) => text)).join(' '),
    );
    for (const text of [...texts, KEPT_SEPARATELY]) {
      expect(drawn).toContain(normaliseSpaces(text));
    }
    expect(await operations(expert.id)).toMatchObject([
      { id: operation.id, state: 'approved', url: null },
    ]);
    const steps = await database.db
      .select({ status: applicationSteps.status })
      .from(applicationSteps)
      .innerJoin(applications, eq(applications.id, applicationSteps.applicationId))
      .where(eq(applications.expertId, expert.id));
    expect(steps.map(({ status }) => status)).toEqual(['passed', 'passed', 'passed']);
    expect((await contractEvents(expert.id)).map(({ type }) => type)).toEqual([
      'contract.sent',
      'contract.signed',
    ]);
    const proof = await readMyProof(database.db, expert.id, { signingAvailable: true });
    expect(proof.contract).toMatchObject({ state: 'current', signedContractId: signed.id });

    await refreshContract(providerDeps(), expert.id);
    expect(await savedContracts(expert.id)).toEqual([signed]);
    await expect(startContract(providerDeps(), expert.id)).rejects.toMatchObject({
      reason: 'step_done',
    });

    // Only the owner can open it, and normal cleanup keeps it.
    const other = await makeExpert();
    for (const [email, status] of [
      [expert.email, 200],
      [other.email, 404],
    ] as const) {
      const browser = new TestBrowser(target);
      await browser.signIn('expert', email);
      const view = await browser.mutate('expert', 'files.viewContractPdf', {
        contractId: signed.id,
      });
      expect(view.status).toBe(status);
    }
    const clean = vi.spyOn(fakeESign(), 'cleanup');
    const handle = buildJobHandlers(target.deps)['pipeline.cleanup_provider'];
    await handle?.(
      { operationId: operation.id },
      { jobId: newId(), messageId: newId(), attempt: 1 },
    );
    expect(clean.mock.calls).toEqual([[operation.id, { retainPdfKey: file.storageKey }]]);
    expect(await target.deps.ports.blob.head(file.storageKey)).toBeDefined();
  });

  it('is not signed if the PDF is missing, the wrong type or not a PDF', async () => {
    const expert = await makeExpert();
    await addApplication(expert.id);
    const { contract, operation, ref } = await started(expert.id);
    const { signedPdfKey: key } = await fakeESign().resolve(ref, 'signed');
    if (key === undefined) throw new Error('Missing PDF');
    const { blob } = target.deps.ports;
    const pdf = await blob.get(key);
    const breakages = [
      () => blob.delete(key),
      () => blob.put(key, pdf, 'text/plain'),
      () => blob.put(key, Buffer.from('not a pdf'), 'application/pdf'),
    ];
    for (const breakIt of breakages) {
      await breakIt();
      await expect(refreshContract(providerDeps(), expert.id)).rejects.toMatchObject({
        reason: 'provider_unavailable',
      });
      expect(await savedContracts(expert.id)).toEqual([contract]);
      expect(await operations(expert.id)).toEqual([operation]);
    }
    vi.spyOn(fakeESign(), 'getStatus').mockResolvedValueOnce({ status: 'signed' });
    await expect(refreshContract(providerDeps(), expert.id)).rejects.toMatchObject({
      reason: 'provider_unavailable',
    });
    await blob.put(key, pdf, 'application/pdf');
    await refreshContract(providerDeps(), expert.id);
    expect(await savedContracts(expert.id)).toMatchObject([{ status: 'signed' }]);
  });

  it('marks a returned contract as waiting once, over HTTP', async () => {
    const expert = await makeExpert();
    await addApplication(expert.id);
    await started(expert.id);
    const browser = new TestBrowser(target);
    await browser.signIn('expert', expert.email);
    const refresh = (extra = {}) =>
      browser.mutate('expert', 'onboarding.refreshContract', {
        expectedExpertId: expert.id,
        ...extra,
      });
    const first = await refresh();
    expect(first.data).toMatchObject({ state: 'waiting', nextAction: 'check_again' });
    const saved = await operations(expert.id);
    expect((await refresh()).data).toEqual(first.data);
    expect(await operations(expert.id)).toEqual(saved);
    expect((await refresh({ expertId: expert.id })).status).toBe(400);
    const ops = await insertAccount(database.db, 'ops');
    const opsBrowser = new TestBrowser(target);
    await opsBrowser.signIn('ops', ops.email);
    for (const path of ['startContract', 'refreshContract']) {
      expect((await opsBrowser.mutate('ops', `onboarding.${path}`)).status).toBe(403);
      expect((await new TestBrowser(target).mutate('expert', `onboarding.${path}`)).status).toBe(
        401,
      );
    }
  });

  it.each([
    { winner: 'signed', loser: 'declined', state: 'approved' },
    { winner: 'declined', loser: 'signed', state: 'rejected' },
  ] as const)('keeps $winner when it is saved before $loser', async ({ winner, loser, state }) => {
    const expert = await makeExpert();
    await addApplication(expert.id);
    const { ref } = await started(expert.id);
    const { signedPdfKey } = await fakeESign().resolve(ref, 'signed');
    const answerWith = (status: 'signed' | 'declined') => (db: Db) => {
      const deps = providerDeps(db);
      deps.ports.esign = {
        createEnvelope: () => Promise.reject(new Error('Unexpected create')),
        cleanup: () => Promise.reject(new Error('Unexpected cleanup')),
        getStatus: () =>
          Promise.resolve(status === 'signed' ? { status, signedPdfKey } : { status }),
      };
      return saveAnswer(deps, expert.id);
    };
    await lockRace(database, {
      first: answerWith(winner),
      pauseAfter: userForUpdate,
      userId: expert.id,
      second: answerWith(loser),
      waitsOn: userForUpdate,
    });
    expect(await savedContracts(expert.id)).toMatchObject([{ status: winner }]);
    expect(await operations(expert.id)).toMatchObject([{ state, url: null }]);
    expect((await contractEvents(expert.id)).slice(1).map(({ type }) => type)).toEqual([
      `contract.${winner}`,
    ]);
    const saved = await database.db.select().from(files).where(eq(files.ownerUserId, expert.id));
    expect(saved).toHaveLength(winner === 'signed' ? 1 : 0);
  });
});

/** What the offers module does: lock everything, save the new terms, then report the change. */
async function changeTerms(db: Db, expertId: string, applicationId: string) {
  const { applicationLifecycle } = target.deps.seams;
  return retryingWrite(db)(async (tx) => {
    const ids = await lockExpertWork(tx, applicationLifecycle, { expertId });
    await tx
      .update(offers)
      .set({ status: 'withdrawn' })
      .where(and(eq(offers.applicationId, applicationId), eq(offers.status, 'accepted')));
    await acceptOffer(tx, applicationId, 9_900, 'GBP', 'hour');
    const changed = await termsChanged(tx, readSavedOffers, { expertId });
    if (changed) await advanceAll(tx, applicationLifecycle, expertId, ids);
    return changed;
  });
}

describe('when accepted terms change', () => {
  it.each(['not answered', 'signed but not saved'] as const)(
    'never voids a sent contract that is %s, and still saves its signature',
    async (answer) => {
      const { expert, first } = await makeTwoApplications();
      const { contract, operation, ref } = await started(expert.id);
      if (answer !== 'not answered') await fakeESign().resolve(ref, 'signed');
      expect(await changeTerms(database.db, expert.id, first.id)).toBe(false);
      expect(await startContract(providerDeps(), expert.id)).toEqual({
        operationId: operation.id,
        url: operation.url,
      });
      expect(await savedContracts(expert.id)).toEqual([contract]);
      expect(await operations(expert.id)).toEqual([operation]);
      expect(await cleanups(operation.id)).toEqual([]);

      if (answer === 'not answered') await fakeESign().resolve(ref, 'signed');
      await refreshContract(providerDeps(), expert.id);
      expect(await savedContracts(expert.id)).toMatchObject([
        { id: contract.id, status: 'signed', mergeData: contract.mergeData },
      ]);
      const drawn = await readSignedText(expert.id);
      expect(drawn).toContain(OLD_PAY);
      expect(drawn).not.toContain(NEW_PAY);
    },
  );

  it.each(['link', 'change'] as const)(
    'keeps a sent link, or replaces unsent work, when the %s gets the user lock first',
    async (winner) => {
      const { expert, first } = await makeTwoApplications();
      const operation = await loseFirstReply(expert.id);
      // The reply has already arrived. The fake would need the same user lock to make it.
      const [draft] = await savedContracts(expert.id);
      if (draft === undefined) throw new Error('Missing contract');
      const created = await fakeESign().createEnvelope({
        operationId: operation.id,
        contractId: draft.id,
        ...renderMsa(draft.mergeData),
        signer: readSigner(draft.mergeData),
        returnUrl: new URL('/onboarding', target.deps.env.EXPERT_APP_URL).href,
      });
      const link = (db: Db) => {
        const deps = providerDeps(db);
        deps.ports.esign = {
          createEnvelope: () => Promise.resolve(created),
          getStatus: () => Promise.reject(new Error('Unexpected status')),
          cleanup: () => Promise.reject(new Error('Unexpected cleanup')),
        };
        return refusalOf(openContract(deps, operation, { id: expert.id, role: 'expert' }));
      };
      const change = (db: Db) => changeTerms(db, expert.id, first.id);
      const results = await lockRace<unknown, unknown>(database, {
        first: winner === 'link' ? link : change,
        pauseAfter: userForUpdate,
        userId: expert.id,
        second: winner === 'link' ? change : link,
        waitsOn: userForUpdate,
      });
      if (winner === 'link') {
        expect(results).toEqual(['accepted', false]);
        expect(await savedContracts(expert.id)).toMatchObject([{ id: draft.id, status: 'sent' }]);
        expect(await operations(expert.id)).toMatchObject([{ state: 'open' }]);
        expect(await cleanups(operation.id)).toEqual([]);
        return;
      }
      expect(results).toEqual([true, 'stale_state']);
      expect(await savedContracts(expert.id)).toMatchObject([
        { id: draft.id, status: 'voided', esignReference: null },
      ]);
      expect(await operations(expert.id)).toMatchObject([{ state: 'cancelled', url: null }]);
      expect((await cleanups(operation.id)).length).toBeGreaterThan(0);
      await expectNextSigned(expert.id, [OTHER_PAY, NEW_PAY], [OLD_PAY]);
    },
  );

  it('keeps matching work, and replaces unsent work that is out of date', async () => {
    const expert = await makeExpert();
    const application = await addApplication(expert.id);
    await acceptOffer(database.db, application.id, 1_000, 'GBP', 'hour');
    const operation = await loseFirstReply(expert.id);
    const [contract] = await savedContracts(expert.id);
    if (contract === undefined) throw new Error('Missing contract');
    const unchanged = await retryingWrite(database.db)((tx) =>
      lockExpertWork(tx, target.deps.seams.applicationLifecycle, { expertId: expert.id }).then(() =>
        termsChanged(tx, readSavedOffers, { expertId: expert.id }),
      ),
    );
    expect(unchanged).toBe(false);
    expect(await operations(expert.id)).toEqual([operation]);

    expect(await changeTerms(database.db, expert.id, application.id)).toBe(true);
    expect(await savedContracts(expert.id)).toMatchObject([
      { id: contract.id, status: 'voided', voidReason: 'terms_changed' },
    ]);
    expect(await operations(expert.id)).toMatchObject([{ state: 'cancelled', url: null }]);
    expect(await cleanups(operation.id)).toHaveLength(1);
    expect((await contractEvents(expert.id)).at(-1)).toEqual({
      type: 'contract.voided',
      subjectId: contract.id,
      payload: { operationId: operation.id, cause: 'terms_changed' },
    });
    const [step] = await database.db
      .select({ status: applicationSteps.status })
      .from(applicationSteps)
      .where(eq(applicationSteps.id, application.stepId));
    expect(step?.status).toBe('available');

    const next = await started(expert.id);
    expect(next.operation.id).not.toBe(operation.id);
    expect(renderMsa(next.contract.mergeData).contractText).toContain(
      'Pay: £99 per hour (GBP)\nEstimated hours per week: 12\nStart date: 4 January 2027',
    );
  });

  it.each(['signature', 'change'] as const)(
    'keeps one consistent result when the %s gets the user lock first',
    async (winner) => {
      const expert = await makeExpert();
      const application = await addApplication(expert.id);
      await acceptOffer(database.db, application.id, 1_000, 'GBP', 'hour');
      const { contract, operation, ref } = await started(expert.id);
      const { signedPdfKey } = await fakeESign().resolve(ref, 'signed');
      if (signedPdfKey === undefined) throw new Error('Missing PDF');
      const pdf = await target.deps.ports.blob.get(signedPdfKey);
      const sha256 = createHash('sha256').update(pdf).digest('hex');
      const sign = (db: Db) => refusalOf(saveAnswer(providerDeps(db), expert.id));
      const change = (db: Db) => changeTerms(db, expert.id, application.id);
      const results = await lockRace<unknown, unknown>(database, {
        first: winner === 'signature' ? sign : change,
        pauseAfter: userForUpdate,
        userId: expert.id,
        second: winner === 'signature' ? change : sign,
        waitsOn: userForUpdate,
      });
      expect(results).toEqual(winner === 'signature' ? ['accepted', false] : [false, 'accepted']);
      expect(await savedContracts(expert.id)).toMatchObject([
        {
          id: contract.id,
          status: 'signed',
          mergeData: contract.mergeData,
          esignReference: ref,
          signedSha256: sha256,
        },
      ]);
      expect(await operations(expert.id)).toMatchObject([{ id: operation.id, state: 'approved' }]);
      expect(await cleanups(operation.id)).toEqual([]);
      const saved = await database.db.select().from(files).where(eq(files.ownerUserId, expert.id));
      expect(saved).toMatchObject([{ storageKey: signedPdfKey, sha256 }]);
      expect(saved).toHaveLength(1);
    },
  );
});

/** Leaves the work unsent: the provider saved it, but its reply never arrived. */
async function loseFirstReply(expertId: string) {
  const create = fakeESign().createEnvelope.bind(fakeESign());
  vi.spyOn(fakeESign(), 'createEnvelope').mockImplementationOnce(async (input) => {
    await create(input);
    throw new Error('lost reply');
  });
  expect(await refusalOf(startContract(providerDeps(), expertId))).toBe('provider_unavailable');
  const operation = (await operations(expertId)).at(-1);
  if (operation?.state !== 'creating') throw new Error('The work is not unsent');
  return operation;
}

/** What closing an application does: save its status, then cancel, then update the others. */
async function closeApplication(db: Db, expertId: string, applicationId: string) {
  const { applicationLifecycle } = target.deps.seams;
  return retryingWrite(db)(async (tx) => {
    const ids = await lockExpertWork(tx, applicationLifecycle, { expertId });
    await saveClosed(tx, applicationId);
    const changed = await createProviderWork(readSavedOffers).cancelProviderWork(tx, {
      expertId,
      applicationId,
    });
    if (changed) {
      const others = ids.filter((id) => id !== applicationId);
      await advanceAll(tx, applicationLifecycle, expertId, others);
    }
    return changed;
  });
}

const saveClosed = (db: Db | Tx, applicationId: string) =>
  db
    .update(applications)
    .set({ status: 'declined', decidedAt: new Date() })
    .where(eq(applications.id, applicationId));

/** Only saves the new terms. It never reports them, so the next write must notice by itself. */
async function saveReplaced(applicationId: string) {
  await database.db
    .update(offers)
    .set({ status: 'withdrawn' })
    .where(and(eq(offers.applicationId, applicationId), eq(offers.status, 'accepted')));
  await acceptOffer(database.db, applicationId, 9_900, 'GBP', 'hour');
}

const OLD_PAY = '£10 per hour (GBP)';
const OTHER_PAY = '€45 per case (EUR)';
const NEW_PAY = '£99 per hour (GBP)';

/** Two applications with agreed terms. Only the first one's terms change in these tests. */
async function makeTwoApplications() {
  const expert = await makeExpert();
  const first = await addApplication(expert.id);
  const second = await addApplication(expert.id);
  await acceptOffer(database.db, first.id, 1_000, 'GBP', 'hour');
  await acceptOffer(database.db, second.id, 4_500, 'EUR', 'case');
  return { expert, first, second };
}

const stepStatus = async (stepId: string) =>
  (
    await database.db
      .select({ status: applicationSteps.status })
      .from(applicationSteps)
      .where(eq(applicationSteps.id, stepId))
  )[0]?.status;

async function readSignedText(expertId: string) {
  const [file] = await database.db.select().from(files).where(eq(files.ownerUserId, expertId));
  if (file === undefined) throw new Error('The PDF was not saved');
  const pages = await readPdfPages(await target.deps.ports.blob.get(file.storageKey));
  return normaliseSpaces(pages.flatMap((page) => page.drawn.map(({ text }) => text)).join(' '));
}

/** Signs a new contract, and checks its saved terms, its text and its PDF. */
async function expectNextSigned(expertId: string, includes: string[], excludes: string[]) {
  const current = await readSavedOffers(database.db, expertId);
  const { contract, ref } = await started(expertId);
  expect(contract.mergeData).toMatchObject({ offer_terms: current });
  const { contractText } = renderMsa(contract.mergeData);
  expect((await fakeESign().getEnvelope(ref))?.contractText).toBe(contractText);
  await fakeESign().resolve(ref, 'signed');
  await refreshContract(providerDeps(), expertId);
  const signed = (await savedContracts(expertId)).find(({ id }) => id === contract.id);
  expect(signed).toMatchObject({ status: 'signed', mergeData: contract.mergeData });
  const drawn = await readSignedText(expertId);
  for (const text of includes) {
    expect(contractText).toContain(text);
    expect(drawn).toContain(text);
  }
  for (const text of excludes) {
    expect(contractText).not.toContain(text);
    expect(drawn).not.toContain(text);
  }
}

/** Holds the user row, and saves the change from another connection while `work` waits for it. */
async function changeWhileWaiting<T>(
  expertId: string,
  change: () => Promise<unknown>,
  work: (db: Db) => Promise<T>,
): Promise<T> {
  const [, result] = await lockRace(database, {
    first: (db) => db.transaction((tx) => lockExpertsForPersonalData(tx, [expertId])),
    pauseAfter: userForUpdate,
    userId: expertId,
    inspectWhileBlocked: async () => {
      await change();
    },
    second: work,
    waitsOn: userForUpdate,
  });
  return result;
}

const refusalOf = (work: Promise<unknown>) =>
  work.then(
    () => 'accepted',
    (error: unknown) => (error instanceof AppError ? error.reason : error),
  );

describe('when terms change without being reported', () => {
  const changes = {
    closing: { next: [OTHER_PAY] },
    replacing: { next: [OTHER_PAY, NEW_PAY] },
  };
  const applyChange = (kind: keyof typeof changes, applicationId: string): Promise<unknown> =>
    kind === 'closing'
      ? saveClosed(database.db, applicationId).execute()
      : saveReplaced(applicationId);

  async function expectVoided(
    expertId: string,
    operationId: string,
    mergeData: unknown,
    cause: 'terms_changed' | 'application_closed' = 'terms_changed',
  ) {
    expect((await savedContracts(expertId))[0]).toMatchObject({
      status: 'voided',
      voidReason: cause,
      mergeData,
      signedFileId: null,
    });
    expect(await readOperation(database.db, operationId)).toMatchObject({
      state: 'cancelled',
      url: null,
    });
    expect((await cleanups(operationId)).length).toBeGreaterThan(0);
    expect(await database.db.select().from(files).where(eq(files.ownerUserId, expertId))).toEqual(
      [],
    );
    expect((await contractEvents(expertId)).at(-1)).toMatchObject({
      type: 'contract.voided',
      payload: { operationId, cause },
    });
  }

  it.each(['closing', 'replacing'] as const)(
    'starting again after %s voids unsent work, commits that, and refuses',
    async (kind) => {
      const { expert, first, second } = await makeTwoApplications();
      const operation = await loseFirstReply(expert.id);
      const [contract] = await savedContracts(expert.id);
      expect(renderMsa(contract?.mergeData).contractText).toContain(OLD_PAY);
      await applyChange(kind, first.id);
      expect(await refusalOf(startContract(providerDeps(), expert.id))).toBe('stale_state');
      await expectVoided(expert.id, operation.id, contract?.mergeData);
      expect(await operations(expert.id)).toHaveLength(1);
      expect(await stepStatus(second.stepId)).toBe('available');
      await expectNextSigned(expert.id, changes[kind].next, [OLD_PAY]);
    },
  );

  it.each(
    (['closing', 'replacing'] as const).flatMap((kind) =>
      (['start', 'signature'] as const).map((waiter) => ({ kind, waiter })),
    ),
  )('keeps a sent contract for a $waiter that waits during $kind', async ({ kind, waiter }) => {
    const { expert, first } = await makeTwoApplications();
    const { contract, operation, ref } = await started(expert.id);
    if (waiter === 'signature') await fakeESign().resolve(ref, 'signed');
    const result = await changeWhileWaiting<unknown>(
      expert.id,
      () => applyChange(kind, first.id),
      (db) =>
        waiter === 'start'
          ? startContract(providerDeps(db), expert.id)
          : refusalOf(saveAnswer(providerDeps(db), expert.id)),
    );
    expect(result).toEqual(
      waiter === 'start' ? { operationId: operation.id, url: operation.url } : 'accepted',
    );
    expect(await savedContracts(expert.id)).toMatchObject([
      {
        id: contract.id,
        status: waiter === 'start' ? 'sent' : 'signed',
        mergeData: contract.mergeData,
      },
    ]);
    expect(await cleanups(operation.id)).toEqual([]);
  });

  it.each(['closing', 'replacing'] as const)(
    'a first start that was waiting during %s only uses the new terms',
    async (kind) => {
      const { expert, first } = await makeTwoApplications();
      await changeWhileWaiting(
        expert.id,
        () => applyChange(kind, first.id),
        (db) => startContract(providerDeps(db), expert.id),
      );
      const [contract, ...others] = await savedContracts(expert.id);
      expect(others).toEqual([]);
      expect(contract?.mergeData).toMatchObject({
        offer_terms: await readSavedOffers(database.db, expert.id),
      });
      await expectNextSigned(expert.id, changes[kind].next, [OLD_PAY]);
    },
  );

  it.each(['closing', 'replacing'] as const)(
    'does not save a link if %s happens while the provider replies',
    async (kind) => {
      const { expert, first } = await makeTwoApplications();
      const create = fakeESign().createEnvelope.bind(fakeESign());
      vi.spyOn(fakeESign(), 'createEnvelope').mockImplementationOnce(async (input) => {
        const created = await create(input);
        await applyChange(kind, first.id);
        return created;
      });
      expect(await refusalOf(startContract(providerDeps(), expert.id))).toBe('stale_state');
      const [contract] = await savedContracts(expert.id);
      const [operation] = await operations(expert.id);
      await expectVoided(expert.id, operation?.id ?? '', contract?.mergeData);
      await expectNextSigned(expert.id, changes[kind].next, [OLD_PAY]);
    },
  );

  it.each(['closing', 'replacing'] as const)(
    'a retry after a lost reply and %s never reuses the old contract',
    async (kind) => {
      const { expert, first } = await makeTwoApplications();
      const create = fakeESign().createEnvelope.bind(fakeESign());
      vi.spyOn(fakeESign(), 'createEnvelope').mockImplementationOnce(async (input) => {
        await create(input);
        throw new Error('lost reply');
      });
      expect(await refusalOf(startContract(providerDeps(), expert.id))).toBe(
        'provider_unavailable',
      );
      const [contract] = await savedContracts(expert.id);
      const [operation] = await operations(expert.id);
      if (operation === undefined) throw new Error('Missing operation');
      await applyChange(kind, first.id);
      expect(await refusalOf(startContract(providerDeps(), expert.id))).toBe('stale_state');
      await expectVoided(expert.id, operation.id, contract?.mergeData);
      // The old create is sent again, or its reply arrives late.
      expect(
        await refusalOf(openContract(providerDeps(), operation, { id: expert.id, role: 'expert' })),
      ).not.toBe('accepted');
      await expectVoided(expert.id, operation.id, contract?.mergeData);
      await expectNextSigned(expert.id, changes[kind].next, [OLD_PAY]);
    },
  );

  it('refuses a late signature after a void, closes its links and deletes its PDF', async () => {
    const { expert, first, second } = await makeTwoApplications();
    const other = await makeExpert();
    const { contract, operation, ref } = await started(expert.id);
    const [browser, otherBrowser] = [new TestBrowser(target), new TestBrowser(target)];
    await browser.signIn('expert', expert.email);
    await otherBrowser.signIn('expert', other.email);
    const open = (as: TestBrowser) =>
      as.query('expert', 'fakeProviders.esign.get', { ref }).then(({ status }) => status);
    expect([await open(browser), await open(otherBrowser)]).toEqual([200, 404]);

    const { signedPdfKey } = await fakeESign().resolve(ref, 'signed');
    if (signedPdfKey === undefined) throw new Error('Missing PDF');
    const deps = providerDeps();
    deps.ports.esign = {
      createEnvelope: () => Promise.reject(new Error('Unexpected create')),
      cleanup: () => Promise.reject(new Error('Unexpected cleanup')),
      getStatus: async () => {
        // Only closing the last application that needs it voids a sent contract.
        expect(await closeApplication(database.db, expert.id, first.id)).toBe(false);
        expect(await closeApplication(database.db, expert.id, second.id)).toBe(true);
        return { status: 'signed', signedPdfKey };
      },
    };
    expect(await refusalOf(refreshContract(deps, expert.id))).toBe('stale_state');
    await expectVoided(expert.id, operation.id, contract.mergeData, 'application_closed');

    expect([await open(browser), await open(otherBrowser)]).toEqual([404, 404]);
    for (const path of ['sign', 'decline']) {
      const answer = await browser.mutate('expert', `fakeProviders.esign.${path}`, {
        ref,
        answerId: newId(),
        ...(path === 'sign' ? { signature: LEGAL_NAME } : {}),
      });
      expect(answer.status, path).toBe(404);
    }
    expect(await target.deps.ports.blob.head(signedPdfKey)).toBeDefined();
    const handle = buildJobHandlers(target.deps)['pipeline.cleanup_provider'];
    for (let i = 0; i < 2; i += 1) {
      await handle?.(
        { operationId: operation.id },
        { jobId: newId(), messageId: newId(), attempt: 1 },
      );
      expect(await target.deps.ports.blob.head(signedPdfKey)).toBeUndefined();
    }
  });

  it.each(['signature', 'closing'] as const)(
    'with two applications, keeps one consistent result when %s gets the user lock first',
    async (winner) => {
      const { expert, first, second } = await makeTwoApplications();
      const { contract, operation, ref } = await started(expert.id);
      await fakeESign().resolve(ref, 'signed');
      const sign = (db: Db) => refusalOf(saveAnswer(providerDeps(db), expert.id));
      const close = (db: Db) => closeApplication(db, expert.id, first.id);
      const results = await lockRace<unknown, unknown>(database, {
        first: winner === 'signature' ? sign : close,
        pauseAfter: userForUpdate,
        userId: expert.id,
        second: winner === 'signature' ? close : sign,
        waitsOn: userForUpdate,
      });
      // The other application still needs the contract, so closing one keeps it.
      expect(results).toEqual(winner === 'signature' ? ['accepted', false] : [false, 'accepted']);
      const [signed] = await savedContracts(expert.id);
      expect(signed).toMatchObject({ status: 'signed', mergeData: contract.mergeData });
      const drawn = await readSignedText(expert.id);
      for (const text of [OLD_PAY, OTHER_PAY]) expect(drawn).toContain(text);
      // Later changes never touch what was signed.
      expect(await changeTerms(database.db, expert.id, second.id)).toBe(false);
      expect(await savedContracts(expert.id)).toEqual([signed]);
      expect(await readSignedText(expert.id)).toBe(drawn);
      expect(await cleanups(operation.id)).toEqual([]);
    },
  );

  it('saves a decline after the terms change, and it cannot be started again', async () => {
    const { expert, first, second } = await makeTwoApplications();
    const { contract, operation, ref } = await started(expert.id);
    await fakeESign().resolve(ref, 'declined');
    await applyChange('closing', first.id);
    await refreshContract(providerDeps(), expert.id);
    expect(await savedContracts(expert.id)).toMatchObject([
      { id: contract.id, status: 'declined', mergeData: contract.mergeData },
    ]);
    expect(await readOperation(database.db, operation.id)).toMatchObject({ state: 'rejected' });
    expect(await stepStatus(second.stepId)).toBe('failed');
    expect(await refusalOf(startContract(providerDeps(), expert.id))).toBe('step_locked');
    expect(await operations(expert.id)).toHaveLength(1);
  });

  it('must be told after the closed status is saved', async () => {
    const { expert, first } = await makeTwoApplications();
    const { contract } = await started(expert.id);
    const early = retryingWrite(database.db)(async (tx) => {
      await lockExpertWork(tx, target.deps.seams.applicationLifecycle, { expertId: expert.id });
      return createProviderWork(readSavedOffers).cancelProviderWork(tx, {
        expertId: expert.id,
        applicationId: first.id,
      });
    });
    await expect(early).rejects.toThrow('Save the closed status first');
    expect(await savedContracts(expert.id)).toEqual([contract]);
  });
});

describe('closing an application', () => {
  it('cancels unfinished work only when no other application needs it', async () => {
    const expert = await makeExpert();
    const first = await addApplication(expert.id);
    const second = await addApplication(expert.id);
    const { contract, operation } = await started(expert.id);
    expect(await closeApplication(database.db, expert.id, first.id)).toBe(false);
    expect(await operations(expert.id)).toEqual([operation]);
    expect(await closeApplication(database.db, expert.id, second.id)).toBe(true);
    expect(await savedContracts(expert.id)).toMatchObject([
      { id: contract.id, status: 'voided', voidReason: 'application_closed' },
    ]);
    expect(await cleanups(operation.id)).toHaveLength(1);
    expect(await closeApplication(database.db, expert.id, second.id)).toBe(false);
  });

  it('keeps a renewal that a ready application needs', async () => {
    const expert = await makeExpert();
    const ready = await addApplication(expert.id);
    const closing = await addApplication(expert.id);
    await database.db
      .update(applications)
      .set({ status: 'ready' })
      .where(eq(applications.id, ready.id));
    const { operation } = await started(expert.id);
    expect(await closeApplication(database.db, expert.id, closing.id)).toBe(false);
    expect(await operations(expert.id)).toEqual([operation]);
  });

  it.each(['result', 'closing'] as const)(
    'either keeps the identity result or cancels it when %s gets the user lock first',
    async (winner) => {
      const expert = await makeExpert();
      const application = await addApplication(expert.id);
      // A job without an identity step still needs identity proof.
      await startIdentity(providerDeps(), expert.id);
      const [live] = await operations(expert.id);
      if (live === undefined) throw new Error('Missing operation');
      // It has passed its first account check, so its next user lock is for saving.
      const save = (db: Db) => {
        const deps = providerDeps(db);
        deps.ports.identity = {
          createSession: () => Promise.reject(new Error('Unexpected create')),
          cleanup: () => Promise.reject(new Error('Unexpected cleanup')),
          getResult: () => Promise.resolve({ status: 'approved' }),
        };
        return checkIdentity(deps, live, { id: expert.id, role: 'expert' });
      };
      const close = (db: Db) =>
        closeApplication(db, expert.id, application.id).then(() => undefined);
      await lockRace<void, void>(database, {
        first: winner === 'result' ? save : close,
        pauseAfter: userForUpdate,
        userId: expert.id,
        second: winner === 'result' ? close : save,
        waitsOn: userForUpdate,
      });
      const state = winner === 'result' ? 'approved' : 'cancelled';
      const [operation] = await operations(expert.id);
      expect(operation).toMatchObject({ kind: 'identity', state, url: null });
      const checks = await database.db
        .select({ status: identityVerifications.status })
        .from(identityVerifications)
        .where(eq(identityVerifications.expertId, expert.id));
      expect(checks).toEqual([{ status: state }]);
      expect(await cleanups(operation?.id ?? '')).toHaveLength(winner === 'result' ? 0 : 1);
    },
  );

  it.each(['signature', 'closing'] as const)(
    'either keeps the signed PDF or cancels it when %s gets the user lock first',
    async (winner) => {
      const expert = await makeExpert();
      const application = await addApplication(expert.id);
      const { operation, ref } = await started(expert.id);
      await fakeESign().resolve(ref, 'signed');
      const sign = (db: Db) => refusalOf(saveAnswer(providerDeps(db), expert.id));
      const close = (db: Db) => closeApplication(db, expert.id, application.id);
      const results = await lockRace<unknown, unknown>(database, {
        first: winner === 'signature' ? sign : close,
        pauseAfter: userForUpdate,
        userId: expert.id,
        second: winner === 'signature' ? close : sign,
        waitsOn: userForUpdate,
      });
      expect(results).toEqual(winner === 'signature' ? ['accepted', false] : [true, 'stale_state']);
      expect(await savedContracts(expert.id)).toMatchObject([
        { status: winner === 'signature' ? 'signed' : 'voided' },
      ]);
      expect((await readOperation(database.db, operation.id))?.state).toBe(
        winner === 'signature' ? 'approved' : 'cancelled',
      );
    },
  );
});

describe('a project test after the contract', () => {
  async function makeSignedTest() {
    const { db } = database;
    const expert = await makeExpert();
    const application = await addApplication(expert.id);
    await acceptOffer(db, application.id, 1_000, 'GBP', 'hour');
    const { assessment, version } = await makeAssessment(db, application.opsId);
    const jobStep = await makeJobStep(db, application.jobId, 2, 'project_test', assessment.id);
    const step = await makeApplicationStep(db, application, jobStep.id);
    const { ref } = await started(expert.id);
    await fakeESign().resolve(ref, 'signed');
    const attemptId = newId();
    const gradedAt = new Date();
    await db.insert(assessmentAttempts).values({
      id: attemptId,
      expertId: expert.id,
      assessmentId: assessment.id,
      assessmentVersionId: version.id,
      applicationId: application.id,
      applicationStepId: step.id,
      attemptNumber: 1,
      status: 'graded',
      startedAt: gradedAt,
      submittedAt: gradedAt,
      gradedAt,
      finalScore: 90,
      passed: true,
    });
    const readStep = async () =>
      (await db.select().from(applicationSteps).where(eq(applicationSteps.id, step.id)))[0];
    return { expert, attemptId, readStep };
  }

  it.each(['signature', 'reconcile'] as const)(
    'matches its saved attempt when %s gets the user lock first',
    async (winner) => {
      const { expert, attemptId, readStep } = await makeSignedTest();
      const sign = (db: Db) => saveAnswer(providerDeps(db), expert.id);
      const reconcile = async (db: Db) => {
        const handle = buildJobHandlers(createTestApp(db).deps)['pipeline.reconcile_attempt'];
        if (handle === undefined) throw new Error('Missing reconcile job');
        await handle({ attemptId }, { jobId: newId(), messageId: newId(), attempt: 1 });
      };
      const userForNoKeyUpdate = /select .* from "users" .* for no key update$/i;
      const [first, second, pauseAfter, waitsOn] =
        winner === 'signature'
          ? [sign, reconcile, userForUpdate, userForNoKeyUpdate]
          : [reconcile, sign, userForNoKeyUpdate, userForUpdate];
      await lockRace<void, void>(database, {
        first,
        pauseAfter,
        userId: expert.id,
        second,
        waitsOn,
      });
      expect(await readStep()).toMatchObject({
        status: 'passed',
        resultAttemptId: attemptId,
        score: 90,
      });
    },
  );

  it('uses a result corrected while the signature waits for the user lock', async () => {
    const { expert, attemptId, readStep } = await makeSignedTest();
    await changeWhileWaiting(
      expert.id,
      async () => {
        const corrected = await database.db
          .update(assessmentAttempts)
          .set({ passed: false, finalScore: 10 })
          .where(eq(assessmentAttempts.id, attemptId))
          .returning({ passed: assessmentAttempts.passed });
        expect(corrected).toEqual([{ passed: false }]);
      },
      (db) => saveAnswer(providerDeps(db), expert.id),
    );
    expect(await savedContracts(expert.id)).toMatchObject([{ status: 'signed' }]);
    expect(await readStep()).toMatchObject({
      status: 'failed',
      resultAttemptId: attemptId,
      score: 10,
    });
  });
});

describe('reopening a declined contract', () => {
  it('lets one of two people reopen it, records the retry once, and allows a new one', async () => {
    const expert = await makeExpert();
    const application = await addApplication(expert.id);
    const { operation, ref } = await started(expert.id);
    await fakeESign().resolve(ref, 'declined');
    await refreshContract(providerDeps(), expert.id);
    expect(await stepStatus(application.stepId)).toBe('failed');

    const people = [await insertUser(database.db, 'ops'), await insertUser(database.db, 'ops')];
    const reopen = (index: number) => (db: Db) =>
      refusalOf(
        reopenOperation(providerDeps(db), people[index]?.id ?? '', {
          operationId: operation.id,
          reason: `They asked again, person ${index}`,
        }),
      );
    const results = await lockRace(database, {
      first: reopen(0),
      pauseAfter: userForUpdate,
      userId: expert.id,
      second: reopen(1),
      waitsOn: /select .* from "users" .* for (update|share)$/i,
    });
    expect(results).toEqual(['accepted', 'stale_state']);
    expect(await stepStatus(application.stepId)).toBe('available');
    expect(await operations(expert.id)).toMatchObject([
      { state: 'rejected', reopenedBy: people[0]?.id },
    ]);
    const reopened = await database.db
      .select({ payload: events.payload })
      .from(events)
      .where(and(eq(events.subjectId, application.stepId), eq(events.type, 'step.reopened')));
    expect(reopened).toMatchObject([{ payload: { cause: 'contract_retry' } }]);
    expect((await started(expert.id)).operation.id).not.toBe(operation.id);
  });
});

describe('the signed PDF', () => {
  const signedAnswer = (signedPdfKey: string | undefined) => {
    const deps = providerDeps();
    deps.ports.esign = {
      createEnvelope: () => Promise.reject(new Error('Unexpected create')),
      cleanup: () => Promise.reject(new Error('Unexpected cleanup')),
      getStatus: () => Promise.resolve({ status: 'signed', signedPdfKey }),
    };
    return deps;
  };

  it('is refused if its key is not allowed, already used, or too large', async () => {
    const expert = await makeExpert();
    await addApplication(expert.id);
    const { contract, operation, ref } = await started(expert.id);
    const { signedPdfKey: key } = await fakeESign().resolve(ref, 'signed');
    if (key === undefined) throw new Error('Missing PDF');
    const { blob } = target.deps.ports;
    const refused = async (badKey: string) => {
      expect(await refusalOf(refreshContract(signedAnswer(badKey), expert.id)), badKey).toBe(
        'provider_unavailable',
      );
      expect(await savedContracts(expert.id)).toEqual([contract]);
      expect(await operations(expert.id)).toEqual([operation]);
    };

    const pdf = await blob.get(key);
    for (const badKey of [
      'staging/cv/someone/file',
      'document/contracts/../secret.pdf',
      `document/contracts/${newId()}.txt`,
      `other/${key}`,
    ]) {
      await blob.put(badKey, pdf, 'application/pdf').catch(() => undefined);
      await refused(badKey);
    }

    const head = vi.spyOn(blob, 'head').mockResolvedValueOnce({
      contentType: 'application/pdf',
      sizeBytes: 10 * 1024 * 1024 + 1,
    });
    const get = vi.spyOn(blob, 'get');
    await refused(key);
    expect(head).toHaveBeenCalled();
    expect(get).not.toHaveBeenCalled();

    const other = await makeExpert();
    await database.db.insert(files).values({
      ownerUserId: other.id,
      kind: 'contract',
      storageKey: key,
      contentType: 'application/pdf',
      sizeBytes: pdf.length,
      uploadedAt: new Date(),
    });
    await refused(key);
  });

  it('is checked in the worker, without a transaction, and must be valid', async () => {
    const expert = await makeExpert();
    await addApplication(expert.id);
    const { contract, ref } = await started(expert.id);
    const { signedPdfKey: key } = await fakeESign().resolve(ref, 'signed');
    if (key === undefined) throw new Error('Missing PDF');
    const pdf = await target.deps.ports.blob.get(key);
    vi.mocked(verifyUploadInWorker).mockClear();
    vi.mocked(verifyUploadInWorker).mockImplementationOnce(async () => {
      // Fails straight away if a transaction still holds the user row.
      await database.db.transaction((tx) =>
        tx
          .select({ id: users.id })
          .from(users)
          .where(eq(users.id, expert.id))
          .for('update', { noWait: true }),
      );
      return 'encrypted_pdf';
    });
    expect(await refusalOf(refreshContract(providerDeps(), expert.id))).toBe(
      'provider_unavailable',
    );
    expect(await savedContracts(expert.id)).toEqual([contract]);

    await refreshContract(providerDeps(), expert.id);
    expect(await savedContracts(expert.id)).toMatchObject([{ status: 'signed' }]);
    const calls = vi.mocked(verifyUploadInWorker).mock.calls;
    expect(calls).toHaveLength(2);
    for (const [body, type, size] of calls) {
      expect(Buffer.from(body).equals(Buffer.from(pdf))).toBe(true);
      expect([type, size]).toEqual(['application/pdf', pdf.length]);
    }
  });
});

describe('answers that arrive late', () => {
  it('keeps the signature when an older "not signed yet" reply arrives after it', async () => {
    const expert = await makeExpert();
    await addApplication(expert.id);
    const { ref } = await started(expert.id);
    const asked = latch();
    const reply = latch();
    const slow = providerDeps();
    slow.ports.esign = {
      createEnvelope: () => Promise.reject(new Error('Unexpected create')),
      cleanup: () => Promise.reject(new Error('Unexpected cleanup')),
      getStatus: async () => {
        asked.resolve();
        await reply.promise;
        return { status: 'sent' };
      },
    };
    const late = refreshContract(slow, expert.id);
    await asked.promise;
    await fakeESign().resolve(ref, 'signed');
    await refreshContract(providerDeps(), expert.id);
    const [signed] = await savedContracts(expert.id);
    const saved = await operations(expert.id);
    reply.resolve();
    await late;
    expect(signed?.status).toBe('signed');
    expect(await savedContracts(expert.id)).toEqual([signed]);
    expect(await operations(expert.id)).toEqual(saved);
  });
});

describe('the newest operation', () => {
  it.each(['identity', 'contract'] as const)(
    'is the %s operation that locked last, even if its transaction started first',
    async (kind) => {
      const expert = await makeExpert();
      await addApplication(expert.id);
      const start = (deps: ProviderDeps) =>
        kind === 'identity' ? startIdentity(deps, expert.id) : startContract(deps, expert.id);

      await openSteps(expert.id);
      const began = latch();
      const release = latch();
      const early = providerDeps();
      // The write that saves the work. A contract's first write checks the account.
      const saves = kind === 'identity' ? 1 : 2;
      let writes = 0;
      early.write = (work) =>
        database.db.transaction(async (tx) => {
          writes += 1;
          if (writes === saves) {
            await tx.execute(sql`SELECT now()`);
            began.resolve();
            await release.promise;
          }
          return work(tx);
        });
      const startedFirst = start(early);
      await began.promise;

      await start(providerDeps());
      const [older] = await operations(expert.id);
      if (older === undefined) throw new Error('Missing operation');
      await database.db.transaction(async (tx) => {
        await lockExpertsForPersonalData(tx, [expert.id]);
        await tx
          .update(providerOperations)
          .set({ state: 'cancelled', url: null, endedAt: new Date() })
          .where(eq(providerOperations.id, older.id));
        await tx
          .update(identityVerifications)
          .set({ status: 'cancelled' })
          .where(eq(identityVerifications.expertId, expert.id));
        await tx
          .update(contracts)
          .set({ status: 'voided', voidedAt: new Date() })
          .where(eq(contracts.expertId, expert.id));
      });
      release.resolve();
      await startedFirst;
      // Only its link was saved after that, so the held write saved the work.
      expect(writes).toBe(saves + 1);

      const latest = await readLatestOperation(database.db, expert.id, kind);
      expect(latest?.id).not.toBe(older.id);
      expect(latest?.state).toBe('open');
      expect(await operations(expert.id)).toHaveLength(2);
    },
  );
});

describe('a request meant for another account, with signing on', () => {
  /** Every row in every table except sessions, which every request may renew. */
  async function allRows() {
    const tables = await database.db.execute<{ name: string }>(sql`
      SELECT tablename AS name FROM pg_tables
      WHERE schemaname = 'public' AND tablename <> 'sessions' ORDER BY tablename
    `);
    const rows: Record<string, unknown> = {};
    for (const { name } of tables) {
      const [table] = await database.db.execute<{ rows: unknown }>(sql`
        SELECT coalesce(jsonb_agg(to_jsonb(t) ORDER BY to_jsonb(t)::text), '[]') AS rows
        FROM ${sql.identifier(name)} t
      `);
      rows[name] = table?.rows;
    }
    for (const name of ['rate_limits', 'provider_operations', 'contracts', 'events', 'files']) {
      expect(rows).toHaveProperty(name);
    }
    return rows;
  }

  async function signIn(email: string) {
    const browser = new TestBrowser(target);
    expect((await browser.signIn('expert', email)).status).toBe(200);
    return browser;
  }

  async function sign(expertId: string) {
    const { contract, ref } = await started(expertId);
    await fakeESign().resolve(ref, 'signed');
    await refreshContract(providerDeps(), expertId);
    return contract.id;
  }

  /** The provider has the answer, but it isn't saved here yet. */
  async function approveIdentity(expertId: string) {
    const { operationId } = await startIdentity(providerDeps(), expertId);
    const { identity } = target.deps.ports;
    if (!(identity instanceof FakeIdentity)) throw new Error('Expected the fake provider');
    await identity.resolve(`fake-idv-${operationId}`, { status: 'approved' });
  }

  const prepare = {
    'no work': () => Promise.resolve(),
    'unsent work': async (expertId: string) => {
      await startIdentity(providerDeps(), expertId);
      await loseFirstReply(expertId);
    },
    // Refreshing this for the wrong person would save both answers.
    'sent work, already answered': async (expertId: string) => {
      await approveIdentity(expertId);
      const { ref } = await started(expertId);
      await fakeESign().resolve(ref, 'signed');
    },
    'ended work': async (expertId: string) => {
      await approveIdentity(expertId);
      await refreshIdentity(providerDeps(), expertId);
      await sign(expertId);
    },
  };

  it.each(Object.keys(prepare) as (keyof typeof prepare)[])(
    'changes nothing and calls nothing, with %s',
    async (state) => {
      const [a, b] = [await makeExpert(), await makeExpert()];
      await addApplication(b.id);
      await openSteps(b.id);
      await prepare[state](b.id);
      const browser = await signIn(b.email);
      const { identity, esign, blob } = target.deps.ports;
      const calls = [
        vi.spyOn(identity, 'createSession'),
        vi.spyOn(identity, 'getResult'),
        vi.spyOn(identity, 'cleanup'),
        vi.spyOn(esign, 'createEnvelope'),
        vi.spyOn(esign, 'getStatus'),
        vi.spyOn(esign, 'cleanup'),
        vi.spyOn(blob, 'head'),
        vi.spyOn(blob, 'get'),
        vi.spyOn(blob, 'put'),
        vi.spyOn(blob, 'delete'),
      ];
      for (const call of calls) call.mockClear();
      const before = await allRows();
      const input = { expectedExpertId: a.id };
      const replies = [
        await browser.query('expert', 'onboarding.myProof', input),
        await browser.mutate('expert', 'onboarding.startIdentity', input),
        await browser.mutate('expert', 'onboarding.refreshIdentity', input),
        await browser.mutate('expert', 'onboarding.startContract', input),
        await browser.mutate('expert', 'onboarding.refreshContract', input),
      ];
      for (const reply of replies) {
        expect(reply).toMatchObject({
          status: 409,
          error: { data: { reason: 'account_changed' } },
        });
        expect(reply.data).toBeUndefined();
      }
      for (const call of calls) expect(call).not.toHaveBeenCalled();
      expect(await allRows()).toEqual(before);

      // With their own ID, the same requests reach the normal checks.
      const own = { expectedExpertId: b.id };
      expect((await browser.query('expert', 'onboarding.myProof', own)).status).toBe(200);
      const start = await browser.mutate('expert', 'onboarding.startContract', own);
      expect(start.status, start.raw).toBe(state === 'ended work' ? 412 : 200);
    },
  );

  it('opens a signed PDF only for the account whose cookie is used', async () => {
    const [a, b] = [await makeExpert(), await makeExpert()];
    const contractIds: string[] = [];
    for (const { id } of [a, b]) {
      await addApplication(id);
      contractIds.push(await sign(id));
    }
    const [aContract, bContract] = contractIds;
    const browser = await signIn(b.email);
    const view = (contractId: string | undefined) =>
      browser.mutate<{ url: string }>('expert', 'files.viewContractPdf', { contractId });

    // A's old page only knows A's contract. With B's cookie, it can't open it.
    const before = await allRows();
    const refused = await view(aContract);
    expect(refused).toMatchObject({ status: 404, error: { data: { reason: 'file_not_found' } } });
    expect(refused.raw).not.toContain('://');
    expect(await allRows()).toEqual(before);
    // Nor can it find out about B's contract.
    const read = await browser.query('expert', 'onboarding.myProof', { expectedExpertId: a.id });
    expect(read.error?.data.reason).toBe('account_changed');
    expect(read.raw).not.toContain(bContract);

    // B's own page can open B's contract, and only B's.
    const own = await view(bContract);
    expect(own.status).toBe(200);
    const [saved] = (await savedContracts(b.id)).filter(({ id }) => id === bContract);
    const [file] = await database.db
      .select({ key: files.storageKey, owner: files.ownerUserId })
      .from(files)
      .where(eq(files.id, saved?.signedFileId ?? newId()));
    expect(file?.owner).toBe(b.id);
    expect(decodeURIComponent(own.data?.url ?? '')).toContain(file?.key);
  });
});

describe('downloading an agreement', () => {
  it('is off over HTTP, and the service gives only its owner the exact saved text', async () => {
    const { db } = database;
    const expert = await makeExpert();
    const other = await makeExpert();
    const ops = await insertAccount(db, 'ops');
    const project = await makeProject(db, ops.id);
    const job = await makeJob(db, ops.id, project.id);
    const application = await makeApplication(db, expert.id, job.id);
    const offerId = newId();
    const consentId = newId();
    const terms = { rateMinor: 1_250, currency: 'EUR', rateUnit: 'task' as const };
    const acceptedAt = new Date();
    await db.insert(offers).values({
      ...terms,
      id: offerId,
      applicationId: application.id,
      projectId: project.id,
      status: 'accepted',
      sentAt: acceptedAt,
      respondedAt: acceptedAt,
      createdBy: ops.id,
    });
    await db.insert(projectConsents).values({
      ...terms,
      id: consentId,
      expertId: expert.id,
      projectId: project.id,
      offerId,
      consentGeneration: 1,
      requirementsRevision: 1,
      acceptedAt,
      expiresAt: new Date(acceptedAt.getTime() + 86_400_000),
    });
    const text = 'Project: <b>Atlas</b> ../../secret\r\nPay: €12.50 per task (EUR) — “exact” ✓';
    await db.insert(agreementAddenda).values({
      expertId: expert.id,
      offerId,
      consentId,
      projectId: project.id,
      consentGeneration: 1,
      requirementsRevision: 1,
      termsText: text,
      acceptedAt,
    });
    const signedIn = async (role: 'expert' | 'ops', email: string) => {
      const browser = new TestBrowser(target);
      await browser.signIn(role, email);
      return browser;
    };
    const owner = await signedIn('expert', expert.email);
    const stranger = await signedIn('expert', other.email);
    const path = 'onboarding.downloadAgreement';

    const opsBrowser = await signedIn('ops', ops.email);
    const savedState = async () => ({
      text: await db.select().from(agreementAddenda).orderBy(asc(agreementAddenda.id)),
      operations: await db.select().from(providerOperations).orderBy(asc(providerOperations.id)),
      jobs: await db.select().from(outboxMessages).orderBy(asc(outboxMessages.id)),
      events: await db.select().from(events).orderBy(asc(events.id)),
      limits: await db.select().from(rateLimits).orderBy(asc(rateLimits.keyHash)),
    });
    const before = await savedState();

    for (const source of [
      { kind: 'offer' as const, id: offerId },
      { kind: 'consent' as const, id: consentId },
    ]) {
      // The service still checks the owner, but the route is off for everyone.
      expect(await downloadAgreement(db, expert.id, source)).toEqual({
        fileName: `agreement-${source.id}.txt`,
        contentType: 'text/plain; charset=utf-8',
        text,
      });
      expect(await refusalOf(downloadAgreement(db, other.id, source))).toBe('not_found');
      expect(await refusalOf(downloadAgreement(db, expert.id, { ...source, id: newId() }))).toBe(
        'not_found',
      );

      const input = { source: source.kind, id: source.id.toUpperCase() };
      const off = {
        status: 404,
        error: { message: 'This does not exist.', data: { reason: 'not_found' } },
      };
      expect(await owner.mutate('expert', path, input)).toMatchObject(off);
      expect(await stranger.mutate('expert', path, input)).toMatchObject(off);
      expect(await owner.mutate('expert', path, { ...input, id: newId() })).toMatchObject(off);
      expect((await new TestBrowser(target).mutate('expert', path, input)).status).toBe(401);
      expect((await opsBrowser.mutate('ops', path, input)).status).toBe(403);
      const extra = await owner.mutate('expert', path, { ...input, expertId: other.id });
      expect(extra.status).toBe(400);
    }
    expect(await savedState()).toEqual(before);

    await db
      .update(agreementAddenda)
      .set({ termsText: null })
      .where(eq(agreementAddenda.consentId, consentId));
    expect(await refusalOf(downloadAgreement(db, expert.id, { kind: 'offer', id: offerId }))).toBe(
      'not_found',
    );
  });

  it('gives nothing after the account is erased, even if the text is still there', async () => {
    const expert = await makeExpert();
    const application = await addApplication(expert.id);
    const offerId = await acceptOffer(database.db, application.id, 1_000, 'GBP', 'hour');
    await database.db
      .insert(agreementAddenda)
      .values({ expertId: expert.id, offerId, termsText: 'Saved text', acceptedAt: new Date() });
    const source = { kind: 'offer' as const, id: offerId };
    const { result } = await raceErasure(
      database,
      'before',
      expert.id,
      (db) => refusalOf(downloadAgreement(db, expert.id, source)),
      { writerLock: /select .* from "users" .* for share$/i },
    );
    expect(result).toBe('not_found');
  });
});

async function deliverCleanup(operationId: string) {
  const handle = buildJobHandlers(target.deps)['pipeline.cleanup_provider'];
  if (handle === undefined) throw new Error('Missing cleanup job');
  await handle({ operationId }, { jobId: newId(), messageId: newId(), attempt: 1 });
}

describe('an agreement that can never be signed', () => {
  it.each(['Li 同学', 'Ada 😀', `Ada${String.fromCodePoint(0x200b)}`])(
    'is refused before anything is saved, and the legal name %j is kept',
    async (legalName) => {
      const expert = await makeExpert();
      const application = await addApplication(expert.id);
      const profile = eq(expertProfiles.userId, expert.id);
      await database.db.update(expertProfiles).set({ legalName }).where(profile);
      const create = vi.spyOn(fakeESign(), 'createEnvelope');
      expect(await refusalOf(startContract(providerDeps(), expert.id))).toBe(
        'agreement_text_refused',
      );
      expect(create).not.toHaveBeenCalled();
      expect(await savedContracts(expert.id)).toEqual([]);
      expect(await operations(expert.id)).toEqual([]);
      expect(await stepStatus(application.stepId)).toBe('available');
      const [saved] = await database.db.select().from(expertProfiles).where(profile);
      expect(saved?.legalName).toBe(legalName);
    },
  );

  it.each(['our check', 'the provider'] as const)(
    'ends unsent work that %s refuses, and is not a decline',
    async (refusedBy) => {
      const expert = await makeExpert();
      const application = await addApplication(expert.id);
      const operation = await loseFirstReply(expert.id);
      const [contract] = await savedContracts(expert.id);
      const create = vi.spyOn(fakeESign(), 'createEnvelope');
      create.mockClear();
      if (refusedBy === 'our check') vi.mocked(hasAgreementText).mockReturnValueOnce(false);
      else create.mockRejectedValueOnce(new AgreementTextError());
      expect(await refusalOf(startContract(providerDeps(), expert.id))).toBe(
        'agreement_text_refused',
      );
      expect(create).toHaveBeenCalledTimes(refusedBy === 'our check' ? 0 : 1);
      expect(await savedContracts(expert.id)).toEqual([
        { ...contract, updatedAt: expect.any(Date) as Date },
      ]);
      expect(contract).toMatchObject({ status: 'draft', esignReference: null });
      expect(await operations(expert.id)).toMatchObject([
        { id: operation.id, state: 'rejected', url: null },
      ]);
      expect(await cleanups(operation.id)).toHaveLength(1);
      expect(await contractEvents(expert.id)).toEqual([]);
      expect(await stepStatus(application.stepId)).toBe('failed');

      create.mockClear();
      expect(await refusalOf(startContract(providerDeps(), expert.id))).toBe('step_locked');
      await refreshContract(providerDeps(), expert.id);
      expect(create).not.toHaveBeenCalled();
      expect(await operations(expert.id)).toHaveLength(1);

      // The lost reply had saved an envelope. The queued cleanup removes exactly that one.
      const ref = `fake-env-${operation.id}`;
      expect(await fakeESign().getEnvelope(ref)).toBeDefined();
      await deliverCleanup(operation.id);
      expect(await fakeESign().getEnvelope(ref)).toBeUndefined();

      const stopped = { state: 'rejected', stopped: 'text_refused' };
      const mine = await readMyProof(database.db, expert.id, { signingAvailable: true });
      expect(mine.contract).toMatchObject({
        ...stopped,
        canContinue: false,
        nextAction: 'wait_for_team',
      });
      const seenByOps = await readExpertProof(database.db, expert.id);
      expect(seenByOps.contract).toMatchObject({ ...stopped, canReopen: false });
    },
  );

  it('shows a decline as different from refused text', async () => {
    const expert = await makeExpert();
    await addApplication(expert.id);
    const { ref } = await started(expert.id);
    await fakeESign().resolve(ref, 'declined');
    await refreshContract(providerDeps(), expert.id);
    const declined = { state: 'rejected', stopped: 'declined' };
    const mine = await readMyProof(database.db, expert.id, { signingAvailable: true });
    expect(mine.contract).toMatchObject(declined);
    expect((await readExpertProof(database.db, expert.id)).contract).toMatchObject(declined);
  });

  it('shows ops nothing about an erased expert', async () => {
    const expert = await makeExpert();
    await addApplication(expert.id);
    await started(expert.id);
    await database.db.transaction(
      (tx) => eraseExpertPersonalData(tx, expert.id, { actorUserId: null }),
      { isolationLevel: 'read committed' },
    );
    expect(await refusalOf(readExpertProof(database.db, expert.id))).toBe('not_found');
  });

  it('keeps its own error for anything else, and never ends the work', async () => {
    const expert = await makeExpert();
    await addApplication(expert.id);
    const mistake = new RangeError('a mistake in the code');
    vi.mocked(checkAgreement).mockRejectedValueOnce(mistake);
    await expect(startContract(providerDeps(), expert.id)).rejects.toBe(mistake);
    expect(await operations(expert.id)).toEqual([]);
    expect(await savedContracts(expert.id)).toEqual([]);

    const operation = await loseFirstReply(expert.id);
    vi.mocked(checkAgreement).mockRejectedValueOnce(mistake);
    await expect(startContract(providerDeps(), expert.id)).rejects.toBe(mistake);
    vi.spyOn(fakeESign(), 'createEnvelope').mockRejectedValueOnce(mistake);
    expect(await refusalOf(startContract(providerDeps(), expert.id))).toBe('provider_unavailable');
    expect(await operations(expert.id)).toEqual([operation]);
    expect(await cleanups(operation.id)).toEqual([]);
    await started(expert.id);
  });

  it.each(['signed', 'declined'] as const)(
    'still saves a sent contract’s answer (%s) after a lost reply and a newer rule',
    async (answer) => {
      const expert = await makeExpert();
      await addApplication(expert.id);
      const { contract, operation, ref } = await started(expert.id);
      vi.mocked(hasAgreementText).mockReturnValue(false);
      vi.mocked(checkAgreement).mockRejectedValue(new AgreementTextError());
      try {
        // It can't be opened again, but nothing about it changes.
        expect(await refusalOf(startContract(providerDeps(), expert.id))).toBe(
          'agreement_text_refused',
        );
        expect(await savedContracts(expert.id)).toEqual([contract]);
        expect(await operations(expert.id)).toEqual([operation]);

        await fakeESign().resolve(ref, answer);
        vi.spyOn(fakeESign(), 'getStatus').mockRejectedValueOnce(new Error('lost reply'));
        expect(await refusalOf(refreshContract(providerDeps(), expert.id))).toBe(
          'provider_unavailable',
        );
        await refreshContract(providerDeps(), expert.id);
        expect(await savedContracts(expert.id)).toMatchObject([
          { id: contract.id, status: answer, mergeData: contract.mergeData },
        ]);
        expect(await cleanups(operation.id)).toEqual([]);
      } finally {
        vi.mocked(hasAgreementText).mockReset();
        vi.mocked(checkAgreement).mockReset();
      }
    },
  );
});

describe('what stops a new contract', () => {
  it.each(['legalName', 'countryCode'] as const)(
    'refuses without %s, saves nothing, and the page can say why',
    async (field) => {
      const expert = await makeExpert();
      await addApplication(expert.id);
      const profile = eq(expertProfiles.userId, expert.id);
      const status = async (signingAvailable: boolean) =>
        (await readMyProof(database.db, expert.id, { signingAvailable })).contract;
      expect(await status(true)).toMatchObject({ missingDetails: false, available: true });
      await database.db
        .update(expertProfiles)
        .set({ [field]: null })
        .where(profile);
      expect(await status(false)).toMatchObject({
        missingDetails: true,
        available: false,
        stopped: null,
      });
      expect(await refusalOf(startContract(providerDeps(), expert.id))).toBe('steps_unfinished');
      expect(await savedContracts(expert.id)).toEqual([]);
      expect(await operations(expert.id)).toEqual([]);
    },
  );

  it('never voids or replaces a sent contract that has no operation', async () => {
    const expert = await makeExpert();
    await addApplication(expert.id);
    await database.db.insert(contracts).values({
      expertId: expert.id,
      templateId,
      templateVersionId: versionId,
      status: 'sent',
      esignProvider: 'fake',
      esignReference: `older-${expert.id}`,
      sentAt: new Date(),
    });
    const before = await savedContracts(expert.id);
    expect(await refusalOf(startContract(providerDeps(), expert.id))).toBe('step_locked');
    expect(await savedContracts(expert.id)).toEqual(before);
    expect(await operations(expert.id)).toEqual([]);
  });

  it('waits until earlier unsent work is cleaned up, and keeps its job if that fails', async () => {
    const { expert, first } = await makeTwoApplications();
    const old = await loseFirstReply(expert.id);
    expect(await changeTerms(database.db, expert.id, first.id)).toBe(true);
    const clean = vi.spyOn(fakeESign(), 'cleanup').mockRejectedValueOnce(new Error('down'));
    expect(await refusalOf(startContract(providerDeps(), expert.id))).toBe('provider_unavailable');
    expect(await operations(expert.id)).toHaveLength(1);
    expect(await savedContracts(expert.id)).toHaveLength(1);
    expect((await cleanups(old.id)).length).toBeGreaterThan(0);

    const create = vi.spyOn(fakeESign(), 'createEnvelope');
    create.mockClear();
    const { operation } = await started(expert.id);
    expect(operation.id).not.toBe(old.id);
    expect(clean.mock.calls).toEqual([
      [old.id, { retainPdfKey: null }],
      [old.id, { retainPdfKey: null }],
    ]);
    expect(clean.mock.invocationCallOrder.at(-1)).toBeLessThan(
      create.mock.invocationCallOrder[0] ?? 0,
    );
    expect(await fakeESign().getEnvelope(`fake-env-${old.id}`)).toBeUndefined();
  });

  it('checks again under the locks, and cleans up work that ended in between', async () => {
    const { expert, first } = await makeTwoApplications();
    await openSteps(expert.id);
    const clean = vi.spyOn(fakeESign(), 'cleanup');
    let endedId: string | undefined;
    // After it has prepared, but before the write that would save its work.
    const deps = beforeWrite(providerDeps(), 2, async () => {
      expect(clean).not.toHaveBeenCalled();
      endedId = (await loseFirstReply(expert.id)).id;
      await changeTerms(database.db, expert.id, first.id);
    });
    await startContract(deps, expert.id);
    expect(clean.mock.calls).toEqual([[endedId, { retainPdfKey: null }]]);
    expect((await operations(expert.id)).map(({ state }) => state)).toEqual(['cancelled', 'open']);
    const [, current] = await savedContracts(expert.id);
    expect(renderMsa(current?.mergeData).contractText).toContain(NEW_PAY);
  });
});

describe('cleanup while work is live', () => {
  it('does nothing while the provider is creating it', async () => {
    const expert = await makeExpert();
    await addApplication(expert.id);
    const clean = vi.spyOn(fakeESign(), 'cleanup');
    const create = fakeESign().createEnvelope.bind(fakeESign());
    vi.spyOn(fakeESign(), 'createEnvelope').mockImplementationOnce(async (input) => {
      const created = await create(input);
      await deliverCleanup(input.operationId);
      return created;
    });
    const { ref } = await started(expert.id);
    expect(clean).not.toHaveBeenCalled();
    expect(await fakeESign().getEnvelope(ref)).toMatchObject({ status: 'sent' });
  });

  // Cleanup stops because the work is still live. It never reaches the new file
  // row, so this doesn't show whether that row would make it wait.
  it('stops early while a signature is being saved, and keeps its PDF afterwards', async () => {
    const expert = await makeExpert();
    await addApplication(expert.id);
    const { operation, ref } = await started(expert.id);
    const { signedPdfKey } = await fakeESign().resolve(ref, 'signed');
    if (signedPdfKey === undefined) throw new Error('Missing PDF');
    const clean = vi.spyOn(fakeESign(), 'cleanup');
    const { env, ports } = target.deps;
    await lockRace<void, void>(database, {
      first: (db) => refreshContract(providerDeps(db), expert.id),
      pauseAfter: /^insert into "files"/i,
      second: (db) => cleanUpOperation({ operationId: operation.id }, { db, env, ports }),
      waitsOn: null,
    });
    expect(clean).not.toHaveBeenCalled();
    expect(await savedContracts(expert.id)).toMatchObject([{ status: 'signed' }]);
    await deliverCleanup(operation.id);
    expect(clean.mock.calls).toEqual([[operation.id, { retainPdfKey: signedPdfKey }]]);
    expect(await target.deps.ports.blob.head(signedPdfKey)).toBeDefined();
  });
});

describe('saving a signature', () => {
  // After a timeout, the page lets someone try again. The first action may
  // still be running here, so any two must be safe together.
  const acts = { start: startContract, refresh: refreshContract };
  const meet = (count: number) => {
    const all = latch();
    let arrived = 0;
    return () => {
      arrived += 1;
      if (arrived === count) all.resolve();
      return all.promise;
    };
  };

  it.each([
    ['start', 'start'],
    ['start', 'refresh'],
    ['refresh', 'refresh'],
  ] as const)('%s and %s of the same unsent agreement send it once', async (one, other) => {
    const expert = await makeExpert();
    await addApplication(expert.id);
    // Before `loseFirstReply` spies on it. Otherwise, the next spy would call itself.
    const create = fakeESign().createEnvelope.bind(fakeESign());
    const { id } = await loseFirstReply(expert.id);
    const bothCalled = meet(2);
    vi.spyOn(fakeESign(), 'createEnvelope').mockImplementation(async (input) => {
      expect(input.operationId).toBe(id);
      await bothCalled();
      return create(input);
    });
    await Promise.all([one, other].map((act) => acts[act](providerDeps(), expert.id)));
    expect(await savedContracts(expert.id)).toMatchObject([{ status: 'sent' }]);
    expect(await operations(expert.id)).toMatchObject([{ id, state: 'open' }]);
    expect((await contractEvents(expert.id)).map(({ type }) => type)).toEqual(['contract.sent']);
  });

  it.each([
    ['start', 'refresh'],
    ['refresh', 'refresh'],
  ] as const)('%s and %s of the same signed agreement save it once', async (one, other) => {
    const expert = await makeExpert();
    await addApplication(expert.id);
    const { operation, ref } = await started(expert.id);
    await fakeESign().resolve(ref, 'signed');
    const status = fakeESign().getStatus.bind(fakeESign());
    const startDone = latch();
    const bothAsked = meet(2);
    vi.spyOn(fakeESign(), 'getStatus').mockImplementation(async (reference) => {
      await (one === 'start' ? startDone.promise : bothAsked());
      return status(reference);
    });
    const first = acts[one](providerDeps(), expert.id).finally(startDone.resolve);
    const [result] = await Promise.all([first, acts[other](providerDeps(), expert.id)]);
    if (one === 'start') expect(result).toEqual({ operationId: operation.id, url: operation.url });
    expect(await savedContracts(expert.id)).toMatchObject([{ status: 'signed' }]);
    expect(await operations(expert.id)).toMatchObject([{ id: operation.id, state: 'approved' }]);
    expect(
      await database.db.select().from(files).where(eq(files.ownerUserId, expert.id)),
    ).toHaveLength(1);
    expect((await contractEvents(expert.id)).map(({ type }) => type)).toEqual([
      'contract.sent',
      'contract.signed',
    ]);
  });

  it('two saves of the same signature save it once', async () => {
    const expert = await makeExpert();
    await addApplication(expert.id);
    const { ref } = await started(expert.id);
    await fakeESign().resolve(ref, 'signed');
    const save = (db: Db) => refusalOf(saveAnswer(providerDeps(db), expert.id));
    expect(
      await lockRace(database, {
        first: save,
        pauseAfter: userForUpdate,
        userId: expert.id,
        second: save,
        waitsOn: userForUpdate,
      }),
    ).toEqual(['accepted', 'accepted']);
    expect(await savedContracts(expert.id)).toMatchObject([{ status: 'signed' }]);
    expect(
      await database.db.select().from(files).where(eq(files.ownerUserId, expert.id)),
    ).toHaveLength(1);
    expect((await contractEvents(expert.id)).map(({ type }) => type)).toEqual([
      'contract.sent',
      'contract.signed',
    ]);
  });

  it.each([
    { sqlState: '40P01', failures: 2, saved: true },
    { sqlState: '40001', failures: 3, saved: false },
    { sqlState: '23514', failures: 1, saved: false },
  ])(
    'saves all or nothing when $failures tries fail with $sqlState, and asks once',
    async ({ sqlState, failures, saved }) => {
      const expert = await makeExpert();
      const application = await addApplication(expert.id);
      const { contract, operation, ref } = await started(expert.id);
      await fakeESign().resolve(ref, 'signed');
      const asked = vi.spyOn(fakeESign(), 'getStatus');
      const deps = providerDeps();
      const { write } = deps;
      let tries = 0;
      deps.write = (work) =>
        write(async (tx) => {
          const result = await work(tx);
          tries += 1;
          if (tries <= failures) {
            await tx.execute(
              sql.raw(`DO $$ BEGIN RAISE EXCEPTION 'test' USING ERRCODE = '${sqlState}'; END $$`),
            );
          }
          return result;
        });
      const result = await refusalOf(saveAnswer(deps, expert.id));
      expect(asked).toHaveBeenCalledOnce();
      expect(tries).toBe(saved ? failures + 1 : failures);
      if (!saved) {
        expect(result).not.toBe('accepted');
        expect(await savedContracts(expert.id)).toEqual([contract]);
        expect(await operations(expert.id)).toEqual([operation]);
        expect(
          await database.db.select().from(files).where(eq(files.ownerUserId, expert.id)),
        ).toEqual([]);
        expect(await stepStatus(application.stepId)).toBe('in_progress');
        await refreshContract(providerDeps(), expert.id);
      }
      expect(await savedContracts(expert.id)).toMatchObject([{ status: 'signed' }]);
      expect(await stepStatus(application.stepId)).toBe('passed');
    },
  );

  it('saves nothing if the text it was for has changed', async () => {
    const expert = await makeExpert();
    await addApplication(expert.id);
    const { contract, operation, ref } = await started(expert.id);
    const { signedPdfKey } = await fakeESign().resolve(ref, 'signed');
    vi.spyOn(fakeESign(), 'getStatus').mockImplementationOnce(async () => {
      await database.db
        .update(contracts)
        .set({ mergeData: { ...(contract.mergeData as object), contract_text: 'Changed' } })
        .where(eq(contracts.id, contract.id));
      return { status: 'signed', ...(signedPdfKey === undefined ? {} : { signedPdfKey }) };
    });
    await refreshContract(providerDeps(), expert.id);
    expect(await savedContracts(expert.id)).toMatchObject([{ status: 'sent', signedAt: null }]);
    expect(await operations(expert.id)).toEqual([operation]);
  });

  it.each(['start', 'signature'] as const)(
    'saves nothing when erasure gets the user lock before the %s',
    async (kind) => {
      const expert = await makeExpert();
      await addApplication(expert.id);
      if (kind === 'signature') {
        const { ref } = await started(expert.id);
        await fakeESign().resolve(ref, 'signed');
      }
      const before = await operations(expert.id);
      const { result } = await raceErasure(database, 'before', expert.id, (db) =>
        (kind === 'start'
          ? startContract(providerDeps(db), expert.id)
          : saveAnswer(providerDeps(db), expert.id)
        ).catch((error: unknown) => error),
      );
      expect(result).toBeInstanceOf(ExpertErasedError);
      expect(await operations(expert.id)).toEqual(before);
      expect((await savedContracts(expert.id)).map(({ status }) => status)).not.toContain('signed');
      expect(
        await database.db.select().from(files).where(eq(files.ownerUserId, expert.id)),
      ).toEqual([]);
    },
  );

  it.each(['suspended', 'deactivated', 'blocked'] as const)(
    'reads and saves nothing while the account is %s, and saves the signature later',
    async (change) => {
      const expert = await makeExpert();
      await addApplication(expert.id);
      const { contract, operation, ref } = await started(expert.id);
      await fakeESign().resolve(ref, 'signed');
      const setBlocked = (blocked: boolean) =>
        change === 'blocked'
          ? database.db
              .update(expertProfiles)
              .set({ poolStatus: blocked ? 'blocked' : 'active' })
              .where(eq(expertProfiles.userId, expert.id))
              .execute()
          : database.db
              .update(users)
              .set({ status: blocked ? change : 'active' })
              .where(eq(users.id, expert.id))
              .execute();
      const { blob } = target.deps.ports;
      const calls = {
        create: vi.spyOn(fakeESign(), 'createEnvelope'),
        status: vi.spyOn(fakeESign(), 'getStatus'),
        cleanup: vi.spyOn(fakeESign(), 'cleanup'),
        head: vi.spyOn(blob, 'head'),
        get: vi.spyOn(blob, 'get'),
        put: vi.spyOn(blob, 'put'),
      };
      const clear = () => Object.values(calls).forEach((spy) => spy.mockClear());
      const counts = () =>
        Object.fromEntries(
          Object.entries(calls).map(([name, spy]) => [name, spy.mock.calls.length]),
        );
      const none = { create: 0, status: 0, cleanup: 0, head: 0, get: 0, put: 0 };

      await setBlocked(true);
      clear();
      // With a reader, and without one, as while signing is off.
      for (const deps of [providerDeps(), providerDeps(database.db, null)]) {
        expect(await refusalOf(refreshContract(deps, expert.id))).toBe('account_blocked');
      }
      expect(await refusalOf(startContract(providerDeps(), expert.id))).toBe('account_blocked');
      expect(counts()).toEqual(none);
      expect(await savedContracts(expert.id)).toEqual([contract]);
      expect(await operations(expert.id)).toEqual([operation]);

      await setBlocked(false);
      await refreshContract(providerDeps(database.db, null), expert.id);
      expect(counts()).toEqual({ ...none, status: 1, head: 1, get: 1 });
      expect(await savedContracts(expert.id)).toMatchObject([{ status: 'signed' }]);
    },
  );

  it('still lets a paused expert refresh and continue, as before', async () => {
    const expert = await makeExpert();
    await addApplication(expert.id);
    const { operation, ref } = await started(expert.id);
    await database.db
      .update(expertProfiles)
      .set({ poolStatus: 'paused' })
      .where(eq(expertProfiles.userId, expert.id));
    expect(await startContract(providerDeps(), expert.id)).toEqual({
      operationId: operation.id,
      url: operation.url,
    });
    await fakeESign().resolve(ref, 'signed');
    await refreshContract(providerDeps(), expert.id);
    expect(await savedContracts(expert.id)).toMatchObject([{ status: 'signed' }]);
  });

  it.each(['blocked', 'deactivated', 'erased'] as const)(
    'cleanup jobs still work for a %s expert',
    async (to) => {
      const { expert, first } = await makeTwoApplications();
      const old = await loseFirstReply(expert.id);
      await changeTerms(database.db, expert.id, first.id);
      if (to === 'erased') {
        await database.db.transaction(
          (tx) => eraseExpertPersonalData(tx, expert.id, { actorUserId: null }),
          { isolationLevel: 'read committed' },
        );
      } else if (to === 'deactivated') {
        await database.db.update(users).set({ status: to }).where(eq(users.id, expert.id));
      } else {
        await database.db
          .update(expertProfiles)
          .set({ poolStatus: to })
          .where(eq(expertProfiles.userId, expert.id));
      }
      const clean = vi.spyOn(fakeESign(), 'cleanup');
      await deliverCleanup(old.id);
      expect(clean.mock.calls).toEqual([[old.id, { retainPdfKey: null }]]);
      expect(await fakeESign().getEnvelope(`fake-env-${old.id}`)).toBeUndefined();
    },
  );

  // Different experts don't share a user lock, so only the unique key can stop this.
  it.each(['commits', 'rolls back'] as const)(
    'two experts can’t save one PDF key: the second waits until the first %s',
    async (ending) => {
      const [one, two] = [await makeExpert(), await makeExpert()];
      for (const { id } of [one, two]) await addApplication(id);
      const first = await started(one.id);
      const second = await started(two.id);
      const { signedPdfKey } = await fakeESign().resolve(first.ref, 'signed');
      if (signedPdfKey === undefined) throw new Error('Missing PDF');
      const save = (db: Db, expertId: string, fails: boolean) => {
        const deps = providerDeps(db);
        const { write } = deps;
        deps.write = (work) =>
          write(async (tx) => {
            const result = await work(tx);
            if (fails) throw new Error('rolled back');
            return result;
          });
        deps.ports.esign = {
          createEnvelope: () => Promise.reject(new Error('Unexpected create')),
          cleanup: () => Promise.reject(new Error('Unexpected cleanup')),
          getStatus: () => Promise.resolve({ status: 'signed', signedPdfKey }),
        };
        return saveAnswer(deps, expertId).then(
          () => 'saved',
          () => 'refused',
        );
      };
      const insertsFile = /^insert into "files"/i;
      const results = await lockRace<string, string>(database, {
        first: (db) => save(db, one.id, ending === 'rolls back'),
        pauseAfter: insertsFile,
        second: (db) => save(db, two.id, false),
        waitsOn: insertsFile,
      });
      const [winner, loser] = ending === 'commits' ? [one, two] : [two, one];
      expect(results).toEqual(ending === 'commits' ? ['saved', 'refused'] : ['refused', 'saved']);
      expect(await savedContracts(winner.id)).toMatchObject([{ status: 'signed' }]);
      // Nothing of the other save is kept.
      const unsaved = ending === 'commits' ? second : first;
      expect(await savedContracts(loser.id)).toEqual([unsaved.contract]);
      expect(await operations(loser.id)).toEqual([unsaved.operation]);
      expect((await contractEvents(loser.id)).map(({ type }) => type)).toEqual(['contract.sent']);
      expect(
        await database.db.select().from(files).where(eq(files.storageKey, signedPdfKey)),
      ).toMatchObject([{ ownerUserId: winner.id }]);
    },
  );
});

describe('the account check before the first provider call', () => {
  const WORK = ['cleanup', 'creating', 'open', 'waiting'] as const;
  type Work = (typeof WORK)[number];

  /** `cleanup` has no live work, but a start has to clean up old unsent work first. */
  async function makeWork(work: Work) {
    const { expert, first } = await makeTwoApplications();
    if (work === 'cleanup' || work === 'creating') await loseFirstReply(expert.id);
    else await started(expert.id);
    if (work === 'cleanup') await changeTerms(database.db, expert.id, first.id);
    if (work === 'waiting') await refreshContract(providerDeps(), expert.id);
    return expert;
  }

  const run = (work: Work, deps: ProviderDeps, expertId: string): Promise<unknown> =>
    work === 'cleanup' ? startContract(deps, expertId) : refreshContract(deps, expertId);

  type Change = 'blocked' | 'suspended' | 'deactivated';

  async function change(db: Db | Tx, expertId: string, to: Change) {
    if (to !== 'blocked') {
      await db.update(users).set({ status: to }).where(eq(users.id, expertId));
    } else {
      await db
        .update(expertProfiles)
        .set({ poolStatus: to })
        .where(eq(expertProfiles.userId, expertId));
    }
  }

  async function saved() {
    const { db } = database;
    return {
      contracts: await db.select().from(contracts).orderBy(asc(contracts.id)),
      operations: await db.select().from(providerOperations).orderBy(asc(providerOperations.id)),
      files: await db.select().from(files).orderBy(asc(files.id)),
      applications: await db.select().from(applications).orderBy(asc(applications.id)),
      steps: await db.select().from(applicationSteps).orderBy(asc(applicationSteps.id)),
      jobs: await db.select().from(outboxMessages).orderBy(asc(outboxMessages.id)),
      events: await db.select().from(events).orderBy(asc(events.id)),
      limits: await db.select().from(rateLimits).orderBy(asc(rateLimits.keyHash)),
      providerRefs: await db.select().from(fakeOperations).orderBy(asc(fakeOperations.ref)),
      providerStates: await db
        .select()
        .from(fakeProviderStates)
        .orderBy(asc(fakeProviderStates.ref)),
      pdfs: await db.select().from(fakePdfArtifacts).orderBy(asc(fakePdfArtifacts.storageKey)),
    };
  }

  /** Every provider or file call runs `reply`. Returns how many there were. */
  function watchProvider(reply: () => Promise<never>) {
    const provider = fakeESign();
    const { blob } = target.deps.ports;
    const spies = [
      vi.spyOn(provider, 'createEnvelope').mockImplementation(reply),
      vi.spyOn(provider, 'getStatus').mockImplementation(reply),
      vi.spyOn(provider, 'cleanup').mockImplementation(reply),
      vi.spyOn(blob, 'head').mockImplementation(reply),
      vi.spyOn(blob, 'get').mockImplementation(reply),
      vi.spyOn(blob, 'put').mockImplementation(reply),
    ];
    for (const spy of spies) spy.mockClear();
    return () => spies.reduce((sum, spy) => sum + spy.mock.calls.length, 0);
  }

  it.each(
    WORK.flatMap((work) =>
      (['blocked', 'suspended', 'deactivated', 'erased'] as const).map((to) => ({ work, to })),
    ),
  )('makes no call for $work once $to', async ({ work, to }) => {
    const expert = await makeWork(work);
    if (to === 'erased') {
      await database.db.transaction(
        (tx) => eraseExpertPersonalData(tx, expert.id, { actorUserId: null }),
        { isolationLevel: 'read committed' },
      );
    } else {
      await change(database.db, expert.id, to);
    }
    const calls = watchProvider(() => Promise.reject(new Error('private detail')));
    const before = await saved();
    const refused = await run(work, providerDeps(), expert.id).catch((error: unknown) => error);
    if (to === 'erased') expect(refused).toBeInstanceOf(ExpertErasedError);
    else expect(refused).toMatchObject({ reason: 'account_blocked' });
    expect(calls()).toBe(0);
    expect(await saved()).toEqual(before);
  });

  it.each(
    WORK.flatMap((work) =>
      (['blocked', 'suspended', 'deactivated'] as const).flatMap((to) =>
        (['change', 'check'] as const).map((winner) => ({ work, to, winner })),
      ),
    ),
  )('$work: saves nothing once $to, when the $winner locks first', async (race) => {
    const { work, to, winner } = race;
    const expert = await makeWork(work);
    const before = await saved();
    const changed = latch();
    const changeAccount = async (on: Db) => {
      await on.transaction(async (tx) => {
        await lockExpertsForPersonalData(tx, [expert.id]);
        await change(tx, expert.id, to);
      });
      changed.resolve();
    };
    // Any call ends after the change, so nothing it does can be saved.
    const calls = watchProvider(async () => {
      await changed.promise;
      throw new Error('private detail');
    });
    const act = (on: Db) => run(work, providerDeps(on), expert.id).catch((error: unknown) => error);
    const results = await lockRace<unknown, unknown>(database, {
      first: winner === 'change' ? changeAccount : act,
      pauseAfter: userForUpdate,
      userId: expert.id,
      second: winner === 'change' ? act : changeAccount,
      waitsOn: userForUpdate,
    });
    expect(results[winner === 'change' ? 1 : 0]).toMatchObject({
      reason: winner === 'change' ? 'account_blocked' : 'provider_unavailable',
    });
    expect(calls()).toBe(winner === 'change' ? 0 : 1);
    expect(await saved()).toEqual(before);
  });
});

describe('without a reader for the current terms', () => {
  async function makeWork(work: 'creating' | 'sent', terms: 'the same' | 'changed') {
    const { expert, first } = await makeTwoApplications();
    if (work === 'creating') await loseFirstReply(expert.id);
    else await started(expert.id);
    if (terms === 'changed') await saveReplaced(first.id);
    const [operation] = await operations(expert.id);
    if (operation === undefined) throw new Error('Missing operation');
    const state = async () => ({
      contracts: await savedContracts(expert.id),
      operations: await operations(expert.id),
      applications: await database.db.select().from(applications).orderBy(asc(applications.id)),
      jobs: await database.db.select().from(outboxMessages).orderBy(asc(outboxMessages.id)),
      events: await database.db.select().from(events).orderBy(asc(events.id)),
      steps: await database.db.select().from(applicationSteps).orderBy(asc(applicationSteps.id)),
    });
    return { expert, first, state };
  }
  const cases = (['creating', 'sent'] as const).flatMap((work) =>
    (['the same', 'changed'] as const).map((terms) => ({ work, terms })),
  );

  it.each(cases)('never voids $work work when its terms are $terms', async ({ work, terms }) => {
    const { expert, first, state } = await makeWork(work, terms);
    const before = await state();
    const off = createProviderWork(null);
    const { applicationLifecycle } = target.deps.seams;
    const changed = await retryingWrite(database.db)(async (tx) => {
      await lockExpertWork(tx, applicationLifecycle, { expertId: expert.id });
      return off.termsChanged(tx, { expertId: expert.id });
    });
    expect(changed).toBe(false);
    expect(await state()).toEqual(before);

    // Closing can't tell which terms still apply, so it refuses and saves nothing.
    const close = retryingWrite(database.db)(async (tx) => {
      await lockExpertWork(tx, applicationLifecycle, { expertId: expert.id });
      await saveClosed(tx, first.id);
      return off.cancelProviderWork(tx, { expertId: expert.id, applicationId: first.id });
    });
    expect(await refusalOf(close)).toBe('provider_unavailable');
    expect(await state()).toEqual(before);

    const noReader = providerDeps(database.db, null);
    expect(await refusalOf(startContract(noReader, expert.id))).toBe('provider_unavailable');
    if (work === 'creating') {
      expect(await refusalOf(refreshContract(noReader, expert.id))).toBe('provider_unavailable');
    }
    expect(await state()).toEqual(before);
  });

  // This is why `cancelProviderWork` must stay unconnected. Its refusal can't
  // stop a caller that catches it from committing the closed status.
  it.each(['catches it', 'catches it after a savepoint'] as const)(
    'can’t stop a closed status being kept by a caller that %s',
    async (caller) => {
      const { expert, first, state } = await makeWork('sent', 'the same');
      const { contracts: contractsBefore, operations: operationsBefore } = await state();
      const off = createProviderWork(null);
      const input = { expertId: expert.id, applicationId: first.id };
      await retryingWrite(database.db)(async (tx) => {
        await lockExpertWork(tx, target.deps.seams.applicationLifecycle, { expertId: expert.id });
        await saveClosed(tx, first.id);
        const cancel =
          caller === 'catches it'
            ? off.cancelProviderWork(tx, input)
            : tx.transaction((inner) => off.cancelProviderWork(inner, input));
        expect(await refusalOf(cancel)).toBe('provider_unavailable');
      });
      const [closed] = await database.db
        .select({ status: applications.status })
        .from(applications)
        .where(eq(applications.id, first.id));
      expect(closed).toEqual({ status: 'declined' });
      // At least the provider's work itself isn't changed.
      expect(await savedContracts(expert.id)).toEqual(contractsBefore);
      expect(await operations(expert.id)).toEqual(operationsBefore);
    },
  );

  it.each(cases)('with one, only replaces unsent work ($work, $terms)', async ({ work, terms }) => {
    const { expert, state } = await makeWork(work, terms);
    const before = await state();
    const changed = await retryingWrite(database.db)(async (tx) => {
      await lockExpertWork(tx, target.deps.seams.applicationLifecycle, { expertId: expert.id });
      return createProviderWork(readSavedOffers).termsChanged(tx, { expertId: expert.id });
    });
    expect(changed).toBe(work === 'creating' && terms === 'changed');
    if (!changed) expect(await state()).toEqual(before);
  });
});

describe('when a contract counts as sent', () => {
  it.each(
    (['Back', 'Start'] as const).flatMap((action) =>
      (['action', 'offer'] as const).map((winner) => ({ action, winner })),
    ),
  )(
    'keeps the same agreement and link when the $winner wins ($action)',
    async ({ action, winner }) => {
      const { expert, first } = await makeTwoApplications();
      const { contract, operation } = await started(expert.id);
      const act = (db: Db) =>
        action === 'Back'
          ? refusalOf(saveAnswer(providerDeps(db), expert.id))
          : startContract(providerDeps(db), expert.id);
      const change = (db: Db) => changeTerms(db, expert.id, first.id);
      const results = await lockRace<unknown, unknown>(database, {
        first: winner === 'action' ? act : change,
        pauseAfter: userForUpdate,
        // Start's first user lock only checks the account. Its second reads the work.
        skipMatches: winner === 'action' && action === 'Start' ? 1 : 0,
        userId: expert.id,
        second: winner === 'action' ? change : act,
        waitsOn: userForUpdate,
      });
      const acted =
        action === 'Back' ? 'accepted' : { operationId: operation.id, url: operation.url };
      expect(results).toEqual(winner === 'action' ? [acted, false] : [false, acted]);
      expect(await startContract(providerDeps(), expert.id)).toEqual({
        operationId: operation.id,
        url: operation.url,
      });
      expect(await savedContracts(expert.id)).toEqual([contract]);
      expect(await operations(expert.id)).toMatchObject([
        { id: operation.id, state: action === 'Back' ? 'waiting' : 'open', url: operation.url },
      ]);
      expect(await cleanups(operation.id)).toEqual([]);
    },
  );

  it('saves its link and `sent` together, or neither', async () => {
    const expert = await makeExpert();
    await addApplication(expert.id);
    const deps = providerDeps();
    const { write } = deps;
    let failed = false;
    deps.write = (work) =>
      write(async (tx) => {
        const result = await work(tx);
        const [saved] = await tx.select().from(contracts).where(eq(contracts.expertId, expert.id));
        // Only the write that saves the link also makes it `sent`.
        if (saved?.status === 'sent') {
          failed = true;
          throw new Error('The save failed');
        }
        return result;
      });
    await expect(startContract(deps, expert.id)).rejects.toThrow('The save failed');
    expect(failed).toBe(true);
    expect(await savedContracts(expert.id)).toMatchObject([
      { status: 'draft', esignReference: null, sentAt: null },
    ]);
    expect(await operations(expert.id)).toMatchObject([{ state: 'creating', url: null }]);
    expect(await contractEvents(expert.id)).toEqual([]);
    await started(expert.id);
  });

  it('can’t be answered on the fake page before then', async () => {
    const expert = await makeExpert();
    await addApplication(expert.id);
    const operation = await loseFirstReply(expert.id);
    const ref = `fake-env-${operation.id}`;
    const browser = new TestBrowser(target);
    await browser.signIn('expert', expert.email);
    const path = (name: string) => `fakeProviders.esign.${name}`;
    const signing = { ref, answerId: newId(), signature: LEGAL_NAME };
    for (const name of ['get', 'status']) {
      expect((await browser.query('expert', path(name), { ref })).status, name).toBe(404);
    }
    expect((await browser.mutate('expert', path('sign'), signing)).status).toBe(404);
    expect(
      (await browser.mutate('expert', path('decline'), { ref, answerId: newId() })).status,
    ).toBe(404);
    // The provider refuses too, even without the page's own check.
    for (const answer of ['signed', 'declined'] as const) {
      await expect(fakeESign().resolve(ref, answer)).rejects.toMatchObject({
        name: 'FakeStateUnavailable',
      });
    }
    expect(await fakeESign().getStatus(ref)).toEqual({ status: 'sent' });

    expect((await started(expert.id)).ref).toBe(ref);
    expect((await browser.mutate('expert', path('sign'), signing)).status).toBe(200);
    await refreshContract(providerDeps(), expert.id);
    expect(await savedContracts(expert.id)).toMatchObject([{ status: 'signed' }]);
  });
});

describe('a create that arrives after its work was cleaned up', () => {
  it.each(['a new offer', 'refused text'] as const)(
    'can’t be used after %s, and its late reply only finishes cleanup',
    async (reason) => {
      const { expert, first } = await makeTwoApplications();
      const create = fakeESign().createEnvelope.bind(fakeESign());
      let late: Parameters<typeof create>[0] | undefined;
      // The request is still on its way, so the provider has saved nothing yet.
      vi.spyOn(fakeESign(), 'createEnvelope').mockImplementationOnce((input) => {
        late = input;
        return Promise.reject(new Error('lost request'));
      });
      expect(await refusalOf(startContract(providerDeps(), expert.id))).toBe(
        'provider_unavailable',
      );
      const [old] = await operations(expert.id);
      if (old === undefined || late === undefined) throw new Error('Missing work');
      const arrive = () => create(late as Parameters<typeof create>[0]);

      if (reason === 'a new offer') {
        expect(await changeTerms(database.db, expert.id, first.id)).toBe(true);
      } else {
        vi.mocked(hasAgreementText).mockReturnValueOnce(false);
        expect(await refusalOf(startContract(providerDeps(), expert.id))).toBe(
          'agreement_text_refused',
        );
      }
      await deliverCleanup(old.id);
      const current = reason === 'a new offer' ? await started(expert.id) : null;
      if (current !== null) expect(current.operation.id).not.toBe(old.id);
      const before = {
        contracts: await savedContracts(expert.id),
        operations: await operations(expert.id),
      };
      const queued = (await cleanups(old.id)).length;

      await expect(arrive()).rejects.toMatchObject({ name: 'FakeStateUnavailable' });
      expect(await fakeESign().getEnvelope(`fake-env-${old.id}`)).toBeUndefined();

      // A reply to the old create arrives last. It can only queue more cleanup.
      const deps = providerDeps();
      deps.ports.esign = {
        createEnvelope: () =>
          Promise.resolve({
            providerRef: `fake-env-${old.id}`,
            signUrl: 'http://localhost:5173/fake/sign/late',
          }),
        getStatus: () => Promise.reject(new Error('Unexpected status')),
        cleanup: () => Promise.reject(new Error('Unexpected cleanup')),
      };
      expect(await refusalOf(openContract(deps, old, { id: expert.id, role: 'expert' }))).toBe(
        'stale_state',
      );
      expect((await cleanups(old.id)).length).toBeGreaterThan(queued);
      await deliverCleanup(old.id);
      expect({
        contracts: await savedContracts(expert.id),
        operations: await operations(expert.id),
      }).toEqual(before);
      if (current !== null) {
        expect(await fakeESign().getEnvelope(current.ref)).toMatchObject({ status: 'sent' });
      }
    },
  );
});

describe('after signing', () => {
  it('only an application with its own accepted offer and consent becomes ready', async () => {
    const { db } = database;
    const expert = await makeExpert();
    const acceptedAt = new Date();
    const terms = { rateMinor: 1_250, currency: 'GBP', rateUnit: 'hour' as const };
    await db.insert(identityVerifications).values({
      expertId: expert.id,
      status: 'approved',
      provider: 'fake',
      providerReference: `ready-${expert.id}`,
      completedAt: acceptedAt,
    });
    const addProject = async () => {
      const ops = await insertUser(db, 'ops');
      const project = await makeProject(db, ops.id);
      await db.update(projects).set({ status: 'active' }).where(eq(projects.id, project.id));
      return project.id;
    };
    const add = async (projectId: string, hasOffer: boolean, hasConsent: boolean) => {
      const application = await addApplication(expert.id);
      await db.update(jobs).set({ projectId }).where(eq(jobs.id, application.jobId));
      if (!hasOffer) return application.id;
      const offerId = newId();
      await db.insert(offers).values({
        ...terms,
        id: offerId,
        applicationId: application.id,
        projectId,
        status: 'accepted',
        sentAt: acceptedAt,
        respondedAt: acceptedAt,
        createdBy: application.opsId,
      });
      if (!hasConsent) return application.id;
      await db.insert(projectConsents).values({
        ...terms,
        expertId: expert.id,
        projectId,
        offerId,
        consentGeneration: 1,
        requirementsRevision: 1,
        acceptedAt,
        expiresAt: new Date(acceptedAt.getTime() + 86_400_000),
      });
      return application.id;
    };
    const shared = await addProject();
    const own = await add(shared, true, true);
    // It has its own offer, but the project's consent came from the other application.
    const borrowed = await add(shared, true, false);
    const noConsent = await add(await addProject(), true, false);
    const noOffer = await add(await addProject(), false, false);

    const { ref } = await started(expert.id);
    await fakeESign().resolve(ref, 'signed');
    await refreshContract(providerDeps(), expert.id);
    const rows = await db
      .select({ id: applications.id, status: applications.status })
      .from(applications)
      .where(eq(applications.expertId, expert.id));
    expect(new Map(rows.map(({ id, status }) => [id, status]))).toEqual(
      new Map([
        [own, 'ready'],
        [borrowed, 'onboarding'],
        [noConsent, 'onboarding'],
        [noOffer, 'onboarding'],
      ]),
    );
  });
});

// Keep this last. A published template version can't be changed or removed.
describe('a template that cannot be used', () => {
  it('saves nothing new, but still voids out-of-date work and updates its step', async () => {
    const { expert, first, second } = await makeTwoApplications();
    const operation = await loseFirstReply(expert.id);
    const [contract] = await savedContracts(expert.id);
    const fresh = await makeExpert();
    const freshApplication = await addApplication(fresh.id);
    const ops = await insertUser(database.db, 'ops');
    await database.db.insert(contractTemplateVersions).values({
      templateId,
      version: 3,
      body: 'Pay into {{bank_account}}',
      publishedAt: new Date(),
      createdBy: ops.id,
    });

    const create = vi.spyOn(fakeESign(), 'createEnvelope');
    create.mockClear(); // Not the create whose reply was lost.
    expect(await refusalOf(startContract(providerDeps(), fresh.id))).toBe('template_missing');
    expect(await savedContracts(fresh.id)).toEqual([]);
    expect(await operations(fresh.id)).toEqual([]);
    expect(await stepStatus(freshApplication.stepId)).toBe('available');

    await saveClosed(database.db, first.id);
    expect(await stepStatus(second.stepId)).toBe('in_progress');
    expect(await refusalOf(startContract(providerDeps(), expert.id))).toBe('stale_state');
    expect(await stepStatus(second.stepId)).toBe('available');
    expect(await refusalOf(startContract(providerDeps(), expert.id))).toBe('template_missing');
    expect(await savedContracts(expert.id)).toMatchObject([{ id: contract?.id, status: 'voided' }]);
    expect(await operations(expert.id)).toMatchObject([{ id: operation.id, state: 'cancelled' }]);
    expect(create).not.toHaveBeenCalled();
  });
});
