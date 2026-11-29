# Phase 0b sign-in spike (task S0b)

This file is throwaway work on the branch `spike/phase-0-reach`. The branch never merges into `main`. For Phase 0a, see [README.md](README.md).

The spike answers these questions before the public door is written:

1. Can the Claude connector (Claude web and the phone app) sign in through WorkOS AuthKit, and then call one tool on the home server?
2. Does the token have the claims that `src/auth.ts` checks (issuer, audience, subject, expiry), with the audience set to the public MCP address?
3. Which paths does the connector request (the metadata forms, the authorization server metadata)?
4. Does the connector form offer a static request header in place of OAuth (plan item E6)?

The server is `spike/auth-server.ts`. It has the sign-in chain of `src/auth.ts` in front of one tool, `brain_stats`, which returns fixed zero counts. It has no database and no data.

**CAUTION: Do not commit a host name, a tailnet address, a Funnel URL, an AuthKit domain, a user id, a token or a log file.** This repository is public. Use the placeholders below in each note.

| Placeholder | Meaning |
|---|---|
| `<funnel-host>` | The Funnel host name of the home server (it ends in `.ts.net`) |
| `<authkit-domain>` | The AuthKit domain of your WorkOS environment |
| `<user-id>` | Your WorkOS user id (it starts with `user_`) |

## Where each step runs

| Step | Where |
|---|---|
| Local check | PC (optional) |
| Part 1: the WorkOS account | WorkOS dashboard in a browser |
| Part 2, steps 1 to 5 and 13 to 15: get the code, start the spike, open and close the tunnel | Home server |
| Part 2, step 6: open the check URLs | PC, in a browser |
| Part 2, steps 7 to 12: the custom connector | Claude web in a browser, then the phone app |
| Part 3: read the log, then delete it | Home server |

## Check on the PC first (optional)

1. Run `npx tsx spike/check-auth-server.ts`.
2. Make sure that the output says `All 12 checks passed.`

## Part 1: the WorkOS account

The WorkOS dashboard can use other labels than the ones below. The docs name the "Connect, Configuration" page and the "Resource Indicator" setting.

1. Create a WorkOS account at workos.com. Use the staging (test) environment for the spike.
2. Find the AuthKit domain of the environment in the dashboard. It is the issuer of the tokens.
3. Check the domain. In a browser, open `https://<authkit-domain>/.well-known/oauth-authorization-server`. The `issuer` value is the same as `https://<authkit-domain>`, and the page lists a `registration_endpoint`.
4. On the "Connect, Configuration" page, turn on "Client ID Metadata Document" (CIMD). It is off by default. Also turn on "Dynamic Client Registration" as a backup.
5. Add a Resource Indicator with the value `https://<funnel-host>/mcp`. Use the Funnel host name from Phase 0a. Then set it as the default.
6. Add yourself as a user, or sign up through AuthKit one time. Copy your user id (`<user-id>`, it starts with `user_`).

Write the three values in a private note outside the repository: `<authkit-domain>`, `<funnel-host>` and `<user-id>`.

## Part 2: the connector through Tailscale Funnel

**CAUTION: Close the tunnel in the same hour.** While the tunnel is open, the spike is on the public internet. It has no data, but scanners find a Funnel host name in seconds (Phase 0a item G18).

Do these steps on the home server:

1. Get the spike code. The fork is public, so no sign-in is needed. If git is not installed, install it first (for example `sudo apt install git`).
   - If the folder `~/open_brain-spike` from Phase 0a does not exist, clone the spike branch into it:
     ```bash
     git clone --branch spike/phase-0-reach https://github.com/YomiOwoyomi/open_brain.git ~/open_brain-spike
     cd ~/open_brain-spike
     ```
   - If the folder exists, go into it, select the spike branch, and get the new commits:
     ```bash
     cd ~/open_brain-spike
     git fetch origin
     git switch spike/phase-0-reach
     git pull --ff-only origin spike/phase-0-reach
     ```
     If `git pull` stops because of local changes, remove them with `git reset --hard origin/spike/phase-0-reach` (this folder holds no work of yours), then run the `git pull` command again.
   - Make sure that you have the S0b code. The output shows `spike/auth-server.ts`:
     ```bash
     git log --oneline -1
     ls spike
     ```
2. If you use Node (not Docker), check the version (22 or later), then install the packages again, because S0b adds new packages:
   ```bash
   node --version
   ```
   ```bash
   npm ci
   ```
3. Set the three values in this shell only. Do not write them in a file in the repository.
   ```bash
   export OAUTH_ISSUER="https://<authkit-domain>"
   export OAUTH_AUDIENCE="https://<funnel-host>/mcp"
   export OAUTH_SUBJECT="<user-id>"
   ```
4. Start the spike on loopback, port 8788:
   ```bash
   npx tsx spike/auth-server.ts 2> auth-funnel.log
   ```
   With Docker, use this command in place of steps 2 and 4:
   ```bash
   docker run --rm -i --init --network host --user "$(id -u):$(id -g)" -e HOME=/tmp -v "$PWD":/app -w /app -e OAUTH_ISSUER -e OAUTH_AUDIENCE -e OAUTH_SUBJECT node:22 sh -c "npm ci --no-audit --no-fund >/dev/null && npx tsx spike/auth-server.ts" 2> auth-funnel.log
   ```
   If a value is missing, the spike stops at once, and `auth-funnel.log` names the variable.
5. In a second terminal, open the tunnel to port 8788:
   ```bash
   tailscale funnel --bg 8788
   ```

Do this step on the PC:

6. Open these two URLs in a browser:
   - `https://<funnel-host>/healthz` shows `{"status":"ok","spike":"phase-0b"}`.
   - `https://<funnel-host>/.well-known/oauth-protected-resource/mcp` shows the `resource` (your MCP address) and `authorization_servers` (your AuthKit domain).

Do these steps in Claude:

7. On Claude web, open **Settings**, then **Connectors**, then **Add custom connector**.
8. Enter the name `open-brain-auth-spike` and the URL `https://<funnel-host>/mcp`. Do not enter an OAuth client ID or secret: Claude then uses its own published identity (CIMD).
9. Before you save, look at the form. Record if it has a field for a custom request header (plan item E6). Do not enter a header.
10. Save, then click **Connect**. The AuthKit sign-in page opens. Sign in with your account, and allow the access.
11. In a new chat on Claude web, ask: "Call the brain_stats tool of open-brain-auth-spike." The result shows `Total thoughts: 0`.
12. On the phone app, start a new chat and ask the same question.

If step 10 or step 11 fails:

- Read the last lines of `auth-funnel.log` (Part 3 shows the command). A `401` with `"audience_matches":false` means that the Resource Indicator of Part 1, step 5 is not the same as `OAUTH_AUDIENCE`.
- If the log shows a request for `/.well-known/oauth-authorization-server` with status `404`, stop the spike with Ctrl+C, run `export SPIKE_PROXY_AS_METADATA=1`, start it again (step 4), and try step 10 again.
- Record each failure in the results table. Do not change the code on the home server.

Close everything:

13. Remove the connector on Claude web.
14. On the home server, close the tunnel:
    ```bash
    tailscale funnel reset
    ```
    Make sure that `https://<funnel-host>/healthz` does not open.
15. Stop the spike with Ctrl+C. Run `unset OAUTH_ISSUER OAUTH_AUDIENCE OAUTH_SUBJECT SPIKE_PROXY_AS_METADATA`.

## Part 3: read the log

Each line is JSON. It holds the method, the path, the status, the header names and, for a request with a token, the claim names and yes/no flags. It never holds a token, a claim value or a header value. On the home server, run:

```bash
grep -h '"method"' auth-funnel.log | cut -c1-600
```

Record in the results table:

- each path that the connector requested, with its status (for example the two metadata forms and `/mcp`)
- for the first `POST /mcp` with status `200`: `alg`, `claim_names`, `issuer_matches`, `audience_matches`, `subject_matches` and `seconds_to_expiry`

Then delete the log file: `rm auth-funnel.log`. Do not copy it into the repository.

## Results

Fill this table with yes, no, or a short note. Do not write a host name, a domain, a user id or a URL.

| Check | Result |
|---|---|
| The sign-in page of AuthKit opened from the connector | |
| Claude web: `brain_stats` result after the sign-in | |
| Phone app: `brain_stats` result | |
| Client registration that worked (CIMD, DCR, or none) | |
| Paths that the connector requested, with status | |
| `SPIKE_PROXY_AS_METADATA=1` was necessary | |
| Token algorithm and claim names | |
| Issuer, audience and subject match | |
| Token lifetime (`seconds_to_expiry` at the first call) | |
| The connector form has a custom header field (E6) | |
| Tunnel closed in the same hour | |
