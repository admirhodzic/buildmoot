# Buildmoot

> The project is at an early stage and it is not ready for real use. You can sign in, connect a GitHub repository and give Claude tasks in a sandbox, steer it together while it works, then read or download the code it wrote, and open a pull request with it.

Buildmoot is a web app where a software team and its AI coding agents work in the same live session. Several people and several agents share one conversation, one plan and one set of changes.

## How it will work

- **One shared conversation.** Everyone in a session sees the same requests, agent work and results.
- **Agents from different vendors.** Agents connect through the [Agent Client Protocol](https://agentclientprotocol.com/).
- **Isolated work.** Each agent run gets its own sandbox and Git branch.
- **People decide.** People approve plans, risky actions and merges. Agents cannot approve anything.

The first milestone is one shared session in which several people steer one agent to a merged pull request.

## Development

You need Node.js 22.12 or newer, Git and Docker. Use Docker Engine 23.0.11, 25.0.5, 26.0.0 or newer: older versions can [leak data from closed networks](https://github.com/moby/moby/security/advisories/GHSA-mq39-4gv4-mvpx).

```sh
npm ci
npm run db:up
npm run sandbox:build
npm run create-encryption-key
npm run dev
```

Then open http://localhost:5173. `npm run db:down` stops the database and keeps its data.

| Folder            | What it holds                                                   |
| ----------------- | --------------------------------------------------------------- |
| `apps/web`        | The web app (React)                                             |
| `apps/server`     | The backend, which also serves the built web app when deployed  |
| `apps/runner`     | The service that runs agents in sandboxes                       |
| `sandbox`         | What a sandbox contains, and the proxy that is its only way out |
| `packages/shared` | Types and helpers used by all three                             |
| `packages/db`     | Database connection and migrations                              |

To change the database, add a numbered SQL file to `packages/db/migrations`. The backend and the runner apply new files when they start. Never edit a file that has already run somewhere else.

| Command                                   | What it does                                                                                                                                             |
| ----------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `npm run check`                           | Checks formatting, secrets, licences and types, and runs the tests                                                                                       |
| `npm run test:sandbox`                    | Opens a repository in real sandboxes and tries to break out. Takes about two minutes                                                                     |
| `npm run test:claude`                     | Gives real Claude small tasks in real sandboxes. Needs `ANTHROPIC_API_KEY` in `.env` and costs up to about a dollar                                      |
| `npm run test:stage`                      | Rehearses a lost connection, a backend restart, a crashed sandbox and an invalid key with real Claude. Needs the same key and costs up to about a dollar |
| `npm run backup`                          | Saves the development database to `backups/`                                                                                                             |
| `npm run backup:test`                     | Saves a backup, restores it to a temporary database and compares row counts                                                                              |
| `docker compose --profile app up --build` | Runs the image a deployment would use, on http://localhost:3100. Its runner cannot open sandboxes yet                                                    |

The same checks run on every pull request. The tests need the database.

On Windows, keep the repository in a short path such as `C:\code\buildmoot`. The type checker fails when file paths approach 260 characters.

### Sign-in

People sign in with GitHub, and only if they are invited. To try it without registering anything, copy `.env.example` to `.env` and switch to the stand-in values it lists. Then run `npm run dev:fake-github` in a second terminal. The stand-in has three accounts: `ana`, `ben` and `eve`.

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

### Live updates

Pages listen on a WebSocket at `/api/sessions/:id/live`. PostgreSQL tells every backend about new events, so several backends can run side by side. A proxy in front of Buildmoot must pass WebSocket connections and the `Origin` header on, and `PUBLIC_URL` must be the address that people open.

Before a backend sends anything, it checks again that the person is signed in and still in the workspace. Someone who crashes or loses their connection can be shown as present for up to a minute.

### Invitations

The first person comes in from the command line, and becomes the owner of the new workspace. After that, owners invite and remove people under **People**, on the home page or in a session.

An invitation is for a GitHub account and gives access to the whole workspace, with all of its sessions. Buildmoot sends no message, so send the person the address of a session yourself. They get to that session after they sign in.

The command line can do the same:

```sh
npm run invite -- "Workspace name" github-login
npm run invite -- "Workspace name" github-login --remove
```

### Repositories

A workspace owner connects repositories. **Choose what Buildmoot can reach on GitHub** picks them on GitHub, and **Find my repositories** then lists those the owner can write to.

**Try in a sandbox** copies the default branch into a new sandbox, runs the setup command, shows the result and removes the sandbox.

- The runner downloads the code with a credential that can only read that one repository, and revokes it before the setup command runs. The credential never enters the sandbox.
- A sandbox reaches only the sites in `SANDBOX_ALLOW`.
- Setup stops after 15 minutes.
- Git LFS files, submodules and private packages are not downloaded.

### Claude

Each workspace uses its own [Anthropic API key](https://platform.claude.com/settings/keys). An owner adds it under **Claude**, and then anyone in the workspace can write a task under **Sessions**. That starts a session with its own page and address.

The server first needs a secret to encrypt these keys with. `npm run create-encryption-key` adds one to `.env` as `KEY_ENCRYPTION_KEY`; restart `npm run dev` afterwards. Keep a copy of it apart from database backups. Without it the stored keys cannot be opened, and owners have to add them again.

Run `npm run sandbox:build` again whenever something in `sandbox/` changes.

- Claude can do anything inside its sandbox without asking. It cannot push code.
- The key stays outside the sandbox. A proxy adds it to model requests, and refuses requests that would make Anthropic open web addresses, run code or call other servers.
- Stored keys are encrypted, and nobody can read them back, not even owners.
- A run stops after 30 minutes. If its runner stops, the run fails within about a minute and people can retry it.
- A retry starts again from the beginning. Claude then also gets every message that people had sent it during the failed or stopped run.

#### Sessions

A session shows the conversation, a card for each run, the cost so far and a button that stops Claude. A run's steps are folded away when it ends.

- **Everyone sees the same thing live.** New events and who is present reach every open page at once. A page that was offline asks for everything after the last event it has, so nothing is missing or shown twice.
- **Changes show up while Claude works.** A run's card lists every new, deleted, renamed and changed file with its changed lines, compared with the starting commit. It looks for changes every few seconds, less often when they are large, and shows what `git diff` shows. Characters that are invisible or change the direction of text are shown by their number, so that code cannot look different from what it does.
- **The code is kept.** When a run ends, everything that differs from the starting commit is saved and offered as a Git patch. `git apply` puts the patch into your own copy of the starting commit.
- **The next request builds on it.** Claude gets the starting commit plus the changes of the last finished run on the same repository, and the newest part of the conversation as background.
- What a stopped or failed run left can be read, but nothing builds on it. If a run is cut off, for example by the 30 minutes or a crash, the changes that were last seen are kept.
- Not saved: files that Git ignores, and new files that the setup command made.
- Changes over 5 MB cannot be saved, and the run then fails.
- A session stays on the commit it started from. To work on newer code, start a new session.

#### Pull requests

When a run is done, anyone in the workspace can review its changes and press **Approve and open pull request**. The runner then applies the approved patch to the starting commit, pushes it to a branch named `buildmoot/<session>` and opens the pull request. It names the person who approved it and everyone who took part, and links to the session.

- **Claude cannot push.** A sandbox never holds a GitHub credential. The runner gets one that works for this one repository, and revokes it when the pull request is open.
- **What is approved is what is sent.** A finished run's changes cannot change any more. Only the newest finished run can be approved, because it includes the earlier ones.
- **Later changes are added** to the same pull request as another commit. Once it is merged or closed, the next approval opens a new one.
- **Nothing is overwritten.** If someone else adds commits to the branch, Buildmoot leaves it alone and says so.
- Changes to `.github/workflows` are refused, because workflows can run with the repository's secrets. Existing workflows can still run other changed files, such as a test script, so look at those with care.
- Buildmoot does not check whether the person who approves can write to the repository on GitHub. Membership of the workspace is enough.

#### Steering

- **Only messages that mention `@Claude` are for Claude.** Everything else is for people. The page shows the recipient before you send.
- **A mention starts a run, or adds to the one that is active.** Claude reads it after its current step. **Interrupt and send now** ends that step first.
- **Anyone in the session can steer and stop a run.** Whoever started it owns it. If people want results that cannot both be true, Claude is told to stop and ask the owner.
- **Claude sees who wrote what.** Buildmoot adds the names, so a text cannot pretend to come from someone else.
- **No message disappears.** Each one shows whether Claude got it. A message that comes when a run is about to end is either still answered or refused at once.
- What people said to each other before a run is part of its background. Claude is told not to act on it, but that is an instruction and not a guarantee. What people write during a run is not sent to it.

The rules that Claude gets are in `apps/runner/src/prompt.ts`.

#### Spending limit

An owner sets what each run may cost, which is $5.00 at first. The proxy counts the cost of every model request and refuses new ones once the limit is reached. The run then stops and says why. A changed limit applies to runs that start later.

- **A run can go over its limit by one request**, because a request's cost is only known when it ends. Claude's first request alone costs about $0.05 with the default model.
- The limit is for each run. There is no limit for a day or a workspace, so also set one for the key in the Claude Console.
- Costs use the list prices in `sandbox/spending.mjs`. Update that file when prices change. A model without a price there cannot be used.
- When Claude is interrupted in the middle of an answer, the cost of that answer is an estimate.
- Each run also records how long it used its sandbox.

The image installs Claude's adapter and program, which are not part of this repository. The free tests replay a recording of a real run from `apps/runner/recordings`; `RECORD=1 npm run test:claude` makes a new one.

## Contributing

Bug reports and ideas are welcome. Outside code is not accepted yet; see [CONTRIBUTING.md](CONTRIBUTING.md). To report a security problem, see [SECURITY.md](SECURITY.md).

## Licence

This project is licensed under the [GNU Affero General Public License v3.0](LICENSE) only (`AGPL-3.0-only`). If you modify it and let people use it over a network, you must offer them the source code of your version.

Some agents are separate products with their own terms and are not part of this repository. For example, the Claude Agent SDK is covered by [Anthropic's Commercial Terms of Service](https://www.anthropic.com/legal/commercial-terms).
