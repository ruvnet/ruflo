# @claude-flow/phone-host

Opt-in add-on that pairs the RuFlo phone app with this computer over your LAN or Tailscale. It needs neither the ruPro desktop app nor a relay or account. It is not a dependency of `ruflo`; install it only if you want it.

```sh
npx @claude-flow/phone-host start            # picks your Tailscale address, else your LAN address
npx @claude-flow/phone-host start --bind 192.168.1.89 --port 8792
```

## What the phone sees

Choose what to share when you start the host:

- `--project <dir>` shares a whole repository, every worktree included.
- `--workspace <dir>` shares only that one checkout. Other worktrees of the same repository stay hidden unless you list them too.
- With neither flag, the current directory's whole repository is shared.

Both flags can be repeated and mixed. If a repository is named by `--project`, all of its workspaces are shared even if `--workspace` also names one of them.

```sh
npx @claude-flow/phone-host start --project ~/code/app                 # everything in app
npx @claude-flow/phone-host start --workspace ~/code/app-feature-x     # just that checkout
npx @claude-flow/phone-host start --project ~/code/api --workspace ~/code/app
```

## Phone apps

It works with the RuFlo phone app and with the Orca phone app.

- **Pairing code:** pasting it works in either app.
- **QR code:** it is a link that only one app's scanner accepts. Choose which one to show with `--app ruflo` (the default), `--app orca` or `--app both`. At the prompt, `pair --app orca [name]` does the same for one more phone.

The host screens come from the bundle the host serves (see below). The shipped bundle is the RuFlo build of the same screens, and the Orca app accepts it as long as both speak the same runtime protocol. If a newer Orca app refuses it, pass `--bundle` with the `mobile-web` folder of an Orca desktop install of the matching version.

`start` prints a QR code and a pairing code. Scan the QR code with the RuFlo phone app, or paste the code into its pairing screen. At the `ruflo-phone>` prompt you can type:

- `pair [--full] [--app ruflo|orca|both] [name]` for another phone;
- `devices`;
- `revoke <deviceId>`;
- `quit`.

## What a phone can do

**By default, nothing that changes your computer.** A read-only phone can call only these:

- `status.get`;
- `repo.list` and `worktree.ps`, which list only what you chose to share (read with `git rev-parse` and `git worktree list`);
- the `mobileWeb.bundle.*` reads that load the app's host screens.

Every other method answers `method_not_found`.

### Full access (`--full`)

`start --full` lets a phone open shared workspaces with real terminal tabs, and agent tabs (Claude, Codex, Copilot, Gemini and other installed agent command-line tools). Each tab is a terminal on this computer, started in that workspace, running as you.

- **Access is per phone.** With `--full`, the first pairing is full access, and `pair --full [name]` at the prompt adds another full-access phone. A plain `pair` stays read-only. A host started without `--full` never serves these methods, even to a phone paired with full access earlier.
- **The workspace is a starting directory, not a sandbox.** `--project` and `--workspace` decide which workspaces the phone can open and where its terminals start. Once a shell is open, the phone can run anything you can.
- **Agents come from a fixed table.** The phone picks an agent id; the command line is looked up here, never taken from the phone. The new-tab menu lists only agents found on `PATH`.
- **Every terminal is announced** at the `ruflo-phone>` prompt when it starts and ends. `quit` closes them all; `revoke` cuts the phone off, though terminals it started keep running until closed.
- Terminals need `@lydell/node-pty`, an optional dependency (prebuilt, about 100 KB). Without it `--full` stops with a clear error and the read-only host still works.

## Host screens

The app draws its host screens from a web bundle that the host serves. Without one, the app connects but shows "the host has no workspace bundle".

This package ships one in `bundle/` (the RuFlo mobile web build, about 13 MiB unpacked) and uses it by default. To use another, pass `--bundle <dir>`, a directory holding `manifest.json`.

Every asset is checked against the manifest's SHA-256 before it is sent.

## Security

- **Network:** the host listens on one private IPv4 address assigned to this computer: 10/8, 172.16/12, 192.168/16, 100.64/10 (Tailscale) or 127/8. It never listens on a wildcard or a public address. It accepts only a WebSocket upgrade to exactly `GET /mobile`.
- **Encryption:** it uses Orca's mobile E2EE v2 (X25519, HKDF-SHA256, XSalsa20-Poly1305 with per-direction counters).
  - The phone pins the host key from the pairing code.
  - The host refuses a legacy or relay hello.
  - It closes a connection that hasn't authenticated after 10 s, and after 5 frames that fail to decrypt.
- **Credentials:**
  - Each phone gets its own random token, which is shown once in the QR code and pairing code.
  - Only its SHA-256 is stored, compared in constant time.
  - An unused pairing expires after 10 minutes.
  - Pairing runs only when stdin and stdout are a terminal. That stops an agent from pairing through tools it is merely handed. It does not stop a process running as your user that sets out to do it: such a process can drive a pseudo-terminal, or import the module and mint a device directly. The desktop app has the same limit.
  - Treat the code like a password.
- **Revoking:** after `revoke`, the next request from that phone closes its socket, and it can't reconnect.
- **State:** the host key and device list are kept in `~/.local/state/ruflo/phone-host` (mode 0700, files 0600), or `--state <dir>`.

## Test

```sh
npm test
```

The tests drive the host with Orca's own phone-side E2EE v2 client (`test/fixtures/orca-e2ee-v2.mjs`). They prove the protocol, not the phone's screens.

Ported code: see `NOTICE` (Orca, MIT).
