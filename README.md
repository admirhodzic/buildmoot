# Buildmoot

> The project is at an early stage and it is not ready for real use. You can sign in, connect a GitHub repository, plan a feature together and give its tasks to Claude and Codex, who work in sandboxes and review each other's work. You steer them while they work, decide what is merged, and open a pull request with the result.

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

| Command                                   | What it does                                                                                                                                                                                                  |
| ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `npm run check`                           | Checks formatting, secrets, licences and types, and runs the tests                                                                                                                                            |
| `npm run test:sandbox`                    | Opens a repository in real sandboxes, tries to break out, and merges work. Takes a few minutes                                                                                                                |
| `npm run test:claude`                     | Gives real Claude small tasks in real sandboxes. Needs `ANTHROPIC_API_KEY` in `.env` and costs up to about a dollar                                                                                           |
| `npm run test:codex`                      | The same tests with real Codex. Needs `OPENAI_API_KEY` in `.env` and costs up to about a dollar                                                                                                               |
| `npm run test:team`                       | Lets real Claude and real Codex resolve a conflict and find a planted bug. Needs both keys                                                                                                                    |
| `npm run test:stage`                      | Rehearses crashes, a lost connection, invalid keys and several tasks at once with real Claude. With `OPENAI_API_KEY` too, Claude and Codex also build a small feature together. Costs up to about two dollars |
| `npm run backup`                          | Saves the development database to `backups/`                                                                                                                                                                  |
| `npm run backup:test`                     | Saves a backup, restores it to a temporary database and compares row counts                                                                                                                                   |
| `docker compose --profile app up --build` | Runs the image a deployment would use, on http://localhost:3100. Its runner cannot open sandboxes yet                                                                                                         |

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

The first person comes in from the command line, and becomes the owner of the new workspace. After that, owners invite and remove people under **Settings**, or with the plus sign at the top of a session.

An invitation is for a GitHub account and gives access to the whole workspace, with all of its sessions. Buildmoot sends no message, so send the person the address of a session yourself. They get to that session after they sign in.

The command line can do the same:

```sh
npm run invite -- "Workspace name" github-login
npm run invite -- "Workspace name" github-login --remove
```

### Repositories

A workspace owner connects repositories under **Settings**. **Choose what Buildmoot can reach on GitHub** picks them on GitHub, and **Find my repositories** then lists those the owner can write to.

**Try in a sandbox** copies the default branch into a new sandbox, runs the setup command, shows the result and removes the sandbox.

- The runner downloads the code with a credential that can only read that one repository, and revokes it before the setup command runs. The credential never enters the sandbox.
- A sandbox has Node.js, Python and PHP, and reaches only the sites in `SANDBOX_ALLOW`.
- The setup command prepares every new sandbox. The check command, such as `npm test`, has to succeed before approved work is merged into a session.
- Setup stops after 15 minutes.
- Git LFS files, submodules and private packages are not downloaded.

### Agents

Every workspace starts with two agents, Claude and Codex. Mention `@Claude` or `@Codex` to choose who does a task. Several can work in a session at the same time, each on its own task. There is no page yet to add or change agents.

Each workspace uses its own keys, one for each provider. Claude needs an [Anthropic API key](https://platform.claude.com/settings/keys). Codex needs an [OpenAI API key](https://platform.openai.com/api-keys). One of the two is enough to start. An owner adds keys under **Settings**, and then anyone in the workspace can describe a feature or a single task under **New session**. **Just chat** opens a session for people to talk in, without a repository or an agent; mention an agent there when you want one. Each session has its own page and address.

The server first needs a secret to encrypt these keys with. `npm run create-encryption-key` adds one to `.env` as `KEY_ENCRYPTION_KEY`; restart `npm run dev` afterwards. Keep a copy of it apart from database backups. Without it the stored keys cannot be opened, and owners have to add them again.

Run `npm run sandbox:build` again whenever something in `sandbox/` changes.

- When an agent stops, Buildmoot ends the commands that Codex left running, before it saves the work.
- Agents follow the repository's own instructions, in `CLAUDE.md` for Claude and `AGENTS.md` for Codex. Codex's settings in the repository, in `.codex`, are ignored, because they could replace Buildmoot's rules and the workspace's model.
- An agent can do anything inside its sandbox without asking. It cannot push code.
- The key stays outside the sandbox. A proxy adds it to model requests, and refuses requests that would make the provider open web addresses, run code or call other servers.
- A new key is checked with its provider before it is saved, which is free. A key that looks like another provider's is refused without sending it anywhere.
- OpenAI is always told not to store the conversation.
- Stored keys are encrypted, and nobody can read them back, not even owners.
- A run stops after 30 minutes. If its runner stops, the run fails within about a minute and people can retry it.
- A retry starts again from the beginning with the same agent, which then also gets every message that people had sent it during the failed or stopped run.

#### Sessions

A session shows the conversation on one side, and its tasks and code on the other. On a small screen these are tabs. A run's steps are folded away when it ends.

- **Everyone sees the same thing live.** New events and who is present reach every open page at once. A page that was offline asks for everything after the last event it has, so nothing is missing or shown twice.
- **Changes show up while an agent works.** A task's page lists every new, deleted, renamed and changed file with its changed lines, compared with the starting commit. It looks for changes every few seconds, less often when they are large, and shows what `git diff` shows. Characters that are invisible or change the direction of text are shown by their number, so that code cannot look different from what it does.
- **The code is kept.** When a run ends, everything that differs from the starting commit is saved and offered as a Git patch. `git apply` puts the patch into your own copy of the starting commit.
- **The next request builds on what was merged.** The agent gets the starting commit plus the session's merged code, and the newest part of the conversation as background.
- What a stopped or failed run left can be read, but nothing builds on it. If a run is cut off, for example by the 30 minutes or a crash, the changes that were last seen are kept.
- Not saved: files that Git ignores, and new files that the setup command made.
- Changes over 5 MB cannot be saved, and the run then fails.
- A session stays on the commit it started from. To work on newer code, start a new session.

#### Pull requests

The session's **Code** view shows everything that has been merged into the session, and **Open pull request** sends it to GitHub. The runner then puts it on a branch named `buildmoot/<session>`, on top of the starting commit, and opens the pull request.

- **Each task is one commit.** Its message names the agents that did the task and the person who approved it. The pull request lists all of its tasks in the same way, with who took part and links to the session.
- **Agents cannot push.** A sandbox never holds a GitHub credential. The runner gets one that works for this one repository, and revokes it when the pull request is open.
- **What you see is what is sent.** If other work is merged while you look, Buildmoot asks you to look again. Work that nobody has approved is never included.
- **Tasks that are merged later are added** to the same pull request as more commits, and its list is updated. What people wrote in the description stays. Once the pull request is merged or closed, the next one gets a new branch.
- **Earlier code stays visible.** If one task adds something and a later one removes it, it is still in the first commit.
- **Nothing is overwritten.** If someone else adds commits to the branch, Buildmoot leaves it alone and says so.
- Changes to `.github/workflows` are refused, because workflows can run with the repository's secrets. Existing workflows can still run other changed files, such as a test script, so look at those with care. If a later task takes such a change back, the tasks up to that one share a commit.
- Buildmoot does not check whether the person who opens it can write to the repository on GitHub. Membership of the workspace is enough.

#### Tasks

A session's **Tasks** view lists the steps of its feature. A task has a title, a description, checks for "done", one responsible person, an agent, the tasks it waits for and the files it is expected to touch. **Plan tasks first** starts a session without an agent.

- **Everyone sees changes at once.** They are part of the session's log, like messages.
- **Nobody overwrites anyone silently.** People edit one task at a time. If someone else saves the same task meanwhile, fields that you did not touch are updated in your form, and for the others you choose between their text and yours. The server refuses to save over a change that you have not seen, and it does the same for the order of the list.
- **No circles.** Tasks that would wait for each other are refused, because none of them could start.
- **An agent can draft the plan.** It reads the repository in its sandbox and proposes tasks. It cannot change the session's code: the repository is read-only for it, and nothing that it does there is saved. If its plan cannot be used, it is told why and corrects it.
- **Nothing starts from the list before a person approves it.** An approval counts for the tasks as that person saw them. If one changed in the meantime, nothing is approved. A task that is edited later needs a new approval, and the others keep theirs.
- **Every run belongs to a task**, except one that drafts a plan or reviews work. **Start** gives a task to its agent. Mentioning an agent still works without a plan, and makes a task of its own, which counts as approved. A retry stays in the same task.
- An agent works from what the task said when it started. A later edit does not reach it, so mention it in the conversation.
- A task that an agent has worked on cannot be removed.

#### Several tasks at the same time

At most three agents work at once in a workspace, and one on each task. Others wait for their turn, and their cards say so. A runner also takes three at once, for all workspaces together. `RUNS_AT_ONCE` in `.env` changes that. Each sandbox can use up to 2 GB of memory.

- **Each agent has its own copy.** It starts from the session's newest code at the moment a runner takes it. It does not see what others change meanwhile, and a stop or crash of one does not touch the others.
- **Tasks that wait for others can start by themselves.** Press **Start when possible**, or start all approved tasks together. The run then counts as started by whoever pressed it. People can cancel that. If it cannot start, for example because a key was removed, the task says why.
- **Tasks that expect the same files get a warning** when they could run at the same time. It relies on the files that the plan names, so it can miss some.

#### Review and merging

A finished task waits for a person. Its page shows what the agent changed and what a reviewer found. People approve the work or send it back with a comment.

- **Another agent reviews first.** It looks at the finished work and lists problems with file and line. It is an agent of the other provider if the workspace has both keys, and otherwise a new run of the same agent. The code is read-only for a reviewer, and it cannot approve anything. Work without findings still needs a person.
- **You decide about each finding.** Send the ones you choose to the task's agent, or dismiss them.
- **A review is a run of its own and costs money.** Owners can turn automatic reviews off for a repository. **Review again** asks for one at any time.
- **Approved work is merged one at a time.** The runner opens a new sandbox, adds the work to the session's newest code and runs the setup and check commands. Only if they succeed does the work become part of the session's code. Without a check command, work is merged unchecked, and the **Code** view says so.
- **Failed checks go back to the agent** with their output. The session's code stays as it was.
- **Conflicts go back to the later task's agent**, which gets both versions. People see its resolution as a separate set of changes, with changed or removed tests at the top, and have to approve it again.
- **A crash neither loses nor repeats a merge.** If a runner stops in the middle, the work goes back into the queue. After three times it stops trying and says so.
- An approval can be taken back until the work has been merged.
- A review looks at the work as it was at that time. If other work is merged afterwards, nothing starts a new review by itself; only the check command runs on the combined code.

#### Steering

- **Only messages that mention an agent, such as `@Claude`, are for that agent.** Everything else is for people. The page shows the recipient before you send.
- **A mention starts a new task, or adds to the run that is active.** The message box says which one. If the agent has several runs, you choose one of them or a new task. **Message** on a run chooses it too. The agent reads the message after its current step. **Interrupt** ends that step first.
- **Anyone in the session can steer and stop a run.** Whoever started it owns it. If people want results that cannot both be true, the agent is told to stop and ask the owner.
- **A message does not change its recipient by itself.** If the chosen run ends while you write, you choose again.
- **Stop one run or all of them.** Each run has its own button. **Stop** at the top of the session stops all of them, takes back approvals that have not been merged, and cancels tasks that would start by themselves later. Other sessions go on.
- **A task that starts again keeps its messages.** The agent gets what people sent to the earlier runs of the same task, unless someone has edited the task since.
- **Agents see who wrote what.** Buildmoot adds the names, so a text cannot pretend to come from someone else.
- **No message disappears.** Each one shows whether the agent got it. A message that comes when a run is about to end is either still answered or refused at once.
- What people said to each other before a run is part of its background. The agent is told not to act on it, but that is an instruction and not a guarantee. What people write during a run is not sent to it.

The rules that agents get are in `apps/runner/src/prompt.ts`.

#### Spending limit

An owner sets what each run may cost, which is $5.00 at first. The proxy counts the cost of every model request and refuses new ones once the limit is reached. The run then stops and says why. A changed limit applies to runs that start later.

- **A run can go over its limit by one request**, because a request's cost is only known when it ends. The first request alone costs about $0.05 with Claude's default model, and about $0.02 with Codex and GPT-6.2 Sol.
- The limit is for each run. There is no limit for a day or a workspace, so also set one for the key in the Claude Console or on OpenAI's platform.
- Costs use the list prices in `sandbox/providers`. Update the files there when prices change. A model without a price there cannot be used.
- OpenAI charges 10% more for data that has to stay in one region. That is not counted.
- When an agent is interrupted in the middle of an answer, the cost of that answer is an estimate.
- Each run also records how long it used its sandbox.

#### Adding an agent

A new kind of agent needs no change to how the runner, the server or the web app work:

1. Write its adapter, as in `apps/runner/src/claude.ts`, and add it to `apps/runner/src/agents.ts`. Install its program in `sandbox/Dockerfile`.
2. If it uses a new provider, add that to `packages/shared/src/agents.ts` and `apps/server/src/keys.ts`, and add a file to `sandbox/providers` that says what the proxy lets through and what it costs.
3. Give a workspace the agent with `addAgent` from `packages/db/src/agents.ts`. Each run keeps a copy of its agent's settings, so a changed agent affects later runs only.

The image installs Claude's and Codex's adapters and programs, which are not part of this repository. The free tests replay a recording of a real run from `apps/runner/recordings`; `RECORD=1 npm run test:claude` makes a new one.

## Contributing

Bug reports and ideas are welcome. Outside code is not accepted yet; see [CONTRIBUTING.md](CONTRIBUTING.md). To report a security problem, see [SECURITY.md](SECURITY.md).

## Licence

This project is licensed under the [GNU Affero General Public License v3.0](LICENSE) only (`AGPL-3.0-only`). If you modify it and let people use it over a network, you must offer them the source code of your version.

Some agents are separate products with their own terms and are not part of this repository. For example, the Claude Agent SDK is covered by [Anthropic's Commercial Terms of Service](https://www.anthropic.com/legal/commercial-terms). Codex is open source under Apache-2.0.
