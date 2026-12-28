# Guide

How each part of Buildmoot works today, and where its limits are. The [readme](../README.md) has an overview, the plans and how to install it.

- [Invitations](#invitations)
- [Repositories](#repositories)
- [Agents](#agents)
- [Open-weight models](#open-weight-models)
- [Sessions](#sessions)
- [Files and documents](#files-and-documents)
- [Pull requests](#pull-requests)
- [Tasks](#tasks)
- [Several tasks at the same time](#several-tasks-at-the-same-time)
- [Review and merging](#review-and-merging)
- [Steering](#steering)
- [Spending limit](#spending-limit)
- [Live updates](#live-updates)
- [Adding a kind of agent](#adding-a-kind-of-agent)

## Invitations

The first person comes in from the command line, and becomes the admin of the new workspace. After that, admins invite and remove people under **Settings → People**, or with the plus sign at the top of a session.

An invitation is for a GitHub account and gives access to the whole workspace, with all of its sessions. Buildmoot sends no message, so send the person the address of a session yourself. They get to that session after they sign in.

Everyone has a role, and each role can do everything that the ones before it can:

| Role       | What it adds                                                                                                                           |
| ---------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| Viewer     | Follows sessions, writes to people and comments on files                                                                               |
| Editor     | Starts sessions, writes files, plans tasks, gives agents work, steers and stops them, approves plans and work, and opens pull requests |
| Maintainer | Changes a repository's commands, instructions and automatic reviews                                                                    |
| Admin      | Manages people, repositories, agents, models, keys and limits, and deletes any session                                                 |

- **A changed role counts at once**, also on pages that are already open. What someone asked for before still happens, but nothing new starts by itself in the name of a person who may not work any more.
- **A workspace always keeps an admin.** The only one cannot be removed or get a lower role before someone else is an admin.
- **Agents have no role.** They cannot approve anything or push code, whoever started them.

The command line can do the same:

```sh
npm run invite -- "Workspace name" github-login
npm run invite -- "Workspace name" github-login --role viewer
npm run invite -- "Workspace name" github-login --remove
```

## Repositories

An admin connects repositories under **Settings**. **Choose what Buildmoot can reach on GitHub** picks them on GitHub, and **Find my repositories** then lists those the admin can write to.

**Try in a sandbox** copies the default branch into a new sandbox, runs the setup command, shows the result and removes the sandbox.

- The runner downloads the code with a credential that can only read that one repository, and revokes it before the setup command runs. The credential never enters the sandbox.
- A sandbox has Node.js, Python and PHP, and reaches only the sites in `SANDBOX_ALLOW`.
- The setup command prepares every new sandbox. The check command, such as `npm test`, has to succeed before approved work is merged into a session.
- **Instructions for all agents** go to every agent that works on the repository, such as "Write a test for each change".
- Setup stops after 15 minutes.
- Git LFS files, submodules and private packages are not downloaded.

## Agents

Every workspace starts with two agents, Claude and Codex. Mention `@Claude` or `@Codex` to choose who does a task. Several can work in a session at the same time, each on its own task.

An admin adds, changes, pauses and removes agents under **Settings → Agents**. Each has a name to mention, a model, instructions and, if you want, a limit of its own.

- **Several agents can be of the same kind**, such as a careful and a cheap Claude.
- **A change applies to work that people ask for later.** Runs that have started or wait keep the settings they were asked for with.
- **An agent that only reads** answers, plans and reviews. Nothing that it changes is saved, and it is the first choice for reviews.
- **A paused agent** takes no new work and finishes what it has started. Its waiting work goes on once the agent does.
- **An agent with waiting or running work cannot be removed.** What it did before stays in the sessions.
- Everyone in the workspace can read an agent's instructions, so do not put secrets there.

Each workspace uses its own keys, one for each provider. Claude needs an [Anthropic API key](https://platform.claude.com/settings/keys). Codex needs an [OpenAI API key](https://platform.openai.com/api-keys). Other models have [their own keys](#open-weight-models). One key is enough to start. An admin adds keys under **Settings → Models and spending**, and then every editor can describe a feature, a document or a single task under **New session**. Next to **Start**, choose what happens first: an agent gets the work, you plan the tasks, or you just chat. **Just chat** opens a session for people to talk in, without a repository or an agent; mention an agent there when you want one. Each session has its own page and address.

The server first needs a secret to encrypt these keys with. `npm run create-encryption-key` adds one to `.env` as `KEY_ENCRYPTION_KEY`; restart `npm run dev` afterwards. Keep a copy of it apart from database backups. Without it the stored keys cannot be opened, and admins have to add them again.

Run `npm run sandbox:build` again whenever something in `sandbox/` changes, or `npm run sandbox:build:e2b` for [hosted sandboxes](#hosted-sandboxes).

- When an agent stops, Buildmoot ends the commands that Codex left running, before it saves the work.
- Agents follow the repository's own instructions, in `CLAUDE.md` for Claude and `AGENTS.md` for Codex and OpenCode. Settings for Codex and OpenCode in the repository are ignored, because they could replace Buildmoot's rules and the workspace's model.
- An agent can do anything inside its sandbox without asking. It cannot push code.
- The key stays outside the sandbox. A proxy adds it to model requests, and refuses requests that would make the provider open web addresses, run code or call other servers.
- A new key is checked with its provider before it is saved, which is free. A key that looks like another provider's is refused without sending it anywhere.
- OpenAI is always told not to store the conversation.
- Stored keys are encrypted, and nobody can read them back, not even admins.
- A run stops after 30 minutes. If its runner stops, the run fails within about a minute and people can retry it.
- A retry starts again from the beginning with the same agent, which then also gets every message that people had sent it during the failed or stopped run.

## Hosted sandboxes

Sandboxes run in Docker on the runner's computer at first. A runner can use [E2B](https://e2b.dev) instead, where each sandbox is a small virtual machine. A server in a place that cannot start containers needs this.

1. Create an E2B account and an API key. The runner needs Node.js 22.19 or newer.
2. Set `SANDBOX_PROVIDER=e2b` and `E2B_API_KEY` in `.env`.
3. Run `npm run sandbox:build:e2b`, and restart the runner.

- **The machine has no way out.** The runner connects to a relay in it, and what programs send comes back over that connection to the proxy, which runs beside the runner. So the machine holds no key, and downloads pass through the runner.
- **Work goes on after a lost connection.** Nothing gets lost if it comes back within two minutes. After that, the run fails and people can retry it.
- **No machine stays behind.** The runner renews each one while it works. If the runner crashes, its machines lose their access at once and end within two minutes.
- **A machine costs about $0.13 an hour** at E2B's prices, for two processors and 2 GB of memory. The server's operator pays this. Workspaces do not see it, and it does not count towards their limits. For each run, the database has the amount in `run.sandbox_cost_micros`, in millionths of a dollar. Merges and **Try in a sandbox** use machines too, but their cost is not recorded yet.
- E2B's free plan allows ten machines at once and an hour for each. A runner uses up to five: three for runs, one for merges and one for **Try in a sandbox**.
- Each version of `sandbox/` gets an image of its own at E2B. Delete old ones there when no server uses them.

## Open-weight models

An admin can connect a model of any other company, or one on your own servers, under **Settings → Models and spending**. Then choose it for an agent. Agents work with these models through [OpenCode](https://opencode.ai).

- **The model needs an API like OpenAI's Chat Completions**, with tools and streaming. Enter its address, its key, the name that the API uses, its prices and how much it can read at once.
- **Buildmoot counts costs with the prices you enter.** If they are wrong, the spending limit is wrong too.
- **Saving sends the model one word**, to check the address and the key.
- **"Tested"** means that the model did the same tests as Claude and Codex, at that address. Others can work well, but can also ignore messages or misunderstand their task.
- **On OpenRouter, name one provider**, such as `parasail/fp8`. OpenRouter then sends requests only there, so the price is known.
- **Only public addresses with https work.** Buildmoot checks where a name leads on every connection, and does not follow redirects. Whoever runs the server can allow single addresses in its own network with `PRIVATE_MODEL_HOSTS`, and refuse more with `BLOCKED_NETWORKS`; `.env.example` explains both.
- **A new address, model or provider needs the key again**, so nobody can send a key that someone else entered to another place.

## Sessions

A session shows the conversation on one side, and its tasks and code on the other. On a small screen these are tabs. A run's steps are folded away when it ends.

- **Everyone sees the same thing live.** New events and who is present reach every open page at once. A page that was offline asks for everything after the last event it has, so nothing is missing or shown twice.
- **Changes show up while an agent works.** A task's page lists every new, deleted, renamed and changed file with its changed lines, compared with the starting commit. It looks for changes every few seconds, less often when they are large, and shows what `git diff` shows. Characters that are invisible or change the direction of text are shown by their number, so that code cannot look different from what it does.
- **The code is kept.** When a run ends, everything that differs from the starting commit is saved and offered as a Git patch. `git apply` puts the patch into your own copy of the starting commit.
- **The next request builds on what was merged.** The agent gets the starting commit plus the session's merged code, and the newest part of the conversation as background.
- What a stopped or failed run left can be read, but nothing builds on it. If a run is cut off, for example by the 30 minutes or a crash, the changes that were last seen are kept.
- Not saved with the code: files that Git ignores, and new files that the setup command made.
- Changes over 5 MB cannot be saved, and the run then fails.
- A session stays on the commit it started from. To work on newer code, start a new session.
- **A session gets a short name** from its goal or its first message. A small model writes it: Claude Haiku 5.5, or GPT-6 Luna if there is no Anthropic key or it does not work. For that, the server sends the beginning of the text, at most 4,000 characters, to that provider with the workspace's key. This happens in chats without an agent too. It costs about a hundredth of a cent, which the session's costs do not include. Open-weight models are not used for this. If the first message is only a greeting, the next ones are tried, up to the fifth. Without a key, or if both providers refuse, the name is the beginning of the text.
- **Rename session**, in the menu at the top of a session, is for everyone in the workspace. The conversation shows who renamed it. The session then keeps that name until someone changes it again.
- **Delete session**, in the menu at the top of a session, is for the person who started it and for admins. It removes the session for everyone, with its messages, tasks, files and the agents' work, and cannot be undone. Agents have to be stopped first. Pull requests and branches on GitHub stay, and older database backups still have the session.

## Files and documents

Every session has files that its people and agents share, under **Files**. With a repository they are apart from its code: they are never part of a merge or a pull request.

**No repository** under **New session** starts a session that is only about files. Agents then work in the folder with these files. What they make is there as soon as the run ends, without an approval or a merge.

- **Add files** with the paper clip, by pasting, or by dropping them on the page. Files that come with a message are named in it, and the agent is told to look at them. Every other agent run in the session gets them too.
- **Every change is a new version.** An agent makes one when its run ends, also if it was stopped or failed. While people type, a version is saved after they leave the text and before an agent takes it. **Save a version now** does it at once. You can compare versions, download them and bring one back.
- **People write together.** Everyone who has a text open sees what others type, and their cursors. This works for text files up to 500 KB, such as Markdown, HTML or CSV. Word, Excel, PowerPoint and PDF files can only be downloaded and replaced.
- **People can edit while an agent works.** The agent starts from the text as it was, and its changes are then combined with what people typed meanwhile. If both changed the same words, look at the result.
- **Comments** can quote a part of the text. **Give comments to an agent** makes a task of all open ones. They stay open until someone resolves them.
- **Agents that plan or review** can read the files but not change them.
- **Web pages are shown without their scripts** and without anything from the internet, because an agent or a stranger may have written them. Download a page to see all of it.
- A file can have 10 MB, and a session 200 files with 100 MB together. A single run can add up to 50 MB. If something that an agent made does not fit, its card says so.
- **Remove** takes a file out of the session, but its versions stay in the database.

The sandbox has tools for Word, Excel, PowerPoint and PDF files. If you built it before they were added, run `npm run sandbox:build` again.

## Pull requests

The session's **Code** view shows everything that has been merged into the session, and **Open pull request** sends it to GitHub. The runner then puts it on a branch named `buildmoot/<session>`, on top of the starting commit, and opens the pull request.

- **Each task is one commit.** Its message names the agents that did the task and the person who approved it. The pull request lists all of its tasks in the same way, with who took part and links to the session.
- **Agents cannot push.** A sandbox never holds a GitHub credential. The runner gets one that works for this one repository, and revokes it when the pull request is open.
- **What you see is what is sent.** If other work is merged while you look, Buildmoot asks you to look again. Work that nobody has approved is never included.
- **Tasks that are merged later are added** to the same pull request as more commits, and its list is updated. What people wrote in the description stays. Once the pull request is merged or closed, the next one gets a new branch.
- **Earlier code stays visible.** If one task adds something and a later one removes it, it is still in the first commit.
- **Nothing is overwritten.** If someone else adds commits to the branch, Buildmoot leaves it alone and says so.
- Changes to `.github/workflows` are refused, because workflows can run with the repository's secrets. Existing workflows can still run other changed files, such as a test script, so look at those with care. If a later task takes such a change back, the tasks up to that one share a commit.
- Buildmoot does not check whether the person who opens it can write to the repository on GitHub. Being an editor in the workspace is enough.

## Tasks

A session's **Tasks** view lists the steps of its feature. A task has a title, a description, checks for "done", one responsible person, an agent, the tasks it waits for and the files it is expected to touch. To start with this view, choose **Plan tasks first** under **New session**.

- **Everyone sees changes at once.** They are part of the session's log, like messages.
- **Nobody overwrites anyone silently.** People edit one task at a time. If someone else saves the same task meanwhile, fields that you did not touch are updated in your form, and for the others you choose between their text and yours. The server refuses to save over a change that you have not seen, and it does the same for the order of the list.
- **No circles.** Tasks that would wait for each other are refused, because none of them could start.
- **An agent can draft the plan.** It reads the repository in its sandbox and proposes tasks. It cannot change the session's code: the repository is read-only for it, and nothing that it does there is saved. If its plan cannot be used, it is told why and corrects it.
- **Nothing starts from the list before a person approves it.** An approval counts for the tasks as that person saw them. If one changed in the meantime, nothing is approved. A task that is edited later needs a new approval, and the others keep theirs.
- **Every run belongs to a task**, except one that drafts a plan or reviews work. **Start** gives a task to its agent. Mentioning an agent still works without a plan, and makes a task of its own, which counts as approved. A retry stays in the same task.
- An agent works from what the task said when it started. A later edit does not reach it, so mention it in the conversation.
- A task that an agent has worked on cannot be removed.

## Several tasks at the same time

At most three agents work at once in a workspace, and one on each task. Others wait for their turn, and their cards say so. A runner also takes three at once, for all workspaces together. `RUNS_AT_ONCE` in `.env` changes that. Each sandbox can use up to 2 GB of memory.

- **Each agent has its own copy.** It starts from the session's newest code at the moment a runner takes it. It does not see what others change meanwhile, and a stop or crash of one does not touch the others.
- **Tasks that wait for others can start by themselves.** Press **Start when possible**, or start all approved tasks together. The run then counts as started by whoever pressed it. People can cancel that. If it cannot start, for example because a key was removed, the task says why.
- **Tasks that expect the same files get a warning** when they could run at the same time. It relies on the files that the plan names, so it can miss some.

## Review and merging

A finished task waits for a person. Its page shows what the agent changed and what a reviewer found. People approve the work or send it back with a comment.

- **Another agent reviews first.** It looks at the finished work and lists problems with file and line. An agent that only reads comes first, then one of another provider. If there is neither, the same agent reviews in a new run. The code is read-only for a reviewer, and it cannot approve anything. Work without findings still needs a person.
- **You decide about each finding.** Send the ones you choose to the task's agent, or dismiss them.
- **A review is a run of its own and costs money.** Maintainers can turn automatic reviews off for a repository. **Review again** asks for one at any time.
- **Approved work is merged one at a time.** The runner opens a new sandbox, adds the work to the session's newest code and runs the setup and check commands. Only if they succeed does the work become part of the session's code. Without a check command, work is merged unchecked, and the **Code** view says so.
- **Failed checks go back to the agent** with their output. The session's code stays as it was.
- **Conflicts go back to the later task's agent**, which gets both versions. People see its resolution as a separate set of changes, with changed or removed tests at the top, and have to approve it again.
- **A crash neither loses nor repeats a merge.** If a runner stops in the middle, the work goes back into the queue. After three times it stops trying and says so.
- An approval can be taken back until the work has been merged.
- A review looks at the work as it was at that time. If other work is merged afterwards, nothing starts a new review by itself; only the check command runs on the combined code.

## Steering

- **Only messages that mention an agent, such as `@Claude`, are for that agent.** Everything else is for people. The page shows the recipient before you send.
- **A mention starts a new task, or adds to the run that is active.** The message box says which one. If the agent has several runs, you choose one of them or a new task. **Message** on a run chooses it too. The agent reads the message after its current step. **Interrupt** ends that step first.
- **Every editor can steer and stop a run, unless its owner has locked it.** Whoever started it owns it. While it is locked, only the owner can write to the agent and stop it, and others can still write to people. The menu on a run locks it, unlocks it and hands it over to another editor. A run stays locked when it is handed over. Admins can unlock it and hand it over too, because the owner may be away. The lock ends with the run.
- **The owner decides.** If people want results that cannot both be true, the agent is told to stop and ask the owner.
- **A message does not change its recipient by itself.** If the chosen run ends while you write, you choose again.
- **Stop one run or all of them.** Each run has its own button. **Stop** at the top of the session stops all of them except those that others have locked, takes back approvals that have not been merged, and cancels tasks that would start by themselves later. Other sessions go on.
- **A task that starts again keeps its messages.** The agent gets what people sent to the earlier runs of the same task, unless someone has edited the task since.
- **Agents see who wrote what.** Buildmoot adds the names, so a text cannot pretend to come from someone else.
- **No message disappears.** Each one shows whether the agent got it. A message that comes when a run is about to end is either still answered or refused at once.
- What people said to each other before a run is part of its background. The agent is told not to act on it, but that is an instruction and not a guarantee. What people write during a run is not sent to it.

The rules that agents get are in `apps/runner/src/prompt.ts`.

## Spending limit

An admin sets what each run may cost, which is $5.00 at first. An agent can have a limit of its own, which then counts instead. The proxy counts the cost of every model request and refuses new ones once the limit is reached. The run then stops and says why. A changed limit applies to runs that start later.

- **A run can go over its limit by one request**, because a request's cost is only known when it ends. The first request alone costs about $0.05 with Claude's default model, and about $0.02 with Codex and GPT-6.2 Sol.
- The limit is for each run. There is no limit for a day or a workspace, so also set one for the key in the Claude Console or on the other provider's page.
- Costs of Claude and Codex use the list prices in `sandbox/providers`. Update the files there when prices change. A model without a price there cannot be used.
- OpenAI charges 10% more for data that has to stay in one region. That is not counted.
- When an agent is interrupted in the middle of an answer, the cost of that answer is an estimate.
- Each run also records how long it used its sandbox.

## Live updates

Pages listen on a WebSocket at `/api/sessions/:id/live`. PostgreSQL tells every backend about new events, so several backends can run side by side. A proxy in front of Buildmoot must pass WebSocket connections and the `Origin` header on, and `PUBLIC_URL` must be the address that people open.

Before a backend sends anything, it checks again that the person is signed in and still in the workspace. Someone who crashes or loses their connection can be shown as present for up to a minute.

## Adding a kind of agent

A new kind of agent needs no change to how the runner, the server or the web app work:

1. Write its adapter, as in `apps/runner/src/claude.ts`, and add it to `apps/runner/src/agents.ts`. Install its program in `sandbox/Dockerfile`.
2. If it uses a new provider, add that to `packages/shared/src/agents.ts` and `apps/server/src/keys.ts`, and add a file to `sandbox/providers` that says what the proxy lets through and what it costs.
3. Admins can then choose it under **Settings → Agents**.

The image installs the programs of all three kinds, and the adapters of Claude and Codex, which are not part of this repository. The free tests replay a recording of a real run from `apps/runner/recordings`; `RECORD=1 npm run test:claude` makes a new one.
