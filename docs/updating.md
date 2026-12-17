# Updating Freshbos

Freshbos ships as numbered releases (`v0.1.0`, `v0.2.0`, ...) on [GitHub Releases](https://github.com/wesbos/freshbos/releases). Each release lists what changed.

**How you'll know:** owners and admins see a banner in the app when a newer release is out. The Worker checks GitHub at most every 12 hours, sending only the app name. Set the `UPDATE_CHECK` variable to `off` to turn the check off. The running version is shown at the bottom of the sidebar and in `GET /api/health`.

**Database changes are automatic.** Migrations run inside the Durable Object the first time the new version starts. There is nothing to run by hand. To be safe, take a backup first (`npm run backup`, see [deploy-cloudflare.md](deploy-cloudflare.md#backups)).

## If you used the Deploy to Cloudflare button

Your copy of the repository has an **Update Freshbos** GitHub Action. Every Monday it brings in the latest release and opens a pull request. Merge it and Workers Builds deploys the update. Run it any time from **Actions → Update Freshbos → Run workflow**.

- If the Action can't open pull requests, it opens an issue with a link instead. To fix that, turn on **Settings → Actions → General → Allow GitHub Actions to create and approve pull requests**.
- If the update conflicts with changes you made, or changes GitHub workflow files, it opens an issue asking you to update by hand:

```sh
git clone <your copy> && cd <your copy>
npm run update:freshbos   # brings in the latest release as one commit; fix any conflicts it lists
git push                  # Workers Builds deploys it
```

## If you deployed with the CLI

```sh
git pull                  # or: npm run update:freshbos, for a copy without this repo's history
npm ci
npm run deploy
```

`npm run update:freshbos` updates to the latest release. To follow every commit on `main` instead, run it with `FRESHBOS_UPSTREAM_BRANCH=main`.
