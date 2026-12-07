# Contributing

Thanks for looking at this plugin. This file says how to run it locally and what a change should
come with. It is short on purpose.

## Run the tests

The suite is plain `node:test`. From the plugin directory:

```sh
node --test test/
```

Notes that save time:

- **Do not hand `node --test` a directory on Node 24 or newer.** Positional arguments are treated as
  glob patterns there, so `node --test test` fails with `MODULE_NOT_FOUND`. Pass `test/` (or explicit
  files, or a glob).
- On a machine that has no `node` on `PATH` (the DSH desktop environment), use the bundled runtime:
  `pwsh -NoProfile -File scripts/run-tests.ps1`.
- A test must not depend on the machine it runs on. State that lives on the machine (the plugin
  market's queue log and status route, for example) has to be isolated — see
  `test/_market-isolation.mjs` — otherwise the same suite is red on one machine and green on another.

## What a change should come with

- The tests that cover it. A change without a test is a change nobody can check later.
- A `CHANGELOG.md` entry for anything a user can see. The entry for a release is bilingual: a full
  Chinese section and a full English section, Chinese first.
- Readings you are going to quote. Any number that appears in `README.md`, `CHANGELOG.md` or a release
  note has to be traceable to a record under `docs/measurements/` — see `docs/measurements/README.md`
  for the nine fields a record must fill in. A number that only exists in a chat transcript is not a
  record.
- Platform honesty. `docs/platform-matrix.md` is the source of truth for what was verified on which
  environment. If a platform was not verified, write "not verified" — do not infer it from another
  platform.

## Where things are

| Path | What it is |
|---|---|
| `index.js`, `client.js`, `lib/` | the plugin itself |
| `tools/rescue/` | the out-of-DSH rescue console and its desktop icon installer |
| `test/` | the suite |
| `docs/` | README in Chinese, the platform matrix, the measurement records |

A Chinese version of the README is in [`docs/README.zh.md`](docs/README.zh.md).
