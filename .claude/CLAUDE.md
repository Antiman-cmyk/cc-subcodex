# Commits and versions

- A commit is one finished piece of work, with its tests and its README text. What corrects work that is not on `main` yet goes into that work's commit.
- Subject: `<type>: <what it does>`, in the imperative, lower case, without a full stop, 72 characters at most. The types are `feat`, `fix`, `refactor`, `test`, `docs`, `ci` and `deps` (the versions in `.github/versions.json`).
- A commit that changes the mod (`hooks/`, `types/`) raises `version` in `.claude-plugin/plugin.json` and ends its subject with the new version: `fix: … (1.0.1)`.
  - Patch: a fix, or a change nobody notices.
  - Minor: something new, or something that works differently.
  - Major: people have to change how they use the mod. The type then has a `!`: `feat!: … (2.0.0)`.
- Body: what changes for the people who use the mod, in bullets of a sentence or two.
- Author and committer: `Antiman-cmyk <53069142+Antiman-cmyk@users.noreply.github.com>`.
