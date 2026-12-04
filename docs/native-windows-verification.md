# Windows native verification facilities

For supplied Claude bundles, the fixed installed adapter derives verifier-owned
user settings from the independently verified server and query identities. It
approves only that project server and allows only its fixed instruction-attestation
tool and selected query; the built-in deny list and
`enableAllProjectMcpServers=false` remain unchanged. Ambiguous or pattern-like
identities, extra selected tools and additional project MCP servers are refused.
The effective settings bytes, member lengths/hashes and guardrail tree digest are
bound to staging, persistence and Linux launch protection. Selected bundle bytes
and installed definition/admission metadata are unchanged; the bundled fixture
retains its original settings bytes. Approvals live in the disposable user's
`.claude/settings.json`, so a fresh home needs no remembered project approval.
Actual discovery and restrictions still require native observations, and managed
restrictions retain precedence. Controlled permission tests establish neither
native two-session acceptance nor admission.

The bundled Claude Code 2.1.285 Windows x64 candidate remains unadmitted. Its
selected OS release is `10.0.26200`. A successful facility test establishes
process or IPC behavior; it does not establish native client acceptance.

The installed Windows helper creates the client suspended, assigns it to a
kill-on-close Job without breakaway permission, and then resumes it. It owns the
Job, root process and named-pipe server handles. Cleanup queries the Job's actual
active process count and accounts for partial launches. Helper loss or missing
cleanup observations stay unresolved. A Job does not isolate secrets or prevent
every broker-mediated process launch. [Microsoft Job Objects](https://learn.microsoft.com/en-us/windows/win32/procthread/job-objects)

A pipe peer must match its OS-observed PID, held process birth/image identity,
Job membership and the selected exact absolute runtime entry. The selected
executable and runtime files are pinned separately. The relative MCP launch
configuration stays unchanged: the fixture and recorder relaunch their exact
absolute entry once on Windows, and only that child opens evidence. A claimed PID,
token or an unmatched image/entry is insufficient. The WMI command line is
process-controlled metadata: matching it does not independently attest loaded
JavaScript bytes or launch provenance. Another process in the owned Job can
attempt to reproduce the selected launch. These hygiene checks assume a trusted
host account and do not isolate hostile code running as that account.
[Named-pipe peer identity](https://learn.microsoft.com/en-us/windows/win32/api/winbase/nf-winbase-getnamedpipeclientprocessid)

The package contains the reviewed helper source, executable and build record.
Its helper identity includes all three resources. No compiler, download or install
runs on a consumer machine. The build record binds source, compiler and executable
bytes; it makes no reproducible-build claim. Other platforms retain separate
definitions and evidence; see the [Linux candidate](native-linux-verification.md).

Cell protection requires the current user to own every object. Windows derives
the owner of a newly created file or directory from the creator token, separately
from its inherited permissions. An elevated token can default to the
Administrators group even inside a user-owned protected parent. That context
remains unavailable. The verifier refuses the filesystem ownership mismatch.
Run native verification from the standard user context. The facility evidence
covers that context.
[Windows object ownership](https://learn.microsoft.com/en-us/windows/win32/secauthz/owner-of-a-new-object)

## Use a signed-in profile

The `claude-win32-x64-2.1.285-signed-in-profile` candidate uses the pinned,
unmodified Claude Code executable from the standard Windows user context.
Create a fresh directory for verification and run `claude auth login` in that
guest with `CLAUDE_CONFIG_DIR` pointing to it. Choose the Claude subscription
sign-in in the login flow. Claude retains custody of the sign-in and handles
updates to its profile. Keep the regular sign-in and verification profile in
separate directories. [Claude authentication](https://code.claude.com/docs/en/authentication).

Set `$profileRoot` to that absolute path and both numeric variables to the
selected finite totals before starting one check.

```powershell
aih verify-client claude-code --candidate-smoke --signed-in-profile $profileRoot --model claude-opus-5-5 --max-turns $totalTurns --max-estimated-cost-usd $totalEstimatedUsd --json
```

Core asks the pinned client for its authentication status in the selected profile.
If that status exposes usable account and organization metadata, Core matches it
against exact same-session provider observations. Supply an independently
confirmed account UUID and organization ID in `signedInProfile.expected` if
first-party account metadata is unavailable. Use an API control or a JSON
`--host-bindings` file with `signedInProfile: { profileRoot, expected }` for that
form. Choose one form per check. Both sessions must report a valid matching
account UUID and the selected exact model. The receipt omits the profile path,
raw identifiers and client process output.

A passing signed-in result has `profileVerification: passed`, exit 0 and
`security.sandbox.level: hygiene-only`. Its native verdict stays `unverified`.
It proves two fresh account-bound sessions answered the fixed challenge under
the requested model within the existing limits. The check leaves MCP,
instruction-loading and host-secret isolation outside its scope and cleans only
the owned verification processes and temporary files.

## Use a protected verification bundle

The verification host prepares explicit protected locations for the Claude
sign-in and the captured verification bundle. It verifies their filesystem
ownership and permissions and records their directory identities.

Start a fresh Claude sign-in on the machine or guest running the check. Run
`claude auth login` with `CLAUDE_CONFIG_DIR` set to the sign-in directory supplied
by the verification host. On Windows the documented file channel is
`.claude/.credentials.json`. The config-directory override relocates that file.
Authorize the verification attempt separately.
[Claude authentication](https://code.claude.com/docs/en/authentication)

The host captures the OAuth file from that sign-in into `oauth.json`,
validates its closed OAuth shape, computes its byte length and digest, and generates
`identity.json` and `verification-bindings.json`. The protected bundle directory
contains exactly `oauth.json` and `identity.json`. Supply `verification-bindings.json`
to the CLI using `--host-bindings`. The operator supplies the expected account and
organization IDs from an independently trusted source. The host generates the
manifest, hashes the files, and checks permissions and schema validity.

Before each use, the verifier rechecks the provisioned source and stages the
credential once in its owned cell. `CLAUDE_CONFIG_DIR`, home and state paths select
that cell; ambient authentication and credential-bearing host environment values
are excluded. Refreshes remain disposable client state and never overwrite the
provisioned source. No automatic login, refresh, logout or revocation occurs.

## Candidate evidence and its limits

One explicit bounded candidate authorization selects the installed artifact,
exact client/configuration/runtime bytes and verification bindings. The packed
API and CLI must observe initial instructions, MCP discovery and a fixed read-only
query in two fresh sessions without reapplying configuration. Authentication needs
same-session successful API telemetry; a protected credential file alone is not
account proof. After this run's identity binding and exact credential/configuration
staging pass, account and organization telemetry attributes may be absent; every
present value must match the provisioned expectation. Empty, malformed or repeated
identity attributes and contradictory identity on any authenticated bound-session
event invalidate authentication. Optional session diagnostics record
`telemetry-identity` when a qualifying API success carries both matching IDs,
otherwise `provisioning-bound-session`. The latter loses the runtime
wrong-account/refresh cross-check; promotion evidence must record this limitation
and the owner's acceptance. Neither kind is provider-signed attestation. See the
[collector diagnostics contract](native-linux-verification.md) for the shared
counts-only record. Managed policy remains effective, and unobserved policy sources
remain limitations. The non-Linux file observer shares the Linux observer's
managed `env` classification: fixed or telemetry switch keys, matched
case-insensitively, are `restricted`; any other key or a non-object block is
unreadable and makes tool restrictions unavailable; an absent or empty block is
clear. It also shares the Linux observer's top-level classification for every
`managed-settings.json` and `managed-settings.d/*.json` document: a known
restricting key is `restricted`, the allowlisted `theme` scalar is clear only
with a bounded lowercase token value, and any other top-level key is unreadable.
Top-level keys are matched exactly, on Windows as elsewhere, so a case variant
such as `Permissions` is an unrecognised setting and unreadable, never clear.

This Claude candidate has no whole-client isolation mechanism. The documented
sandbox covers shell commands and their children, while built-in file tools, MCP
servers, hooks and other helpers remain outside it. Native Windows shell commands
are unsandboxed. Moving to Linux, macOS or WSL2 does not supply the required
whole-client coverage. HOME redirection, a Job or an isolated test runner therefore
provides hygiene evidence only. [Claude sandboxing](https://code.claude.com/docs/en/sandboxing)

For the protected verification bundle, hygiene evidence stays
`incomplete/unverified` with CLI exit 1. Full acceptance
requires an observed admitted boundary covering the client and helpers,
including synthetic denied-access canaries. Candidate execution never changes
admission automatically, and no cell is admitted by this development artifact.
