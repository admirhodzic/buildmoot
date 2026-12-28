# Buildmoot

**Build software together with your team and its AI coding agents, in one live session.**

Buildmoot is a web app where several people and several agents, such as Claude and Codex, share one conversation, one plan and one set of changes, from the first idea to a pull request on GitHub.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/session-dark.png">
  <img alt="A session in Buildmoot. On the left, people and agents talk while Claude works. On the right, a plan with four tasks: one merged, one that needs review, one in progress and one scheduled." src="docs/images/session-light.png">
</picture>

- **Everyone sees the same thing.** Messages, agent work, changes and costs are live for the whole team. There are no private agent chats.
- **Several agents work at once**, each on its own task in its own sandbox.
- **Agents check each other, and people decide.** Nothing is merged before a person approves it.
- **Your keys, your code.** Buildmoot is open source, and agents use your own model accounts.

> **Early stage.** Buildmoot runs on a developer's own computer and is not ready for real use. There is no released version or hosted service yet, and no outside team has tried it.

[How it works](#how-a-feature-gets-built) · [What works today](#what-works-today) · [What is planned](#what-is-planned) · [Try it](#try-it) · [Guide](docs/guide.md) · [Contributing](#contributing)

## How a feature gets built

### 1. Say what you want

Describe a feature, a document or a single task. Then choose what happens first: an agent starts right away, you plan the tasks, or you just chat.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/new-session-dark.png">
  <img alt="The New session page: a box with a description, a repository, the choice “Give to Claude” and a Start button, above the list of the team’s sessions." src="docs/images/new-session-light.png">
</picture>

### 2. Agree on a plan

An agent drafts a list of tasks, or people write it themselves. People edit the list, and one of them approves it. Small requests can skip the plan: mention `@Claude` or `@Codex` and say what you need.

### 3. Let agents work, and steer them

Claude and Codex work on the tasks, up to three at a time. Everyone can watch. Editors can also send them messages and stop them, unless the person who owns the run has locked it.

### 4. Review the result

Another agent looks for problems first. Then a person approves the work or sends it back.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/review-dark.png">
  <img alt="A task that needs review. Codex finished it, and Claude found a problem in line 7 of a file. Below are the buttons to approve and merge or to send it back, and the changed code." src="docs/images/review-light.png">
</picture>

### 5. Merge it as one pull request

Approved tasks are merged one at a time, and the project's checks run on the combined code. The whole feature becomes one pull request, which a person merges on GitHub.

## Not only code

A session does not need a repository. Without one, agents write documents and other files that people read, edit, comment on and download in Buildmoot.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/document-dark.png">
  <img alt="A session without a repository. Claude wrote a launch plan, which is open beside the conversation, and two people commented on it." src="docs/images/document-light.png">
</picture>

<sub>The screenshots show demo data.</sub>

## What works today

**Working together**

- **Shared sessions:** everyone sees the same messages, agent work and results live, and who is present. A page that lost its connection catches up without missing anything.
- **No private agent chats:** every message to an agent, and every answer, is visible to the whole session.
- **Just chat:** open a session to talk, without a repository or an agent, and mention an agent when you want one.
- **Documents without a repository:** agents write reports, plans, web pages or Office files. Everyone can read, comment on and download them, and go back to earlier versions.
- **Writing together:** several people can type in the same text at once and see each other's cursors, also while an agent changes it.
- **Attached files:** add files to a session or a message with the button, by pasting, or by dropping them on the page. Agents get them too.
- **Members by invitation:** people sign in with GitHub. Admins manage members, repositories, agents, keys and limits.
- **Roles:** viewers follow and comment, editors work with agents and approve, maintainers change repository settings, and admins manage the workspace. The owner of a run can lock it or hand it over.
- **Light and dark themes**, and a layout for phones.

**Working with agents**

- **Claude and Codex**, side by side in one session. Each workspace uses its own keys.
- **Open-weight models:** connect any model with a compatible API, such as GLM or DeepSeek, by its address, key and prices. Agents use it through OpenCode.
- **Your own agents:** add as many as you like, each with its own model, instructions and spending limit. An agent can be paused, or limited to reading and reviewing.
- **Instructions for a repository** that every agent gets.
- **Plans:** tasks have a responsible person, an agent, checks for "done", and other tasks they wait for. Buildmoot warns when tasks that could run at the same time expect to change the same files.
- **Steering:** send a message to a working agent, interrupt it, or stop one or all of them. The message box shows who will receive a message before you send it.
- **Live changes:** see each file change while the agent works.
- **Spending limit:** each run stops when it reaches its limit.

**From changes to a pull request**

- **Agent review:** when a workspace has agents of two providers, the other one looks for problems first. You send its findings back to be fixed, or dismiss them.
- **Merge queue:** work that fails the project's checks never joins the session's code. Conflicts go back to an agent, and a person approves the resolution.
- **One pull request for each feature**, with a commit for each task that names its agents and the person who approved it.

**Safety**

- **Sandboxes:** every run has its own Docker container, or its own machine at [E2B](https://e2b.dev), which reaches only the sites you allow.
- **Secrets stay outside:** a sandbox never holds a provider key or a GitHub credential. Stored provider keys are encrypted.
- **People decide:** agents cannot approve anything or push code.

The [guide](docs/guide.md) explains how each part works and where its limits are.

## What is planned

One developer is building Buildmoot, in stages and without fixed dates. Plans can change.

**Next: a beta for outside teams**

- Approval requests, when an agent wants to do something restricted
- Budgets for a session and a workspace
- Private previews of the web app that an agent is working on
- Comments on single lines of a change
- Notifications in the app and by email
- Search in a session's history, and a record of who approved what that admins can export

**General release**

- Google's agent
- A paid hosted version, beside the open-source one
- Supported self-hosting, and running agents on your own servers
- GitLab and Bitbucket, Slack or Microsoft Teams, and Jira or Linear
- Rules that start an agent, for example from an issue or a failed build
- Single sign-on

**Later ideas**

- Several agents competing on the same task, compared side by side
- Features that span several repositories
- Project knowledge that agents suggest and people accept
- Guest access to a single session

**Not planned:** a full code editor, private chats with agents, reselling model use, or agents that deploy to production.

## Try it

You need Node.js 22.12 or newer, Git and Docker. Use Docker Engine 23.0.11, 25.0.5, 26.0.0 or newer: older versions can [leak data from closed networks](https://github.com/moby/moby/security/advisories/GHSA-mq39-4gv4-mvpx).

1. Install the packages, start the database and build the sandbox:

   ```sh
   npm ci
   npm run db:up
   npm run sandbox:build
   ```

2. Copy `.env.example` to `.env`, and fill it in as described under [Sign-in](#sign-in).
3. Create the secret that encrypts stored provider keys, and invite yourself:

   ```sh
   npm run create-encryption-key
   npm run invite -- "My workspace" your-github-login
   ```

4. Start Buildmoot with `npm run dev`, then open http://localhost:5173.
5. Under **Settings**, add an Anthropic or OpenAI key, or an open-weight model. To work on code, also connect a repository. Then start a session.

Agents use your provider keys, so their work costs money. `npm run db:down` stops the database and keeps its data.

### Sign-in

People sign in with GitHub, and only if they are invited. To look around without registering anything, switch to the stand-in values that `.env.example` lists, and run `npm run dev:fake-github` in a second terminal before you invite anyone. The stand-in has three accounts: `ana`, `ben` and `eve`.

To use real GitHub accounts, [register a GitHub App](https://github.com/settings/apps/new) with these settings:

- **Callback URL:** `http://localhost:5173/auth/github/callback`
- **Webhook:** turn off **Active**.
- **Setup URL:** `http://localhost:5173/auth/github/repositories`, with **Redirect on update** turned on.
- **Repository permissions:** set **Contents** and **Pull requests** to **Read and write**. GitHub then adds **Metadata** by itself. Leave **Workflows** at **No access**.
- **Where can this GitHub App be installed?** Only on this account.

If you registered the app earlier with fewer permissions, change them on its **Permissions & events** page. GitHub then asks the owner of each installation to accept the change.

Leave **Request user authorization (OAuth) during installation** off. Then fill in `.env` and remove the stand-in lines:

- `GITHUB_CLIENT_ID` and `GITHUB_CLIENT_SECRET`: the client ID and a new client secret.
- `GITHUB_APP_NAME`: the last part of the app's address, `https://github.com/apps/<name>`.
- `GITHUB_PRIVATE_KEY_FILE`: generate a private key on the app's page, save the file outside this folder, and put its path here.

Restart `npm run dev` after you change `.env`.

## Development

| Folder            | What it holds                                                   |
| ----------------- | --------------------------------------------------------------- |
| `apps/web`        | The web app (React)                                             |
| `apps/server`     | The backend, which also serves the built web app when deployed  |
| `apps/runner`     | The service that runs agents in sandboxes                       |
| `sandbox`         | What a sandbox contains, and the proxy that is its only way out |
| `packages/shared` | Types and helpers used by all three                             |
| `packages/db`     | Database connection and migrations                              |

To change the database, add a numbered SQL file to `packages/db/migrations`. The backend and the runner apply new files when they start. Never edit a file that has already run somewhere else.

| Command                                   | What it does                                                                                                                                                                                                   |
| ----------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `npm run check`                           | Checks formatting, secrets, licences and types, and runs the tests                                                                                                                                             |
| `npm run test:sandbox`                    | Opens a repository in real sandboxes, tries to break out, and merges work. Takes a few minutes, and a few cents with [E2B](docs/guide.md#hosted-sandboxes)                                                     |
| `npm run test:claude`                     | Gives real Claude small tasks in real sandboxes. Needs `ANTHROPIC_API_KEY` in `.env` and costs up to about a dollar                                                                                            |
| `npm run test:codex`                      | The same tests with real Codex. Needs `OPENAI_API_KEY` in `.env` and costs up to about a dollar                                                                                                                |
| `npm run test:opencode`                   | The same tests with the open-weight models that Buildmoot marks as tested. Needs `OPENROUTER_API_KEY` in `.env` and costs less than a dollar                                                                   |
| `npm run test:team`                       | Lets real Claude and real Codex resolve a conflict and find a planted bug. Needs both keys                                                                                                                     |
| `npm run test:stage`                      | Rehearses crashes, a lost connection, invalid keys and several tasks at once with real Claude. With `OPENAI_API_KEY` too, Claude and Codex also build a small feature together. Costs up to about two dollars  |
| `npm run backup`                          | Saves the development database to `backups/`                                                                                                                                                                   |
| `npm run backup:test`                     | Saves a backup, restores it to a temporary database and compares row counts                                                                                                                                    |
| `docker compose --profile app up --build` | Runs the image a deployment would use, on http://localhost:3100. Its runner needs [E2B](docs/guide.md#hosted-sandboxes) for sandboxes, and opens no repositories, because it does not get the GitHub App's key |

The same checks run on every pull request. The tests need the database.

On Windows, keep the repository in a short path such as `C:\code\buildmoot`. The type checker fails when file paths approach 260 characters.

## Contributing

Bug reports and ideas are welcome. Outside code is not accepted yet; see [CONTRIBUTING.md](CONTRIBUTING.md). To report a security problem, see [SECURITY.md](SECURITY.md).

## Licence

This project is licensed under the [GNU Affero General Public License v3.0](LICENSE) only (`AGPL-3.0-only`). If you modify it and let people use it over a network, you must offer them the source code of your version.

Some agents are separate products with their own terms and are not part of this repository. For example, the Claude Agent SDK is covered by [Anthropic's Commercial Terms of Service](https://www.anthropic.com/legal/commercial-terms). Codex is open source under Apache-2.0, and OpenCode under MIT.
