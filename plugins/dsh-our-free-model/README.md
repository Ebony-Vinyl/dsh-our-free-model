# Our Free Model agent plugin

Skills that teach coding agents how to install Our Free Model into dsh, how to
contribute with the repo's offline checks, and how to run the standalone local
service. They name only commands verified against this repository's source and
docs. Primary marketplace entry:
[`.agents/plugins/marketplace.json`](../../.agents/plugins/marketplace.json).

## Version

The `version` in both `plugin.json` files follows the root `package.json`. Bump them
in the same release commit (`docs/RELEASING.md`, step 1).

## Install

Agents marketplace (any agent that reads `.agents/plugins/marketplace.json`):

```sh
# add Ebony-Vinyl/dsh-our-free-model as a marketplace, then install
# dsh-our-free-model@dsh-our-free-model
```

Codex:

```sh
codex plugin marketplace add Ebony-Vinyl/dsh-our-free-model
codex plugin add dsh-our-free-model@dsh-our-free-model
```

Claude Code:

```sh
claude plugin marketplace add Ebony-Vinyl/dsh-our-free-model
claude plugin install dsh-our-free-model@dsh-our-free-model
```
