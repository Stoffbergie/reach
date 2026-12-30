Contract notes for this repo:

- reach is one Cloudflare Worker and one Durable Object per session. Keep it that way: no accounts, no database, nothing to install on the target.
- `GET /` serves the POSIX agent, the PowerShell agent when the client looks like PowerShell, and the homepage for browsers and link previews. It never creates a session. The agent creates its own with `POST /` and prints the code.
- `POST /prepare` makes a session before the machine exists. `GET /<code>/join` serves the same agents and never uses up the link, because chat apps fetch it for previews. The agent's `POST /<code>/join` does, once. Commands sent before that are held in memory and dropped if their sender leaves.
- The sender API is `POST /<code>` to run, `GET /<code>` for status and `DELETE /<code>` to end. Raw bodies stay raw; JSON is only parsed with `Content-Type: application/json`. A command that ran returns 200 with its exit code, never a 5xx. `Accept: application/json` returns `exitCode`, `stdout` and `stderr`.
- The 8-character code is the only key. Every code lookup counts against 300 requests a minute per IPv4 address or IPv6 /64. Never log codes.
- The Durable Object stores the session, queues commands in order and deletes itself with an alarm when the session expires.
- `src/site/guide.ts` is the guide for agents, served at `/llms.txt`, `/SKILL.md` and `GET /` with `Accept: text/markdown`. Its recipes must run exactly as written. `RECIPES` in `src/site/pages.ts` names their headings in the script header, so change both together.
- `max_delay` in `wrangler.toml` lets a running session keep its code for its whole 2 hours. A restart in the middle of a command would lose its result. To roll back a broken release for running sessions too, use `wrangler rollback --durable-objects-code-update-mode immediate`. A new Worker must therefore still work with the previous release's Durable Object.
- The usage rows in `src/site/pages.ts` are the documentation: the homepage, its hidden descriptions for agents, and the comment header of both agent scripts come from them. Change behaviour and usage together.
- Pages are monospace, monotone and framework-free, with system fonts only, matching keep.stoff.dev.
- Tests are end-to-end in `tests/e2e` against the real Worker with real agents. Cover user workflows, not internals.

## CI runs on Jog

Jobs whose `runs-on` is `jog`, `jog-4vcpu`, `jog-8vcpu`, `jog-16vcpu`, or `jog-32vcpu` run on Jog (`https://usejog.com`), not on GitHub-hosted machines.
Keep them on Jog: never switch a failing job back to `ubuntu-latest` to make it pass.
If a job fails because a tool is missing, add a step that installs it.
Sizes, prices, and preinstalled tools: https://usejog.com/llms.txt
