# Security policy

## Reporting a vulnerability

Report it privately:
[report a vulnerability](https://github.com/op55-org/novi/security/advisories/new),
which is also a button on this repository's **Security** page. Only you and
the maintainers can read the report. Do not open an issue or a pull
request for it, which everyone can read.

Say, as far as you know:

- the commit or image you run, and how: one server or several, behind
  which proxy, with which way of signing in;
- what someone needs to begin with: nothing, a public link, an account and
  its groups, the right to write SQL, an agent's token;
- each step, and what it gives them that they should not have.

Use made-up data. Leave out real rows, passwords, and tokens.

The maintainers answer in the report. A fix is prepared there, in private,
and published together with an advisory, which names you if you wish.

## Which versions get fixes

Novi is before its first release. Fixes go to the `main` branch: run its
latest commit ([New versions](docs/running.md#new-versions)).

## What Novi defends against

[Security](docs/architecture.md#security) lists each risk and its defence. A
way past any of them is a vulnerability: rows, fields, or names shown to
someone the access rules keep them from; text that becomes SQL, script, or
a request to a host the operator did not allow; a stored secret returned or
logged; signing in as someone else.

One stored secret is returned, on purpose: the address of a public link
that works, to administrators, who can copy it again, each time recorded in
Activity
([Public links](docs/architecture.md#public-links)). So whoever takes over
an administrator's account, or holds the database together with its key, has
the addresses of the links that work then. Stopping a link erases its address
and closes it.

Some limits are the operator's to set, and Novi relies on them:

| What | Where it is described |
| --- | --- |
| An account at each database that can only read. Whoever may write SQL on a data source can read all that this account can. | [Connecting data sources](docs/running.md#connecting-data-sources) |
| The hosts data sources may reach | [What data sources may reach](docs/running.md#what-data-sources-may-reach) |
| TLS, and the proxies whose word is taken | [Behind a proxy](docs/running.md#behind-a-proxy) |
| The key that encrypts stored secrets, and its backup | [Backups](docs/running.md#backups) |
