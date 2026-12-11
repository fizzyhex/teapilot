# teapilot

![teapilot wacking its floating ascii paws against a keyboard](./media/typing-7-loops-padded.webp)

hi, teapilot is a small (but not) personal agent for coding and questions, for windows or linux.

**made out of spite**

i stated this project out of exhaustion from the ai bubble. it's been cool to find out a bit about how this stuff works, and i'm putting this up to share my unique spin on things :)

**weird & practical**

- rather than offer lots of models, teapilot prefers you use the ones it provides, with routing systems that control its personality.
- `teachat` allows teapilot to be the first agentic ✨ gossiper... when you chat, they gossip there and ask each other questions. keep that in mind :).

**for friends!**

teapilot's discord support is *really good*. it works great with interactions to allow usage in dms, group chats and servers without needing to invite teapilot. `discord.play` enables teapilot to create hot-reloadable games that are playable through embeds. you ca join convos at the same time as your friends, and chat with teapilot at the same time.

**good foundation**

teapilot is based on [`pi`](https://github.com/earendil-works/pi)'s core, rather than wasting time maintaining a proprietary foundation.

if you want extensibility, use the deeply extendable pi harness. i designed teapilot to be use-case focused to make it easy to spin up anywhere.

**fine-tuned**

- agents always [use bash instead of powershell](https://developer.microsoft.com/blog/the-hidden-variables-in-your-agent-eval/)
  - big difference in my experience.
- automatic loops refine teapilot, fix bugs and cut down context bloat. i'm still working on this, but see `./feedback`

**some commands:**

- `ask` for questions and planning
- `code` to work in a repository
- `chat` for a multi-turn conversation
- `ask --web` for research through a configured SearXNG service
- optional: chat with it from Discord (`teapilot discord setup`)

---

## Quick start

You'll need **Node.js 22.19.0 or newer**, npm, and Git. For web search, make sure [Docker](https://www.docker.com/products/docker-desktop/) is installed!

The npm package is to-be-published. For now, install from source:

```sh
git clone https://github.com/fizzyhex/teapilot.git
cd teapilot
npm install
npm run global:build
teapilot setup
```

> [!NOTE]
> Global installation is a convenience thing. If you'd rather not do that yet, this works too:
> ```sh
> npm install
> npm run setup
> ```
> `npm start --` will work in place of `teapilot` throughout setup.

> [!TIP]
> If `npm install` fails with `EALLOWGIT` or `EALLOWREMOTE`, your npm is blocking git and remote dependencies. Allow them once, then retry:
> ```sh
> npm config set allow-git all
> npm config set allow-remote all
> ```

The setup wizard will walk you through model installation, and if you plan on using Jev, you can get the API key ready while the download is running.

*For advanced config, follow the `--config-dir` command printed by setup.*

## Try it

```sh
teapilot ask --web "what are the hardware specs of the steam frame?"
teapilot code --cwd "path/to/repository" "fix the failing tests"
teapilot chat "is mc dungoens playable on steam frame?"
# having problems?
teapilot doctor
```

Use the repository root with `--cwd`. Ask and Chat start without repository access; Code starts with the repository access allowed by policy. Any mode can request additional configured access during a session without changing its visible mode.

After installing the published package, use `teapilot` instead of `npm start --`.

## Documentation

1. [Setup](docs/01-setup.md) - install, choose a model, check readiness, and enable optional search
2. [Commands](docs/02-commands.md) - choose a request mode, use interactive features, and interpret results
3. [Configuration](docs/03-configuration.md) - profiles, local endpoints, providers, models, and policies
4. [Discord](docs/04-discord.md) - optional: use teapilot from Discord DMs or a channel
5. [NVIDIA Runtime](docs/05-nvidia-runtime.md) - benches & trade-offs for the `Optimized NVIDIA` runtime