import { readdirSync, readFileSync } from 'node:fs';
import { relative, resolve } from 'node:path';
import ts from 'typescript';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { describe, expect, it } from 'vitest';
import { appRouter } from './router.js';
import { eventRegistry, jobRegistry } from './registry.js';
import { buildJobHandlers } from './job-handlers.js';
import type { AppDeps } from './deps.js';

const src = fileURLToPath(new URL('.', import.meta.url));

describe('what front-ends get from @aptura/api', () => {
  it('is types only: no server code can reach a browser bundle', async () => {
    const result = await build({
      stdin: {
        // The second import is the mistake this guards against: even using the
        // package as a value must not pull anything in.
        contents: `
          import type { AppRouter } from '@aptura/api';
          import * as api from '@aptura/api';
          export const keys: string[] = Object.keys(api);
          export type Router = AppRouter;
        `,
        loader: 'ts',
        resolveDir: fileURLToPath(new URL('../../worker', import.meta.url)),
      },
      bundle: true,
      write: false,
      metafile: true,
      platform: 'browser',
      format: 'esm',
      absWorkingDir: src,
    });

    expect(Object.keys(result.metafile.inputs).sort()).toEqual(['<stdin>', 'index.ts']);
  });
});

describe('modules', () => {
  const names = readdirSync(new URL('./modules', import.meta.url), { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name);

  it('are the ones in the strand table', () => {
    expect(names.sort()).toEqual([
      'applications',
      'assessments',
      'experts',
      'integrity',
      'jobs',
      'matching',
      'notifications',
      'onboarding',
      'outreach',
      'payouts',
      'profiles',
      'projects',
      'quality',
      'search',
      'staffing',
    ]);
  });

  it.each(names)('%s is wired in everywhere, so its team edits no shared file', (name) => {
    const shared = (file: string) => readFileSync(new URL(file, import.meta.url), 'utf8');

    expect(shared('./router.ts')).toContain(`./modules/${name}/index.js`);
    expect(shared('./registry.ts')).toContain(`./modules/${name}/events.js`);
    expect(shared('./registry.ts')).toContain(`./modules/${name}/jobs.js`);
    expect(shared('./job-handlers.ts')).toContain(`./modules/${name}/handlers.js`);
    expect(shared('./errors.ts')).toContain(`./modules/${name}/errors.js`);
  });

  it('composes live routes, handlers and checked event definitions', () => {
    for (const name of names) expect(appRouter._def.record).toHaveProperty(name);
    expect(Object.keys(buildJobHandlers({} as AppDeps)).sort()).toEqual(
      [...jobRegistry.keys()].sort(),
    );
    for (const definition of eventRegistry.values())
      expect(definition.check).toBeTypeOf('function');
  });

  it('does not import another module through static or dynamic imports', () => {
    const offenders: string[] = [];
    for (const name of names) {
      const folder = resolve(src, 'modules', name);
      for (const file of readdirSync(folder, { recursive: true, encoding: 'utf8' })) {
        if (!file.endsWith('.ts')) continue;
        const filename = resolve(folder, file);
        const code = readFileSync(filename, 'utf8');
        for (const imported of ts.preProcessFile(code, true, true).importedFiles) {
          const path = imported.fileName;
          const target =
            ts.resolveModuleName(
              path,
              filename,
              {
                moduleResolution: ts.ModuleResolutionKind.Bundler,
              },
              ts.sys,
            ).resolvedModule?.resolvedFileName ?? resolve(folder, path);
          const other = /\/modules\/([^/]+)\//.exec(target)?.[1];
          if (other !== undefined && other !== name) offenders.push(`${name}/${file}: ${path}`);
          if (path.endsWith('/core-events.js') || path.endsWith('/registry.js')) {
            if (!file.endsWith('.test.ts')) offenders.push(`${name}/${file}: ${path}`);
          }
        }
      }
    }
    expect(offenders).toEqual([]);
  });
});

const tableWrites =
  /\b(?:insert\s+into|update|delete\s+from|truncate(?:\s+table)?|copy|merge\s+into)\s+(?:(?:"?public"?|\w+)\s*\.\s*)?"?(?:events|outbox_messages)"?(?![\w])/i;
const protectedTables = new Set(['events', 'outboxMessages']);
const rawAttemptStatusWrite =
  /\bupdate\s+(?:only\s+)?(?:(?:"[^"]+"|\w+)\s*\.\s*)?"?assessment_attempts"?(?!\w)[^;]*?\bset\s+(?:(?!\bwhere\b|\breturning\b)[^;])*?"?\bstatus"?\s*=(?!\s*'(?:in_progress|submitted|graded|expired)')/i;
const nonVoidStatuses = new Set(['in_progress', 'submitted', 'graded', 'expired']);
const writerCalls = new Set(['appendEventRow', 'recordEvent']);
const ormWrites = new Set(['insert', 'update', 'delete']);

function forbiddenWrites(
  source: ts.SourceFile,
  checker?: ts.TypeChecker,
  module = false,
  allowAttemptVoid = false,
): string[] {
  const offenders: string[] = [];
  function originalName(expression: ts.Expression): string {
    const target = ts.isPropertyAccessExpression(expression) ? expression.name : expression;
    const symbol = checker?.getSymbolAtLocation(target);
    if (symbol !== undefined && checker !== undefined) {
      return (symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol).name;
    }
    return ts.isIdentifier(target) ? target.text : '';
  }
  function isDirectVoidAllowed(node: ts.Node): boolean {
    if (!allowAttemptVoid) return false;
    for (let parent = node.parent; parent !== undefined; parent = parent.parent) {
      if (ts.isFunctionDeclaration(parent)) return parent.name?.text === 'voidAssessmentAttempt';
    }
    return false;
  }

  function savedBuilder(expression: ts.Expression): ts.Expression | undefined {
    while (ts.isParenthesizedExpression(expression)) expression = expression.expression;
    if (!ts.isIdentifier(expression)) return expression;
    const declaration = checker?.getSymbolAtLocation(expression)?.valueDeclaration;
    if (
      declaration !== undefined &&
      ts.isVariableDeclaration(declaration) &&
      declaration.getSourceFile() === source
    ) {
      let { initializer } = declaration;
      while (initializer !== undefined && ts.isParenthesizedExpression(initializer)) {
        initializer = initializer.expression;
      }
      return initializer;
    }
    return undefined;
  }

  function canVoid(values: ts.Expression | undefined): boolean {
    if (values === undefined || !ts.isObjectLiteralExpression(values)) return true;
    return values.properties.some((property) => {
      if (ts.isSpreadAssignment(property) || ts.isComputedPropertyName(property.name)) return true;
      if (
        (!ts.isIdentifier(property.name) && !ts.isStringLiteralLike(property.name)) ||
        property.name.text !== 'status'
      )
        return false;
      return (
        !ts.isPropertyAssignment(property) ||
        !ts.isStringLiteralLike(property.initializer) ||
        !nonVoidStatuses.has(property.initializer.text)
      );
    });
  }

  function visit(node: ts.Node): void {
    if (
      (ts.isStringLiteralLike(node) || ts.isTemplateLiteralToken(node)) &&
      tableWrites.test(node.text)
    ) {
      offenders.push('raw protected-table write');
    }
    if (
      ts.isStringLiteralLike(node) &&
      rawAttemptStatusWrite.test(node.text) &&
      !isDirectVoidAllowed(node)
    ) {
      offenders.push('raw attempt void');
    }
    if (ts.isTemplateExpression(node) && !isDirectVoidAllowed(node)) {
      let statement = node.head.text;
      for (const { expression, literal } of node.templateSpans) {
        statement +=
          originalName(expression) === 'assessmentAttempts'
            ? 'assessment_attempts'
            : ts.isStringLiteralLike(expression)
              ? `'${expression.text}'`
              : '?';
        statement += literal.text;
      }
      if (rawAttemptStatusWrite.test(statement)) offenders.push('raw attempt void');
    }
    if (ts.isCallExpression(node)) {
      const fn = originalName(node.expression);
      const table = node.arguments[0];
      if (fn === 'set' && ts.isPropertyAccessExpression(node.expression)) {
        const update = savedBuilder(node.expression.expression);
        if (
          update !== undefined &&
          ts.isCallExpression(update) &&
          originalName(update.expression) === 'update' &&
          update.arguments[0] !== undefined &&
          originalName(update.arguments[0]) === 'assessmentAttempts' &&
          canVoid(table) &&
          !isDirectVoidAllowed(node)
        ) {
          offenders.push('ORM attempt void');
        }
      }
      if (ormWrites.has(fn) && table !== undefined && protectedTables.has(originalName(table))) {
        offenders.push('ORM protected-table write');
      }
      if (module && (writerCalls.has(fn) || fn === 'sendEnvelope' || fn === 'enqueue')) {
        offenders.push('unscoped event or queue write');
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  return offenders;
}

it('detects forbidden ORM writes and quoted, schema-qualified raw SQL writes', () => {
  const source = ts.createSourceFile(
    'fixture.ts',
    [
      'tx.insert(events).values(row);',
      'tx.execute(sql`INSERT INTO "public"."events" VALUES (1)`);',
      "ctx.ports.queue.enqueue('profile.parse', payload);",
    ].join('\n'),
    ts.ScriptTarget.Latest,
    true,
  );
  expect(forbiddenWrites(source, undefined, true)).toEqual([
    'ORM protected-table write',
    'raw protected-table write',
    'unscoped event or queue write',
  ]);
});

it('detects direct attempt voids through ORM and raw SQL', () => {
  const source = ts.createSourceFile(
    'fixture.ts',
    [
      'tx.update(assessmentAttempts).set({ status: "voided" });',
      'tx.update(assessmentAttempts).set(input);',
      `tx.execute(sql\`UPDATE "public"."assessment_attempts" a SET "status" = 'voided' WHERE a.id = 1\`);`,
      'tx.execute(sql`UPDATE ONLY ${assessmentAttempts} SET status = ${status}`);',
      'tx.update(assessmentAttempts).set({ status: "expired" });',
      `tx.execute(sql\`UPDATE assessment_attempts SET status = 'expired'\`);`,
      `tx.execute(sql\`UPDATE assessment_attempts SET grading = NULL WHERE status = 'voided'\`);`,
    ].join('\n'),
    ts.ScriptTarget.Latest,
    true,
  );
  expect(forbiddenWrites(source)).toEqual([
    'ORM attempt void',
    'ORM attempt void',
    'raw attempt void',
    'raw attempt void',
  ]);
});

it.each([
  {
    name: 'reports a void on a saved attempt update builder',
    writes: `const attemptUpdate = tx.update(assessmentAttempts);
             attemptUpdate.set({ status: 'voided' });`,
    expected: ['ORM attempt void'],
  },
  {
    name: 'reports a void on a saved builder in parentheses',
    writes: `const attemptUpdate = ((tx.update(assessmentAttempts)));
             (attemptUpdate).set({ status: 'voided' });`,
    expected: ['ORM attempt void'],
  },
  {
    name: 'allows non-void updates and shadowed builders for another table',
    writes: `const attemptUpdate = tx.update(assessmentAttempts);
             attemptUpdate.set({ status: 'expired' });
             {
               const attemptUpdate = tx.update(anotherTable);
               attemptUpdate.set({ status: 'voided' });
             }`,
    expected: [],
  },
])('$name', ({ writes, expected }) => {
  const filename = 'fixture.ts';
  const source = ts.createSourceFile(filename, writes, ts.ScriptTarget.Latest, true);
  const options = { noLib: true, types: [] };
  const host = ts.createCompilerHost(options);
  host.getSourceFile = (name) => (name === filename ? source : undefined);
  const checker = ts.createProgram([filename], options, host).getTypeChecker();
  expect(forbiddenWrites(source, checker)).toEqual(expected);
});

it('restricts event, outbox and attempt void writes to their approved entry points', () => {
  const roots = [src, resolve(src, '../../../packages/db/src'), resolve(src, '../../worker/src')];
  const filenames = roots.flatMap((root) =>
    readdirSync(root, { recursive: true, encoding: 'utf8' })
      .filter((file) => file.endsWith('.ts') && !file.endsWith('.test.ts'))
      .map((file) => resolve(root, file)),
  );
  const program = ts.createProgram(filenames, {
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    module: ts.ModuleKind.ESNext,
    skipLibCheck: true,
  });
  const checker = program.getTypeChecker();
  const approved = [
    '/core/jobs/outbox.ts',
    '/core/jobs/relay.ts',
    '/core/jobs/recovery.ts',
    '/core/jobs/delivery.ts',
    '/core/cleanup.ts',
    // pnpm demo:reset deletes the events and queued jobs of the stages it undoes.
    '/core/demo-reset/writes.ts',
    '/packages/db/src/append-event.ts',
    '/packages/db/src/seed.ts',
    '/packages/db/src/seed-final-demo.ts',
  ];
  const offenders = filenames.flatMap((filename) => {
    const source = program.getSourceFile(filename);
    if (source === undefined) throw new Error('source file missing');
    const approvedEvents = approved.some((suffix) => filename.endsWith(suffix));
    return forbiddenWrites(
      source,
      checker,
      filename.startsWith(resolve(src, 'modules') + '/'),
      filename === resolve(src, '../../../packages/db/src/assessment-attempts.ts'),
    )
      .filter((violation) => !approvedEvents || violation.endsWith('attempt void'))
      .map((violation) => `${filename}: ${violation}`);
  });
  expect(offenders).toEqual([]);
  // Type-checking all the source is slow on a busy machine. It can't wait on a service.
}, 120_000);

it('keeps direct personal-data writes in the reviewed writer functions', () => {
  const personTables = new Set([
    'users',
    'sessions',
    'expertProfiles',
    'files',
    'fakeProviderStates',
    'fakePdfArtifacts',
    'applications',
    'applicationSteps',
    'assessmentAttempts',
    'expertStepResults',
    'identityVerifications',
    'contracts',
    'notes',
    'notifications',
    'offers',
    'integritySignals',
    'projectAssignments',
    'projectInvitations',
    'projectConsents',
    'agreementAddenda',
    'stepWaivers',
    'applicationDecisionRequests',
    'resultChangeNotices',
    'providerOperations',
    'projectAssignmentTerms',
    'headcountChallenges',
    'prospects',
    'prospectSourceRecords',
    'outreachEnrollments',
    'contactSuppressions',
    'assignmentWorkSamples',
    'assignmentQualityReviews',
    'aiAssessments',
  ]);
  const found = new Set<string>();
  const roots = [src, resolve(src, '../../worker/src')];
  const filenames = roots.flatMap((root) =>
    readdirSync(root, { recursive: true, encoding: 'utf8' })
      .filter(
        (file) =>
          file.endsWith('.ts') && !file.endsWith('.test.ts') && !file.startsWith('testing/'),
      )
      .map((file) => resolve(root, file)),
  );
  const program = ts.createProgram(filenames, {
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    module: ts.ModuleKind.ESNext,
    skipLibCheck: true,
  });
  const checker = program.getTypeChecker();
  for (const filename of filenames) {
    const source = program.getSourceFile(filename);
    if (source === undefined) throw new Error('source file missing');
    function visit(node: ts.Node): void {
      if (
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        ormWrites.has(node.expression.name.text)
      ) {
        const table = node.arguments[0];
        if (table && ts.isIdentifier(table)) {
          const imported = checker.getSymbolAtLocation(table);
          const symbol =
            imported &&
            (imported.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(imported) : imported);
          if (symbol && personTables.has(symbol.name)) {
            let name = '(unnamed)';
            for (
              let current: ts.Node | undefined = node.parent;
              current;
              current = current.parent
            ) {
              if (
                (ts.isFunctionDeclaration(current) || ts.isMethodDeclaration(current)) &&
                current.name &&
                ts.isIdentifier(current.name)
              ) {
                name = current.name.text;
                break;
              }
            }
            found.add(`${relative(src, filename)}:${name}:${symbol.name}`);
          }
        }
      }
      ts.forEachChild(node, visit);
    }
    visit(source);
  }
  expect([...found].sort()).toEqual([
    'core/auth/service.ts:insertExpert:users',
    'core/auth/sessions.ts:claimStaleSession:sessions',
    'core/auth/sessions.ts:createSession:sessions',
    'core/auth/sessions.ts:renewSession:sessions',
    'core/auth/sessions.ts:revokeSession:sessions',
    // pnpm demo:reset only: local databases and the approved AWS demo. Each undoes one
    // journey stage inside the reset's single transaction.
    'core/demo-reset/writes.ts:clearProfileCv:expertProfiles',
    'core/demo-reset/writes.ts:clearProfileDetails:expertProfiles',
    'core/demo-reset/writes.ts:deleteAgreements:agreementAddenda',
    'core/demo-reset/writes.ts:deleteAgreements:projectConsents',
    'core/demo-reset/writes.ts:deleteApplication:applicationSteps',
    'core/demo-reset/writes.ts:deleteApplication:applications',
    'core/demo-reset/writes.ts:deleteAssignments:projectAssignmentTerms',
    'core/demo-reset/writes.ts:deleteAssignments:projectAssignments',
    'core/demo-reset/writes.ts:deleteAttempts:applicationSteps',
    'core/demo-reset/writes.ts:deleteAttempts:assessmentAttempts',
    'core/demo-reset/writes.ts:deleteAttempts:expertStepResults',
    'core/demo-reset/writes.ts:deleteAttempts:resultChangeNotices',
    'core/demo-reset/writes.ts:deleteContracts:contracts',
    'core/demo-reset/writes.ts:deleteContracts:providerOperations',
    'core/demo-reset/writes.ts:deleteEvents:integritySignals',
    'core/demo-reset/writes.ts:deleteEvents:notifications',
    'core/demo-reset/writes.ts:deleteExpertAccount:users',
    'core/demo-reset/writes.ts:deleteExpertLeftovers:expertStepResults',
    'core/demo-reset/writes.ts:deleteExpertLeftovers:integritySignals',
    'core/demo-reset/writes.ts:deleteExpertLeftovers:notes',
    'core/demo-reset/writes.ts:deleteExpertOperations:providerOperations',
    'core/demo-reset/writes.ts:deleteFakeProviderRefs:fakeProviderStates',
    'core/demo-reset/writes.ts:deleteFiles:files',
    'core/demo-reset/writes.ts:deleteIdentityChecks:identityVerifications',
    'core/demo-reset/writes.ts:deleteIdentityChecks:providerOperations',
    'core/demo-reset/writes.ts:deleteOffers:offers',
    'core/demo-reset/writes.ts:deleteProviderOperations:providerOperations',
    'core/demo-reset/writes.ts:reopenConsents:projectConsents',
    'core/demo-reset/writes.ts:reopenOffer:offers',
    'core/demo-reset/writes.ts:updateApplication:applications',
    'core/demo-reset/writes.ts:updateStep:applicationSteps',
    'core/email/send-templated-email.ts:sendTemplatedEmail:notifications',
    // Hours and time zone. Locks the expert for personal data first, like saveDetails.
    'core/expert-availability.ts:saveAvailability:expertProfiles',
    'core/fake-providers/store.ts:abandonArtifact:fakePdfArtifacts',
    'core/fake-providers/store.ts:cleanup:fakePdfArtifacts',
    'core/fake-providers/store.ts:cleanup:fakeProviderStates',
    'core/fake-providers/store.ts:create:fakeProviderStates',
    'core/fake-providers/store.ts:extendPdfArtifactClaim:fakePdfArtifacts',
    'core/fake-providers/store.ts:fenceArtifacts:fakePdfArtifacts',
    'core/fake-providers/store.ts:finishPdfArtifactClaim:fakePdfArtifacts',
    'core/fake-providers/store.ts:replace:fakePdfArtifacts',
    'core/fake-providers/store.ts:replace:fakeProviderStates',
    'core/fake-providers/store.ts:reserveArtifact:fakePdfArtifacts',
    'core/files/service.ts:publishCheckedUpload:files',
    'core/files/service.ts:requestUpload:files',
    'core/files/service.ts:saveSignedContractFile:files',
    'core/upload-cleanup.ts:acknowledgeUploadCleanup:files',
    'core/upload-cleanup.ts:claimUploadCleanup:files',
    'modules/applications/advance.ts:changeStatus:applications',
    'modules/applications/advance.ts:saveProofStep:applicationSteps',
    'modules/applications/reconcile.ts:projectResult:expertStepResults',
    'modules/applications/reconcile.ts:updateStep:applicationSteps',
    // Only startApplication and quickApply call this. Each first locks and checks
    // the expert FOR UPDATE, then locks the project, job, job steps and profile in order.
    'modules/applications/submission.ts:insertDraft:applicationSteps',
    'modules/applications/submission.ts:insertDraft:applications',
    'modules/assessments/answers.ts:saveAnswers:assessmentAttempts',
    'modules/assessments/held-results.ts:releaseHeldResult:assessmentAttempts',
    'modules/assessments/lifecycle.ts:closeIfDue:assessmentAttempts',
    'modules/assessments/lifecycle.ts:handIn:assessmentAttempts',
    'modules/assessments/lifecycle.ts:holdForReview:assessmentAttempts',
    'modules/assessments/lifecycle.ts:tryMarking:assessmentAttempts',
    'modules/assessments/practice.ts:settlePracticeAttempt:assessmentAttempts',
    'modules/assessments/practice.ts:startPracticeOnce:assessmentAttempts',
    'modules/assessments/practice.ts:updatePractice:assessmentAttempts',
    'modules/assessments/start.ts:endUnreachable:assessmentAttempts',
    'modules/assessments/start.ts:startAttempt:assessmentAttempts',
    'modules/experts/cv-service.ts:attachCv:expertProfiles',
    'modules/experts/cv-service.ts:materializeDemoCv:files',
    'modules/experts/details.ts:writeDetails:expertProfiles',
    'modules/experts/record.ts:insertNote:notes',
    'modules/experts/record.ts:removeExpertFromPool:expertProfiles',
    // Emails: the send holds KEY SHARE on the recipient, so erasure (FOR UPDATE) either
    // waits and then deletes the row, or runs first and the send sees the erased user.
    'modules/notifications/deliver-email.ts:claim:notifications',
    'modules/notifications/deliver-email.ts:deliverEmail:notifications',
    'modules/notifications/deliver-email.ts:record:notifications',
    'modules/notifications/write-notifications.ts:writeNotifications:notifications',
    'modules/onboarding/contracts.ts:reserveContract:providerOperations',
    'modules/onboarding/contracts.ts:saveContractLink:contracts',
    'modules/onboarding/contracts.ts:saveContractLink:providerOperations',
    'modules/onboarding/contracts.ts:saveDeclined:contracts',
    'modules/onboarding/contracts.ts:saveDraft:contracts',
    'modules/onboarding/contracts.ts:saveSigned:contracts',
    'modules/onboarding/contracts.ts:saveVoided:contracts',
    'modules/onboarding/identity.ts:cancelPending:identityVerifications',
    'modules/onboarding/identity.ts:reserveIdentity:providerOperations',
    'modules/onboarding/identity.ts:saveIdentityLink:identityVerifications',
    'modules/onboarding/identity.ts:saveIdentityLink:providerOperations',
    'modules/onboarding/identity.ts:saveIdentityResult:identityVerifications',
    'modules/onboarding/offers.ts:endOffer:offers',
    'modules/onboarding/offers.ts:insertOffer:offers',
    'modules/onboarding/offers.ts:respondToOffer:offers',
    'modules/onboarding/operations.ts:endOperation:providerOperations',
    'modules/onboarding/operations.ts:endOperationsForErasure:providerOperations',
    'modules/onboarding/operations.ts:markHandedIn:providerOperations',
    'modules/onboarding/operations.ts:saveReopened:providerOperations',
    // Prospects are people who never signed up. Golden fields, merges and
    // erasure each have one writer; source records are inserted once.
    'modules/outreach/identity.ts:importRecords:prospects',
    'modules/outreach/identity.ts:insertRecord:prospectSourceRecords',
    'modules/outreach/identity.ts:markAllUnchecked:prospects',
    'modules/outreach/identity.ts:mergePair:prospects',
    'modules/outreach/identity.ts:refreshGolden:prospects',
    'modules/outreach/identity.ts:resolveIdentities:prospects',
    'modules/outreach/outreach.ts:deliverEmail:outreachEnrollments',
    'modules/outreach/outreach.ts:linkProspect:outreachEnrollments',
    'modules/outreach/outreach.ts:linkProspect:prospects',
    'modules/outreach/outreach.ts:scrubProspect:outreachEnrollments',
    'modules/outreach/outreach.ts:scrubProspect:prospectSourceRecords',
    'modules/outreach/outreach.ts:scrubProspect:prospects',
    'modules/outreach/outreach.ts:startOutreach:outreachEnrollments',
    'modules/outreach/outreach.ts:startOutreach:prospects',
    'modules/outreach/outreach.ts:suppress:contactSuppressions',
    'modules/outreach/outreach.ts:unsubscribe:outreachEnrollments',
    'modules/outreach/outreach.ts:unsubscribe:prospects',
    'modules/profiles/save-terms.ts:saveTerms:expertProfiles',
    'modules/profiles/write-parsed-profile.ts:writeParsedProfile:expertProfiles',
    'modules/projects/invitations.ts:respondToInvitation:projectInvitations',
    'modules/projects/invitations.ts:sendInvitations:projectInvitations',
    'modules/quality/demo.ts:seedQualityDemo:aiAssessments',
    'modules/quality/demo.ts:seedQualityDemo:assignmentQualityReviews',
    'modules/quality/demo.ts:seedQualityDemo:assignmentWorkSamples',
    'modules/quality/demo.ts:seedQualityDemo:projectAssignments',
    // Erasure deletes every quality row for the erased expert's assignments.
    'modules/quality/hooks.ts:eraseQualityData:aiAssessments',
    'modules/quality/hooks.ts:eraseQualityData:assignmentQualityReviews',
    'modules/quality/hooks.ts:eraseQualityData:assignmentWorkSamples',
    'modules/quality/review.ts:recomputeReviews:assignmentQualityReviews',
    'modules/quality/service.ts:overrideTier:assignmentQualityReviews',
    'modules/quality/service.ts:submitReview:assignmentQualityReviews',
    'modules/quality/service.ts:submitReview:assignmentWorkSamples',
    // A compliance breach's reason (C5). submitReview locks the expert for personal data first.
    'modules/quality/service.ts:writeBreachNote:notes',
    'modules/staffing/assignment-action.ts:saveAssignment:projectAssignmentTerms',
    'modules/staffing/assignment-action.ts:saveAssignment:projectAssignments',
    'modules/staffing/assignment-action.ts:saveAssignment:projectConsents',
    'modules/staffing/consent.ts:endConsent:projectConsents',
    'modules/staffing/consent.ts:saveAgreement:agreementAddenda',
    'modules/staffing/consent.ts:saveAgreement:projectConsents',
    'modules/staffing/consent.ts:saveEarlierText:agreementAddenda',
    'modules/staffing/ending.ts:removeAssignment:projectAssignments',
    // The made-up 500-expert scale seed (local and the AWS demo only, refused in production).
    'scale-seed-data.ts:seedScale:applications',
    'scale-seed-data.ts:seedScale:assessmentAttempts',
    'scale-seed-data.ts:seedScale:assignmentWorkSamples',
    'scale-seed-data.ts:seedScale:expertProfiles',
    'scale-seed-data.ts:seedScale:offers',
    'scale-seed-data.ts:seedScale:projectAssignments',
    'scale-seed-data.ts:seedScale:users',
  ]);
  // This also type-checks the source, so it needs the same limit.
}, 120_000);
