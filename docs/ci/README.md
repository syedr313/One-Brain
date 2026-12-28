# CI — how to activate

The workflow file is [`ci.yml`](ci.yml) in this folder. It is **not** in
`.github/workflows/` because this repo tree is uploaded without that
directory. Activating it is a one-time manual step on GitHub:

1. Open the GitHub repository in a browser.
2. Click **Add file → Create new file**.
3. In the filename box type exactly: `.github/workflows/ci.yml`
   (typing the slashes creates the folders).
4. Open `docs/ci/ci.yml` from this repo, copy its full contents, and paste
   them into the editor.
5. Click **Commit changes** (commit directly to `main`, or via a pull
   request if you prefer).
6. Open the **Actions** tab. The **CI** workflow should appear and run on
   the commit: Node 20, `npm test`, plus an API health smoke check.

After that, CI runs on every push to `main` and every pull request. No
secrets are needed — the test suite uses mocks and in-memory stores only.
