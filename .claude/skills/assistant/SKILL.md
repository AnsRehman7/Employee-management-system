---
name: assistant
description: How the Emplytic workspace assistant (AI chatbot) works — the interpret/execute split, signed plans, entity resolution, and the action allowlist. Load before adding a new assistant action type, changing the prompt, debugging a wrong or refused assistant response, or changing which model is used. Triggers on assistant, chatbot, chat, LLM, Groq, prompt, action plan, natural language, intent, tool calling.
---

# Workspace assistant

Natural-language commands that create projects and tasks and assign work. The model
proposes; the person confirms; the ordinary services execute.

```
frontend/src/components/ChatAssistant.jsx   panel, preview, Apply / Discard
backend/src/routes/assistant.routes.js      POST /interpret · POST /execute
backend/src/services/assistant.service.js   prompt, coercion, plan signing  (no DB)
backend/src/services/assistantResolver.service.js   name -> row matching   (pure)
backend/src/services/assistantReport.service.js     read-only answers (task_report queries)
backend/src/services/assistantRunner.service.js     resolve, gate, execute
```

## What the model sees

`loadContext` builds a snapshot scoped exactly like the list endpoints: an employee without
`tasks.view_all` gets only their own tasks, and every count in the prompt covers only those.
The prompt carries projects with per-status task counts, team members with workload, up to
150 tasks, a literal 28-day calendar (models miscount weekdays), and the last 10 turns of
conversation sent by the panel so "assign it to Sara" resolves. Workspace text is flattened
by `cell()` so a task title cannot start a new prompt section.

## Questions are counted by the database, not the model

Any count, total, list, "who"/"which", or breakdown is emitted as a `data_query`: an entity
from `QUERY_ENTITIES` (tasks, projects, members, meetings, time_logs, attendance), allowlisted
filters, optional `groupBy`, optional `list`. `assistantReport.service.js` compiles it into a
Prisma query and words the answer. **The model never writes SQL or Prisma** — raw model SQL on
a shared multi-tenant database is one prompt injection away from a cross-tenant read.

Each entity's builder ANDs the caller's scope with the filters (never merges), mirroring the
matching page: own tasks/time without `tasks.view_all`, own projects without
`projects.view_all`, own meetings without `meetings.manage`, team directory only with the
`/users/employees` permissions. Time logs have no `organizationId` — tenancy comes through
`task`. Attendance goes through `getAttendanceSummary`, so business-day rules come for free;
never group scans by date in the assistant. Adding an entity: extend `QUERY_ENTITIES` and the
status words in `assistant.service.js`, add a pure `build*Where` plus runner here, document its
filters in `buildPrompt`, and test the scope in `backend/test/assistant.test.js`.

## The rules that make it safe

**Never let the model write.** `/interpret` only ever returns a preview. `/execute` runs a
plan the user pressed Apply on. Do not add an endpoint that does both.

**The model never produces an id.** It returns names; `assistantResolver.service.js` maps
them onto real rows. Given the chance the model invents plausible ids that point at real
records belonging to someone else.

**Ambiguity is a question, not a guess.** Two people called Ahmed produce `status:
"ambiguous"` and the user picks from tap-to-answer choices. Never silently take the first
match — that assigns real work to the wrong person.

The model is told to map typos onto listed names, and it will also "helpfully" turn
"ahmed" into one particular Ahmed. So each action carries `typed` — the user's literal words
— and `resolveInto` re-resolves those: if they fit several records, the model's pick is
overruled by a question unless the person has typed that full name in the conversation. A
project the model filled in on its own does not narrow the task search. Both are tested.

Matching (`scoreCandidate`) is tiered: exact > prefix > whole word > all words > word-by-word
fuzzy, so one typo in a long title ("fix logn bug") still lands. Fuzzy near-ties within 3
points are ambiguous; open tasks win an exact tie against completed ones.

**The action allowlist is the security boundary, not the prompt.** `ACTION_TYPES` holds
five entries — create project/task, assign, and update task/project. Deleting and archiving
are deliberately absent: they hide or destroy work, so they stay manual. `normalizePlan` discards anything else, so a jailbreak that convinces the
model to emit `delete_everything` still produces zero actions. Prompt instructions are
advisory; the allowlist is enforcement. Tested in `backend/test/assistant.test.js`.

**Permissions come from the service layer.** Each action is checked with `hasPermission`
during resolution, and the real service re-checks on execution. An employee cannot create
a project through the assistant regardless of what the model returns.

**Plans are HMAC-signed, not stored.** The signature covers the actions, the user id, the
org id, and an expiry, so `/execute` cannot be handed a hand-written action list, and a
leaked token is useless to another user. Signing rather than caching keeps this working on
Vercel where there is no shared memory. Key derives from `OTP_SECRET`, with the same
development fallback `otp.service.js` uses.

## Adding an action type

1. Add it to `ACTION_TYPES` and give it a permission in `PERMISSION_FOR_ACTION`.
2. Add a coercion branch in `normalizePlan` — cap every string, validate every date.
3. Add resolution in `resolvePlan` if it references a person, project, or task.
4. Add a branch in `execute` that calls the **existing** service. Never write Prisma
   queries here; the whole design depends on reusing services that already scope by tenant.
5. Add a line to `describeAction` so the preview reads as a sentence.
   Spoken values ("done", "urgent", "on hold") map through the `*_WORDS` tables in
   `assistant.service.js` as whole phrases — extend those rather than the prompt.
6. Add the action shape to the prompt in `buildPrompt`.
7. Test coercion and rejection in `backend/test/assistant.test.js`.

## Execution is sequential, not atomic

Actions run in order and stop at the first failure, reporting what was applied. They are
not in one transaction because the project and task services own their own. Reusing them
is worth more than batch atomicity — but a partial batch is possible, so the result list
must always be shown to the user.

## Providers

All AI JSON generation goes through `llm.service.js`, which tries **Gemini first and Groq
as a fallback**. Both providers expose the same `generateJson` signature and the same
ApiError status codes, so no caller knows which one answered. Only a 5xx-class failure
falls through to the next provider — a 4xx means the request itself was refused, and
retrying it elsewhere would fail the same way more slowly.

`GEMINI_MODEL` defaults to `gemini-flash-lite-latest`. **Do not use `gemini-flash-latest`**
— it measured 33 seconds on this account, which exceeds the serverless function limit.
`gemini-2.5-flash` and `gemini-2.5-pro` return 404 for newer keys.

`GROQ_MODEL` defaults to `openai/gpt-oss-120b` (open weight, Apache-2.0, free tier).
`llama-3.3-70b-versatile` was retired and now 404s.

If the assistant or the planner starts failing, check what each key can actually serve:

```bash
curl -s https://api.groq.com/openai/v1/models -H "Authorization: Bearer $GROQ_API_KEY"
curl -s "https://generativelanguage.googleapis.com/v1beta/models?key=$GEMINI_API_KEY"
```

Relative dates are the weakest part of any of these models. The preview step is what makes
that acceptable — the user sees the resolved date before anything is written.
