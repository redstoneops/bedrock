# Install Bedrock on macOS

You need Node.js 22.19.0 or newer, npm, Git and tar. Use the Node build for
your Mac's architecture. The installer runs with macOS's built-in Bash 3.2.
It builds the CLI from source for Apple Silicon or Intel under your own account.

```sh
node --version
npm --version
git --version
curl -fsSL https://raw.githubusercontent.com/redstoneops/bedrock/main/install.sh | /bin/bash
```

The command installs the current public `main` commit. Repeat it to update.
Both the installer and the selected revision's build script run as you.
Review them first if you need to approve the source.

If your shell cannot find Bedrock, put its directory first on the search path.

```sh
export PATH="$HOME/.local/bin:$PATH"
type -a bedrock
bedrock --version
bedrock --help
```

Add the export to `~/.zshrc` yourself if you want it in every new zsh session.
The installer leaves shell profiles, Bedrock configuration, credentials and
sessions alone. Use [provider setup](configuration.md) when you are ready to
select a model.

## Choose a revision

In a trusted Git checkout you can install its committed `HEAD`, even on a local
feature branch. Staged edits, working tree changes and untracked files stay out
of the release. npm may still download packages.

```sh
./install.sh --local
./install.sh --status
```

`--local /path/to/checkout` selects another local checkout. Without a directory,
the script uses its own checkout, or the current directory when piped. To select
a public branch, tag or full 40-character SHA, use `./install.sh --ref <ref>`.
For a reproducible public install you can pin both the installer and the source
to a reviewed commit containing `install.sh`.

```sh
revision="$(git rev-parse HEAD)"
curl -fsSL "https://raw.githubusercontent.com/redstoneops/bedrock/$revision/install.sh" |
  /bin/bash -s -- --ref "$revision"
```

`bedrock --version` reports the CLI package version. `./install.sh --status`
also prints the commit and active symlink. Older releases without the installer
manifest display their legacy directory name. A commit hash identifies the
source revision. It does not certify the publisher or the installed files.

## Updates and rollback

Each release lives under `~/.local/share/bedrock/releases/`. The installer
uses [Git archive](https://git-scm.com/docs/git-archive) to copy the chosen
commit into a fresh directory, including versioned skills. It runs
[`npm ci --ignore-scripts`](https://docs.npmjs.com/cli/v11/commands/npm-ci/)
with development and optional dependencies, then `npm run build -- cli`.
It checks the compiled output and executes the release's actual launcher with
`--version` before switching `~/.local/bin/bedrock`. Running the same installer
again for a healthy commit keeps the current release and rollback target.

Use the local script to inspect or restore the previous release. Rollback
checks the older launcher and requires no network or package installation.

```sh
./install.sh --status
./install.sh --rollback
bedrock --version
```

If you installed from the web, you can also fetch the script for the rollback.

```sh
curl -fsSL https://raw.githubusercontent.com/redstoneops/bedrock/main/install.sh |
  /bin/bash -s -- --rollback
```

The first install has no rollback target. Each update remembers its predecessor,
including the original direct symlink layout. Older releases remain on disk, so
allow space for a full build per update. Restoring an old release keeps its
own history. Reinstall a newer SHA to move forward again.

## If an installation stops

- A failed fetch, package install, build or launcher check leaves the active
  release selected. Correct the error and rerun the same command.
- When another installer owns the local lock, wait for it to finish. A killed
  process releases the lock automatically. A hard stop can leave an unused
  staging directory. Check `--status` before removing any old release.
- If another program already owns `~/.local/bin/bedrock`, the installer stops.
  Check `type -a bedrock` and `ls -l ~/.local/bin/bedrock` before deciding how to
  keep that program available. The installer has no overwrite flag.

[ADR 0025](adr/0025-publish-local-releases.md) describes the publication step.
The [installer tests](../packages/cli/test/installer.test.ts) run Git, Bash,
npm and the launcher in a temporary home with a small offline fixture.
