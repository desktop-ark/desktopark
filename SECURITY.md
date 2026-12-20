# Security policy

## Reporting a vulnerability

Please **don't open a public issue** for a security problem. Report it privately through GitHub instead: on the repository's **Security** tab, choose **Report a vulnerability** ([direct link](https://github.com/desktop-ark/desktopark/security/advisories/new)). If you can't use GitHub, email service@desktop-ark.com with "Security" in the subject.

Helpful details:

- the component (`web/`, `dmz-relay/`, an agent, a client) and the version or commit
- steps to reproduce, or a proof of concept
- what an attacker gains, and what they need first (a member account, network position, and so on)

## What to expect

- We aim to acknowledge your report within **5 business days** and to share our assessment within **15**.
- We'll agree a fix and disclosure date with you, and publish a GitHub security advisory when the fix ships.
- We'll credit you in the advisory unless you'd rather stay anonymous.

We won't take legal action against good-faith research that respects this policy: stay within your own installation or test accounts, don't access or keep other people's data, don't degrade service for others, and give us reasonable time to fix before disclosing.

## Supported versions

DesktopArk is pre-1.0. Security fixes go into the **latest release** only, so stay current.

## Scope

In scope: everything in this repository that we wrote or modified, including our changes to `FreeRDP/`, `guacamole-server/` and `rdp-bridge/` (listed in [NOTICE](NOTICE)).

Out of scope:

- Bugs in unmodified upstream FreeRDP or Apache Guacamole code. Please report those upstream.
- Issues that need a setup the docs explicitly warn against, such as exposing username/password sign-in to the internet. See the [security checklist](docs/self-hosting.md#security-checklist) and [known limitations](docs/self-hosting.md#known-limitations).
