# Helal server

The board and its server run together on Cloudflare. The server holds the GitHub key, checks who is signed in, and saves to `helal/*.json` on `main`.

- `web/` is the board. It is the only folder anyone can open.
- `server/` is the server. `server/rules.js` decides who may see and change what.
- `helal/` is the data. The server gives each person only what they may see.

## First setup

1. In Cloudflare, open **Workers & Pages**, press **Create application**, connect GitHub, and choose `helal-team`.
2. Keep the project name `helal-board` and the deploy command `npx wrangler deploy`. Choose the Git branch to deploy.
3. In the new Worker, open **Settings**, then **Variables and Secrets**, and add two values of type **Secret**:
   - `GITHUB_TOKEN`: a fine-grained GitHub key for `helal-team` only, with Contents set to Read and write.
   - `SETUP_CODE`: a long random code of at least 12 characters. Keep it private: it can replace the owner's password.
4. In **Settings**, then **Build**, add `helal/*` to the excluded watch paths, so saving a task does not start a build.
5. Open the board's `workers.dev` link, enter the setup code, and choose the owner's password.
6. On **People**, press **New password** for each person and send it to them privately.

## Later

- **The GitHub key is ending.** Admins see a warning on the board 14 days before. Create a new key and replace `GITHUB_TOKEN` in Cloudflare. Nobody else has to do anything.
- **Someone forgot their password.** An admin presses **New password** on **People**. This also signs that person out everywhere.
- **The owner forgot theirs.** Open the board link with `#setup` at the end and use the setup code.
- **Someone left.** Deactivate them on **People**. They are signed out at once.

## Working on the code

`npm install`, then `npm test` checks the permission rules. `npm run dev` runs the server on your computer; put test values for the two secrets in `.dev.vars`, which Git ignores. It saves to the real `main` branch unless `GITHUB_BRANCH` in that file names another one.
