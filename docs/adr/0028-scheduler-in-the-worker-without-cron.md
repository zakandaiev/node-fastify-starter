# 28. A scheduler in the worker, without cron

## Status

Accepted

## Context

Cleanups and checks must run once for each slot whatever the number of workers, never overlap a run still under way,
and catch up a slot missed during a deploy.

## Decision

- `core/scheduler` runs in the worker only. A schedule is `{ every: '15m', offset: '7m' }` or `{ dailyAt: 'HH:MM' }`
  in UTC; there is no cron expression and no cron library.
- A job is a name in `src/enums/job.js`, a record of `APP_JOB_HANDLERS` of `src/modules/handlers.js` and its settings in
  `config.schedule.jobs`; a job without settings is off.
- A slot is claimed by an `INSERT` into `job_runs`, unique by `(job, slot)`, so it runs once. A slot whose job still
  runs is `skipped`, and the last slot missed while no worker ran runs at the next start.

## Consequences

- The API never runs a job: a worker does, or `npm run job` from the scheduler of the host.
- A failed or abandoned run is a row of `job_runs` with its error, and an alert.
- `npm run job -- --name=<job>` runs a job once; [RECIPES.md](../RECIPES.md#add-a-scheduled-job) adds one.
