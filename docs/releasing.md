# Releasing dsh-labview-mcp-kit

This document is the complete release path for this repository: the GitHub
repository, the npm package, and the CI that publishes later versions.

Current state:

- Public repository: <https://github.com/SeveNOlogy7/dsh-labview-mcp-kit>
  (default branch `main`, npm account `jhcai11`).
- Package: `dsh-labview-mcp-kit` (unscoped, no `private` field). `1.0.0` was
  published by hand; everything after it is published by
  `.github/workflows/publish.yml`.
- The DSH bundle patch `cordis.patch.yml` reaches the package through a bare
  module name resolved from the profile's `node_modules`, so the npm name is
  also the install name. Renaming the package would mean reinstalling the bundle
  in every profile, not just republishing.

## 1. Prepare a release

Work from a clean `main` with a clean tree.

1. Bump both manifests. The bundle ships a browser half in `ui/`, which is a
   separate package, so both versions move together:

   ```
   npm version patch --no-git-tag-version      # or edit by hand
   ```

   `ui/package.json` carries its own `version`; keep it equal to the root one
   (the suite fails if they drift).

2. Update `CHANGELOG.md`. Every user-visible change belongs there: a new tool,
   a new command or skill, a changed default, a fixed bug. The runtime pin
   (`lib/runtime.js`) is documented separately — bumping the pinned upstream
   release is a change, not a version of its own.

3. Run the gates the workflow will run:

   ```
   npm test
   npm pack --dry-run
   ```

   `npm test` must be green (the suite is Windows-shaped: it provisions a
   runtime, spawns the launcher and builds archives). `npm pack --dry-run` must
   list only intended files — 27 for 1.1.0, including `lib/`, `ui/`, `skills/`,
   `locale/`, `docs/`, both READMEs, `CHANGELOG.md`, `LICENSE` — and no `test/`,
   `.omd/`, `.research/` or `.github/`.

4. Commit and push `main`:

   ```
   git add -A
   git commit -m "release: 1.1.0"
   git push origin main
   ```

## 2. Bind the trusted publisher (one time per package)

CI uses npm **Trusted Publishing (OIDC)**: the publish job requests an OIDC
token from GitHub and npm exchanges it for a short-lived publish credential, so
no npm token is stored in this repository.

After the first version exists on the registry:

```
npm trust github dsh-labview-mcp-kit \
  --file publish.yml \
  --repo SeveNOlogy7/dsh-labview-mcp-kit \
  --allow-publish
```

`npm trust` requires npm >= 11.15.0 and two-factor authentication enabled on the
account, and the package must already be published — which is why `1.0.0` was
done by hand. The website equivalent is the package's **Settings → Trusted
publishing**: publisher GitHub Actions, owner `SeveNOlogy7`, repository
`dsh-labview-mcp-kit`, workflow filename `publish.yml`.

Two operational details from the npm documentation:

- A new trusted-publisher configuration must complete its **first successful
  publish within two days**, or it expires and cannot be edited. Bind it when a
  release is ready, not in advance.
- Once it works, **Settings → Publishing access → "Require two-factor
  authentication and disallow tokens"** removes the token path entirely; trusted
  publishers keep working because they use OIDC.

## 3. Publish

The tag is what publishes:

```
git tag v1.1.0
git push origin v1.1.0
```

`publish.yml` then:

1. runs `verify` on `windows-latest` (Node 22): `npm test` and
   `npm pack --dry-run` — the platform the bundle actually runs on;
2. checks the tag equals `package.json`'s version and refuses a private
   package;
3. upgrades npm to >= 11.5.1, because Trusted Publishing needs it and Node 22
   still ships npm 10;
4. skips the publish when that version is already on the registry (so a re-run
   of a release does not fail on an immutable version);
5. runs `npm publish --access public --provenance`, which attaches an
   attestation linking the tarball to this repository and commit;
6. opens a GitHub release for the tag with generated notes.

`workflow_dispatch` runs the same gates plus `npm publish --dry-run` without
publishing, controlled by its `dry-run` input (default `true`); use it to
rehearse a release.

Verify the result:

```
npm view dsh-labview-mcp-kit version
npm view dsh-labview-mcp-kit dist.tarball
```

Publishing is irreversible for a given version: bump `version` for every
release, and never publish from a dirty tree.

### If you prefer a token

A granular access token works too and needs no npm-side binding: add it as the
repository secret `NPM_TOKEN`, restore
`registry-url: 'https://registry.npmjs.org'` on `actions/setup-node` in the
publish job, and set `NODE_AUTH_TOKEN: ${{ secrets.NPM_TOKEN }}` on the publish
step. Trusted publishing is preferred: a token is a long-lived credential that
has to be rotated and revoked, while the OIDC exchange is per run.

## 4. Install the published version (optional)

A published version can be installed from the plugin manager, by package name,
instead of from a local checkout:

```
install_bundle  dsh-labview-mcp-kit
```

A profile already linked to a working copy (`install_bundle E:\dsh-LabVIEW-mcp`)
keeps resolving that working copy — the registry and the checkout are
independent sources, so a published release does not change a linked profile.

## Release checklist

- [ ] `package.json` and `ui/package.json` have the same new `version`, and no
      `private` field.
- [ ] `CHANGELOG.md` describes the release.
- [ ] `npm test` is green and `npm pack --dry-run` lists only intended files.
- [ ] Working tree clean, on `main`, pushed.
- [ ] Trusted publisher bound with `npm trust github` (first release after the
      hand-published one) and its first publish completed within two days.
- [ ] `v<version>` tag pushed and the publish workflow finished green.
- [ ] The npm page shows the provenance attestation for the new version.
- [ ] The local profile was reloaded (`set_bundle dsh-labview-mcp-kit`
      off/on) so `labview_mcp_status` reports the new version.
