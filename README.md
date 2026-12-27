# AI Playtester

Plays your web game on every pull request and reports the obvious mistakes in one PR comment, before real players hit them. It is reusable: the game-specific part is one config file in the game's repo.

> **It only comments.** It never approves, blocks or merges, and findings never fail the check. It needs no more than `contents: read` and `pull-requests: write`.

## How it works

1. **Start the game.** The PR's code is installed and started in a Docker container. If that fails, it's a Critical finding.
2. **Scripted checks, no AI.** Steps from your config: screens appear, buttons work, scores add up, secret words don't reach other players, nothing is cut off or overlapping. Uncaught errors, console errors, HTTP 5xx and dropped requests are caught in every check and flow.
3. **AI play.** Claude plays the flows you describe, using a separate browser session for each player. It sees screenshots and the page's controls, and taps, drags, types and waits.
4. **Second look.** Claude re-checks each of its own findings against the screenshot and drops weak ones and duplicates.
5. **Report.** One comment, updated in place on every push, linking an HTML report with screenshots.

It skips forks, drafts, and PRs that only touch docs.

## Set it up in a game's repo

1. Add the secret `ANTHROPIC_API_KEY` under **Settings → Secrets and variables → Actions**. If the repo already uses [ai-code-reviewer](https://github.com/rajtiller/ai-code-reviewer), it's there already.
2. Copy [examples/caller.yml](examples/caller.yml) to `.github/workflows/ai-playtest.yml`.
3. Add `.ai-playtester.yml` (below) and open a PR.

To have Claude fix findings too, use [examples/caller-with-review-and-fix.yml](examples/caller-with-review-and-fix.yml) in place of both the review and the playtest workflow. It runs them side by side and gives both lists to one fix job. Two separate fix jobs would cancel each other.

## The config file

```yaml
app:
  install: npm ci            # optional
  start: npm run dev         # must listen on all interfaces, not just localhost (e.g. `vite --host`)
  port: 5173
  # path: /    env: { KEY: value }    ready_timeout_seconds: 90
  # image: public.ecr.aws/docker/library/node:24-slim

about: |
  What the game is, its rules, and anything odd that is intended.
  The clearer this is, the fewer false alarms.

checks:                      # scripted, free
  - name: Start screen
    players: [{ name: Ann, viewport: phone }]
    steps:
      - tap: "text=Play"
      - wait_for: "#board"
      - check_layout: true

flows:                       # played by Claude
  - name: One full game
    players: [{ name: Ann, viewport: phone }, { name: Bob, viewport: desktop }]
    max_steps: 30
    goal: |
      Ann creates a game and Bob joins with the code. Play until someone wins
      and check that the score is right.
```

The game repo's **base branch** version is used, so a PR can't weaken its own playtest. Only when there is none yet is the PR's own copy used. If a PR deliberately changes something a check relies on, that check fails on the PR; update it in the same PR and it passes from the next one on.

### Steps

Each step has one action. It runs for `player: Ann`, `player: [Ann, Bob]`, or every player when left out. Targets are [Playwright selectors](https://playwright.dev/docs/locators).

| Step | Does |
|---|---|
| `tap`, `press`, `goto`, `reload: true`, `wait: 2` | The obvious |
| `fill` / `select` + `value` | Types into a field / picks an option |
| `select_unused` | In every matching dropdown, picks the first option still free |
| `drag` | Drags across the element, by finger on touch viewports |
| `wait_for`, `wait_gone` | Waits up to `timeout` seconds (default 8) |
| `expect_text` + `value` | The element contains the text |
| `expect_js` | Runs in the page. Truthy passes; a string is the failure message. `vars` and `me` are available |
| `save` / `save_js` + `as` | Remembers text or a value; use it as `{{name}}` or `{{Ann.name}}` |
| `mark_traffic: true`, then `no_leak: name` | Nobody's screen or server responses since the mark contain another player's saved value |
| `check_layout: true` | Nothing is cut off, overlapping, or wider than the screen |
| `screenshot: name` | Adds a picture to the report |

Add `problem: "..."` for a readable finding title and `severity:` to change it from the check's own (default `high`).

The game this was built for has a [full example](https://github.com/rajtiller/Line-Drawing-Lukas-Game/blob/main/.ai-playtester.yml).

### Settings

All optional; defaults are in [config/default-config.yml](config/default-config.yml).

| Setting | Default | |
|---|---|---|
| `model` | `claude-haiku-5-5` | Any Claude model with image input |
| `effort` | `medium` | |
| `max_cost_usd` | `0.50` | Hard cap per run. It stops early and reports what it found |
| `max_steps` | `150` | AI turns per run; each flow also has its own `max_steps` |
| `max_minutes` | `15` | |
| `parallel_flows` | `3` | |
| `double_check` | `true` | The second look |
| `confidence_threshold`, `min_severity` | `65`, `low` | What gets reported. The rest is listed in the comment as "less certain" |
| `ignore_errors` | `[]` | Regexes for console or network messages to ignore |
| `extra_instructions` | | Extra guidance for the AI |
| `viewports` | `phone`, `desktop` | `{ width, height, touch }` |

The workflow inputs `model`, `max-cost-usd` and `max-steps` override the file.

## Cost

Token use and an estimated cost are in every comment and in the run log. The estimate uses list prices built into [src/budget.ts](src/budget.ts); your [Anthropic Console](https://platform.claude.com/usage) has the real figures. The cap can be passed slightly by requests already on their way.

## Security

It runs the PR's code, so treat it as such:

- `pull_request` only. It refuses `pull_request_target`, and forks are skipped twice (in the workflow and in the code).
- The game runs in a container with no capabilities and only its own checkout mounted. It has no API key, token, Docker socket or view of other processes. The browser is started without them too.
- The checkout doesn't keep the GitHub token, and the step that comments runs after the game has stopped.
- `expect_js` runs inside the page, not in the playtester.
- Everything quoted from the game is escaped in the comment and the report.
- The container does have internet access, which `npm ci` needs.

On a public repo, the report can be opened by anyone signed in to GitHub.

## Problems

| You see | Do this |
|---|---|
| **Playtest not set up** | Add `.ai-playtester.yml` |
| **The game doesn't start** though it works for you | Make the server listen on all interfaces, and check `port` |
| **Playtest did not finish** | Open the run log linked in the comment |
| The same false alarm every time | Say in `about` that it's intended, or raise `confidence_threshold` |
| Flows marked "Partly played" | Raise that flow's `max_steps`, or `max_cost_usd` |

## Try it locally

Needs Node 22+ and Docker. Nothing is posted.

```sh
npm ci && node node_modules/playwright-core/cli.js install --only-shell chromium
npm run local -- --game ../my-game --no-ai      # scripted checks only, free
npm run local -- --game ../my-game              # uses ANTHROPIC_API_KEY
```

`--no-docker` runs the game directly on your machine; only use that with code you trust.

## Development

`npm run check` typechecks, tests and builds. `dist/` is committed because Actions runs it, and CI fails if it's out of date. Callers use `@main`, so a change goes live for every game as soon as it lands on `main`; use a PR so CI runs first.
