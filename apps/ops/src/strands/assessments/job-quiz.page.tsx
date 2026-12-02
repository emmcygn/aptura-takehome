import {
  ActionRow,
  Badge,
  Button,
  ButtonLink,
  Card,
  Checkbox,
  EmptyState,
  ErrorState,
  Field,
  Input,
  RadioGroup,
  Textarea,
} from '@aptura/ui';
import { useQuery } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import type { PageProps } from '../../pages';
import { describeProblem } from '../../problems';
import { usePrivateApi } from '../../router';

type Option = { text: string; correct: boolean };
type Question = { prompt: string; options: Option[] };
type Draft = { title: string; passMark: number; holdForReview: boolean; questions: Question[] };

const blankQuestion = (): Question => ({
  prompt: '',
  options: [
    { text: '', correct: true },
    { text: '', correct: false },
  ],
});
const blankDraft = (): Draft => ({
  title: '',
  passMark: 70,
  // A person checks every fail before the expert is told (compliance C6).
  holdForReview: true,
  questions: [blankQuestion(), blankQuestion(), blankQuestion()],
});

export default function Page({ params }: PageProps) {
  const jobId = params.jobId ?? '';
  const { rpc, query, queryClient } = usePrivateApi();
  const key = ['assessments', 'jobQuiz', jobId] as const;
  const saved = useQuery(
    query(key, (api, signal) => api.assessments.jobQuiz.get.query({ jobId }, { signal })),
  );
  const [form, setForm] = useState<Draft>(blankDraft);
  const [loadedVersion, setLoadedVersion] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const draft = saved.data?.quiz?.draft ?? null;
  useEffect(() => {
    if (draft !== null && draft.versionId !== loadedVersion) {
      setForm({
        title: draft.title,
        passMark: draft.passMark,
        holdForReview: draft.holdForReview,
        questions: draft.questions,
      });
      setLoadedVersion(draft.versionId);
    }
  }, [draft, loadedVersion]);

  if (saved.isPending) return <p role="status">Loading quiz…</p>;
  if (saved.isError) {
    return (
      <ErrorState message={describeProblem(saved.error).message} onRetry={() => saved.refetch()} />
    );
  }
  if (!/^[0-9a-f-]{36}$/i.test(jobId)) {
    return (
      <EmptyState
        title="This job does not exist."
        action={<ButtonLink href="/jobs">Back to jobs</ButtonLink>}
      />
    );
  }

  const quiz = saved.data.quiz;
  const active = quiz?.draft ?? null;
  const setQuestion = (index: number, next: Question) =>
    setForm((current) => ({
      ...current,
      questions: current.questions.map((question, at) => (at === index ? next : question)),
    }));
  const refresh = async () => {
    await queryClient.invalidateQueries({ queryKey: key });
    await saved.refetch();
  };
  const run = async (work: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    setMessage(null);
    try {
      await work();
      await refresh();
    } catch (caught) {
      setError(describeProblem(caught).message);
    } finally {
      setBusy(false);
    }
  };
  // Checked here too, so the field is highlighted instead of the server sending a 400 (swarm minor 8).
  const passMarkInvalid =
    !Number.isFinite(form.passMark) || form.passMark < 0 || form.passMark > 100;
  const save = () => {
    if (passMarkInvalid) {
      setMessage(null);
      setError('Check the highlighted fields.');
      return Promise.resolve();
    }
    return run(async () => {
      if (active === null) {
        await rpc.assessments.jobQuiz.createDraft.mutate({ jobId, quiz: form });
      } else {
        await rpc.assessments.jobQuiz.updateDraft.mutate({
          jobId,
          versionId: active.versionId,
          quiz: form,
        });
      }
      setMessage('Draft saved.');
    });
  };

  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-wrap items-center gap-3">
        <ButtonLink href={`/jobs/${jobId}`}>Back to job</ButtonLink>
        {quiz?.published !== null && quiz?.published !== undefined && (
          <Badge tone="success">Version {quiz.published.version} published</Badge>
        )}
      </div>

      {active === null && quiz?.published != null ? (
        <Card>
          <h2 className="font-heading text-xl">{quiz.published.title}</h2>
          <p className="mt-2 text-ink-muted">
            Experts use version {quiz.published.version}. Create a new version to change it;
            existing attempts stay on the version they started.
          </p>
          <Button
            className="mt-4"
            loading={busy}
            onClick={() =>
              run(async () => {
                await rpc.assessments.jobQuiz.createVersion.mutate({
                  jobId,
                  fromVersionId: quiz.published?.versionId ?? '',
                });
                setLoadedVersion(null);
              })
            }
          >
            Create new version
          </Button>
        </Card>
      ) : (
        <>
          <Card>
            <h2 className="font-heading text-xl">Quiz details</h2>
            <div className="mt-4 flex flex-col gap-4">
              <Field label="Title" required>
                <Input
                  value={form.title}
                  onChange={(event) => setForm({ ...form, title: event.target.value })}
                />
              </Field>
              <Field
                label="Pass mark (%)"
                required
                hint="Enter a number from 0 to 100."
                error={passMarkInvalid ? 'Enter a number from 0 to 100.' : undefined}
              >
                <Input
                  inputMode="decimal"
                  value={String(form.passMark)}
                  onChange={(event) => setForm({ ...form, passMark: Number(event.target.value) })}
                />
              </Field>
              <Checkbox
                label="Hold fails for review"
                hint="Recommended: a person checks every fail before the expert is told. Passes are shared at once."
                checked={form.holdForReview}
                onCheckedChange={(checked) => setForm({ ...form, holdForReview: checked })}
              />
              <p className="text-sm text-ink-muted">
                Time limit: 15 minutes. Experts can ask for extra time from the quiz start page.
              </p>
            </div>
          </Card>

          {form.questions.map((question, questionIndex) => (
            <Card
              key={questionIndex}
              title={`Question ${questionIndex + 1}`}
              actions={
                form.questions.length > 3 ? (
                  <Button
                    variant="danger"
                    size="sm"
                    onClick={() =>
                      setForm({
                        ...form,
                        questions: form.questions.filter((_, index) => index !== questionIndex),
                      })
                    }
                  >
                    Remove question
                  </Button>
                ) : undefined
              }
            >
              <div className="mt-4 flex flex-col gap-4">
                <Field label="Question" required>
                  <Textarea
                    rows={3}
                    value={question.prompt}
                    onChange={(event) =>
                      setQuestion(questionIndex, { ...question, prompt: event.target.value })
                    }
                  />
                </Field>
                <RadioGroup
                  label="Correct option"
                  value={String(
                    Math.max(
                      0,
                      question.options.findIndex((option) => option.correct),
                    ),
                  )}
                  options={question.options.map((_, index) => ({
                    value: String(index),
                    label: String(index + 1),
                  }))}
                  onValueChange={(value) =>
                    setQuestion(questionIndex, {
                      ...question,
                      options: question.options.map((option, index) => ({
                        ...option,
                        correct: index === Number(value),
                      })),
                    })
                  }
                />
                {question.options.map((option, optionIndex) => (
                  <div className="flex items-end gap-3" key={optionIndex}>
                    <div className="grow">
                      <Field label={`Option ${optionIndex + 1}`} required>
                        <Input
                          value={option.text}
                          onChange={(event) =>
                            setQuestion(questionIndex, {
                              ...question,
                              options: question.options.map((savedOption, index) =>
                                index === optionIndex
                                  ? { ...savedOption, text: event.target.value }
                                  : savedOption,
                              ),
                            })
                          }
                        />
                      </Field>
                    </div>
                    {question.options.length > 2 && (
                      <Button
                        size="sm"
                        onClick={() => {
                          const options = question.options.filter(
                            (_, index) => index !== optionIndex,
                          );
                          if (!options.some((item) => item.correct))
                            options[0] = { ...options[0]!, correct: true };
                          setQuestion(questionIndex, { ...question, options });
                        }}
                      >
                        Remove
                      </Button>
                    )}
                  </div>
                ))}
                {question.options.length < 5 && (
                  <Button
                    size="sm"
                    onClick={() =>
                      setQuestion(questionIndex, {
                        ...question,
                        options: [...question.options, { text: '', correct: false }],
                      })
                    }
                  >
                    Add option
                  </Button>
                )}
              </div>
            </Card>
          ))}

          <ActionRow>
            <Button variant="primary" loading={busy} onClick={save}>
              Save draft
            </Button>
            {form.questions.length < 10 && (
              <Button
                onClick={() =>
                  setForm({ ...form, questions: [...form.questions, blankQuestion()] })
                }
              >
                Add question
              </Button>
            )}
            {active !== null && (
              <Button
                loading={busy}
                onClick={() =>
                  run(async () => {
                    await rpc.assessments.jobQuiz.updateDraft.mutate({
                      jobId,
                      versionId: active.versionId,
                      quiz: form,
                    });
                    await rpc.assessments.jobQuiz.publish.mutate({
                      jobId,
                      versionId: active.versionId,
                    });
                    setLoadedVersion(null);
                    setMessage('Quiz published.');
                  })
                }
              >
                Publish quiz
              </Button>
            )}
          </ActionRow>
        </>
      )}
      {message !== null && (
        <p role="status" className="font-medium">
          {message}
        </p>
      )}
      {error !== null && (
        <p role="alert" className="font-medium text-danger">
          {error}
        </p>
      )}
    </div>
  );
}
