# CV parser

This makes private profile suggestions from an expert's CV. **It's off by
default. Use made-up CVs only until it has had an independent security and data
review, and erasure clears its data.** Nothing has been sent to Claude yet, so
its accuracy, speed and real cost are unknown.

## How it works

1. Uploading hasn't changed. Attaching a CV for the first time queues
   `profile.parse`, with only the expert and file IDs.
2. The worker takes the [locks in order](data-model.md#lock-order). It checks that
   the expert is active and not blocked or erased, and that this is their
   attached, checked, newest CV. It saves a 90-second lease and queues a check
   for 120 seconds later, so a crash can't leave a CV waiting forever.
3. With no transaction open, it reads the file, checks it's unchanged since
   upload, gets its text in a separate thread, and asks for suggestions.
4. **Our code checks every quote and value.** The headline and summary are the
   quotes themselves. Skills and fields must be on our list and named in their
   quotes. Other values must be in their own quotes, or they're removed. If a
   job title or qualification isn't in its quote, the whole item is removed.
5. It takes the locks and makes the checks in step 2 again. It only saves if it
   still has its lease. An old or repeated job can't replace newer results.
6. The expert accepts, edits or rejects each field. Only the first decision
   counts, and repeats return what's saved. Accept and Edit are refused if the
   profile or newest CV has changed. Reject is refused if the CV has changed.

The database allows one suggestion for each field in a CV, so **a decision
covers the whole field**. To keep part of a list, choose Edit. Accepted skills
and fields become the expert's own through the same code as the picker. Ops can
then see them, and they're used for ranking. Their quotes aren't saved as proof.
Ranking, search and ops pages don't read the other fields. Licences,
certifications and degrees never count as proof, and nothing writes to
`credential_reviews`.

### How quotes are matched

The same clean-up is used on the CV and each quote: Unicode NFC, plain letters
for PDF ligatures, and no soft hyphens, zero-width spaces or byte order marks.
Other control characters become spaces, and a run of spaces and line breaks counts as
one space. Everything else must match exactly, including letter case,
punctuation, accents and digits. A quote must be 3 to 240 characters, start and
end at whole words, and stay on one page. When checking a value against its
quote, only letter case may differ.

**A match only shows that the words are in the CV.** They may be false, about
someone else or misunderstood. "I haven't used Python" contains "Python", and a
CV can quote its own hidden instructions. That's why the expert has to decide.

## Switches

| Setting                                           | What happens                                                             |
| ------------------------------------------------- | ------------------------------------------------------------------------ |
| `CV_PARSING` unset or `off`                       | Jobs finish without reading anything. Saved results are hidden.          |
| `CV_PARSING=demo`                                 | Matches words from our list, with no model. Labelled "Demo suggestions". |
| `CV_PARSING=anthropic` + `LLM_PROVIDER=anthropic` | Sends CV text to Claude. It also needs `ANTHROPIC_API_KEY`.              |
| `CV_PARSING=claude`                               | Demo only: a small Claude model, with demo suggestions as a fallback.    |

Use the same settings for the API and worker. `LLM_PROVIDER` is still `fake` by
default outside production. **Production refuses demo mode, and won't start with
the Claude adapter because it isn't approved for production.** Only approve it
after the review. CVs added while reading is off aren't read later. If it's
turned off during an attempt, that CV can stay "waiting", and adding a new CV is
the only way to start again. There's no retry button.

## Limits

| What                 | Limit                                                                             |
| -------------------- | --------------------------------------------------------------------------------- |
| Files                | Text files, and PDFs with readable text, up to 5 MB and 10 pages                  |
| Text                 | 120,000 characters before cleaning and 30,000 after. It's never cut short.        |
| Preparing            | 12 seconds in total, with up to 5 for the text. One file at a time in each worker |
| Thread's memory      | 128 MB old and 32 MB young JavaScript heap                                        |
| Claude               | 40 seconds and 6,000 output tokens, including thinking. Effort is `low`.          |
| Attempts for each CV | 3, after waits of 1 and 5 minutes. Only temporary problems are retried.           |
| CVs for each expert  | 10 in 24 hours                                                                    |

The SDK doesn't retry. A refusal, cut-off reply, invalid output or rejected
request isn't retried. DOCX, scanned, encrypted, broken and oversized files get a
clear "can't be read yet" status. If only some pages have text, the page says so.

## What's sent to Anthropic

Only the cleaned CV text, fixed instructions, our lists of skills and fields, and
the output format are sent. **The text can include a name, address, employers
and anything else in the CV.** We remove most email addresses, links and phone
numbers first, but some can be missed. We don't send our IDs, the filename or the
file itself.

The model gets no tools, URLs or actions. The CV goes in the user message,
between random markers, and the instructions go in the system message. The
adapter always uses Anthropic's own address and turns off SDK logging and
tracing. Our logs, events, jobs and errors contain only IDs and fixed codes.

The adapter uses `messages.create` with `output_config.format`, and checks
`stop_reason` before reading any output. It doesn't use the SDK's `parse`, which
reads the output first and can repeat it in errors. Citations can't be used with
this format. **Server-side refusal fallbacks are off**, because the docs don't
say they work with it. They'd send the CV to a second model, and a refusal
and the second attempt could both be billed. Anthropic's structured outputs
docs say the output format, which has no CV data, can be cached for up to 24
hours. Check the account's own data agreement before using real data.

## Review before hosting or using real data

- **PDFs:** nothing limits memory outside the thread's JavaScript heap, such as
  the buffers pdf.js unpacks streams into, or CPU time. Only elapsed time is
  limited. **A thread isn't a sandbox, so a bad PDF could still crash the worker.**
  Consider a separate process or container with strict limits and no network.
- **Packages:** `unpdf` 1.9.1 (MIT, Node 22 or later) includes pdf.js 6.4.299
  (Apache-2.0). It reads PDFs without a native canvas, and no PDF text library
  was installed before. Version 2.2.1 needs Node 24, and **1.x may stop getting
  security fixes**. `@anthropic-ai/sdk` 1.9.0 is **Apache-2.0**. The first
  commit message wrongly says MIT.
- **Erasure:** it's still off, and **nothing clears this data**. CV text, results
  and suggestions stay in the database, even after a newer CV is added.
- **Timing:** a long CV may need more than Claude's 40 seconds, and the worker
  allows 60 for the whole job. A request that times out may still be billed,
  and can be tried up to three times.
- **Not checked:** Node 22.22.2, the full app, worker build or browser tests,
  hosting, real API behaviour, or PDFs with columns or unusual fonts.
- **Sensitive details:** the instructions say to leave these out, but that isn't
  guaranteed. A quoted headline or summary could include them.

## Paid eval

The eval has ten CVs made up for it. Its tests only check its own code. **Only a
paid run can show how Claude does, and even that can't prove accuracy on real
CVs.** It counts expected values found, values that should never appear, fields
that should be empty, and wrong quotes before our checks remove them. It prints
scores and times, but no CV text.

To see the plan without sending anything, run this from `apps/api`:

```bash
NODE_ENV=test node --import tsx src/modules/profiles/cv/eval/run.ts
```

**Get the owner's approval before each paid run.** The plan shows the model,
calls and maximum cost. It's currently 10 calls to `claude-opus-5-5`, with no
retries, for at most **$1.56**. That uses $4 per million input tokens and $20 per
million output tokens, including thinking. It assumes every call uses all 6,000
output tokens, counts each byte as an input token, and adds 3,000 tokens for
each call.

The person running it sets a key for that one command. Don't save it in a file
or shell history:

```bash
read -rs "CV_EVAL_API_KEY?Key: " && export CV_EVAL_API_KEY   # zsh
NODE_ENV=test node --import tsx src/modules/profiles/cv/eval/run.ts --paid
unset CV_EVAL_API_KEY
```

It asks you to type the exact number of calls and maximum cost. It won't run
without a terminal, and never uses an env file, `ANTHROPIC_API_KEY` or a
saved login.

## Claude eval

`CV_PARSING=claude` is described in [architecture.md](architecture.md#claude-cv-reader-for-the-demo-cv_parsingclaude).
Its eval scores precision and recall of skills and fields, and years of experience, on the same ten
made-up CVs, after our checks. `pnpm cv:eval` prints the plan and the demo reader's scores, and sends
nothing. A paid run is at most 20 calls to `claude-haiku-5-5` for **$0.04**. The person running it
sets the key for that one command:

```bash
read -rs "CV_EVAL_API_KEY?Key: " && export CV_EVAL_API_KEY   # zsh
pnpm cv:eval --paid
unset CV_EVAL_API_KEY
```
