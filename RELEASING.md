# Releasing (maintainers)

1. Make sure `main` is green.
2. Bump `version` in `package.json` (semver: patch for fixes, minor for features, major for breaking changes) and merge that.
3. Tag the merge commit and push the tag:

   ```sh
   git tag v0.2.0 && git push origin v0.2.0
   ```

The **Release** workflow checks that the tag matches `package.json` and publishes a GitHub Release with generated notes. Installs then see the update banner within 12 hours, and copies made with the deploy button get an **Update Freshbos** pull request on their next run.

Mention anything users must do by hand (a new secret, a changed binding) at the top of the release notes.

Also add it to [`update-steps.json`](update-steps.json) in the release's pull request, or everyone who skips this release misses it. The app lists the steps of every release someone skipped, in the **Update** panel and again after the update:

- `version`: the release that needs it. It isn't shown before that release is out.
- `for`: `stripe`, `paypal` or `freshbooks` (imported from it) when only those businesses need the step. Leave it out for everyone. Other conditions go in `USES` in [`src/server/update-steps.ts`](src/server/update-steps.ts).
- `title` and `text`: what to do and what happens without it. Text in backticks is shown as code.
- `doc`: a page in `docs/` with the details, such as `docs/configuration.md#stripe`.
