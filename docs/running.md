# Running Novi

How to start Novi, keep it running, and move it to a new version.
[Architecture: Deployment](architecture.md#deployment) describes the two
modes and lists every setting.

- [Try it](#try-it)
- [The first administrator](#the-first-administrator)
- [With PostgreSQL](#with-postgresql)
- [What data sources may reach](#what-data-sources-may-reach)
- [Behind a proxy](#behind-a-proxy)
- [New versions](#new-versions)
- [Backups](#backups)
- [Locked out](#locked-out)
- [On AWS](#on-aws)

## Try it

One container, nothing else to install. Novi keeps everything in the `novi`
volume and comes with a sample data source.

```sh
docker build -f deploy/Dockerfile -t novi .
docker run --name novi -p 3000:3000 -v novi:/data novi
```

From a checkout, without Docker (Node 22.18 or later, pnpm 12):

```sh
pnpm install
pnpm build
pnpm start
```

Either way Novi is at <http://localhost:3000>. This is embedded mode: one
process, with its database in the data directory. It suits a trial or one
small team. For anything people depend on, use
[PostgreSQL](#with-postgresql).

## The first administrator

A new installation prints a setup link in its log:

```json
{"level":"warn","msg":"Novi is not set up yet. Open the setup link to create the first administrator; it works once.","setupUrl":"http://localhost:3000/setup#token=..."}
```

Open it and choose a name, an email, and a password. Until someone does, a
new link is printed at every start, and earlier ones keep working. After
setup, the link is closed for good; more people are added by invitation
from the admin screens.

## With PostgreSQL

`deploy/compose.yaml` runs Novi with PostgreSQL as its application database.

```sh
cp deploy/example.env deploy/.env     # then fill it in
docker compose -f deploy/compose.yaml up -d
docker compose -f deploy/compose.yaml logs novi   # the setup link
```

| In `deploy/.env` | Holds |
| --- | --- |
| `NOVI_SITE_URL` | The address people type, without a path: `https://bi.example.com`. |
| `NOVI_DB_PASSWORD` | The password of Novi's own database. Letters and digits (`openssl rand -hex 24`). |
| `NOVI_SECRET_KEY` | The key that encrypts data source passwords (`openssl rand -base64 32`). Keep a copy somewhere safe. |
| `NOVI_ALLOWED_HOSTS` | Optional: the only hosts data sources may connect to. |
| `NOVI_TRUSTED_PROXIES` | Optional: the proxy in front of Novi. |

- `NOVI_SITE_URL` must be exactly what is in the browser's address bar.
  Novi refuses sign-in and every change from any other origin, so a wrong
  value shows as "sign-in does not work".
- With your own PostgreSQL (15 or later), set `NOVI_DATABASE_URL` and
  `NOVI_SECRET_KEY` on the `novi` container and leave the `db` service out.
  Give Novi a database of its own; it creates its tables at startup.
- Any number of Novi containers may share one database.

## What data sources may reach

The person running the server decides what Novi can open; an administrator
in the app cannot widen it.

| Setting | Effect |
| --- | --- |
| The `files` folder of the data directory (`/data/files` in the image) | SQLite and DuckDB files put here can be added as data sources. |
| `NOVI_FILE_ROOTS` | More folders whose files may be opened, separated by commas. Mount them into the container read-only. |
| `NOVI_ALLOWED_HOSTS` | When set, data sources may connect only to these: host names, `.example.com` for a domain and its subdomains, addresses, and blocks such as `10.0.0.0/8`. When empty, any host. |

Cloud metadata addresses and link-local ranges are never connected to,
whatever is allowed. Give each data source a database user that can only
read.

## Behind a proxy

Novi serves plain HTTP on one port. Put a proxy or load balancer that
terminates TLS in front of it.

- Set `NOVI_SITE_URL` to the public HTTPS address. Cookies are then marked
  `Secure`.
- Set `NOVI_TRUSTED_PROXIES` to the proxy's address or network, so sign-in
  limits count each person's own address and not the proxy's.
- Do not buffer responses under `/api/`: a running question answers as a
  stream, a line at a time. Novi sends a line every few seconds while a
  database works, so an idle timeout of a minute or more is enough.

| Path | Answers |
| --- | --- |
| `/api/v1/health/live` | The process is up. |
| `/api/v1/health/ready` | Novi can serve: its database is reachable and its schema is current. Use this one for load balancers. |

## New versions

1. Back up ([Backups](#backups)).
2. Start the new image in place of the old one. It brings its database up
   to date at startup; when several servers start together, one does it
   and the others wait.

To replace servers one at a time without a pause, apply the changes first
and then roll the servers:

```sh
docker compose -f deploy/compose.yaml build
docker compose -f deploy/compose.yaml run --rm novi migrate
docker compose -f deploy/compose.yaml up -d
```

A server reports ready only when the database is at the version it expects.

## Backups

| Mode | Back up | Restore |
| --- | --- | --- |
| Embedded | Stop Novi, then copy the whole data directory: the database, `secret.key`, and `files`. | Put the copy back and start Novi. |
| PostgreSQL | The database, with PostgreSQL's own tools (`pg_dump`, snapshots), and `NOVI_SECRET_KEY`, kept apart from the dump. | Restore the database and start Novi with the same key. |

The database without its key is not enough: data source passwords and
sign-in provider secrets are encrypted with it and cannot be recovered
otherwise.

## Locked out

When no administrator can sign in, the server's own command writes a link
that sets a new password. It works for an hour.

```sh
# PostgreSQL mode: beside the running server
docker compose -f deploy/compose.yaml exec novi node apps/server/src/main.ts recovery-link you@example.com

# Embedded mode: only one process may use the data directory, so stop Novi first
docker stop novi
docker run --rm -v novi:/data novi recovery-link you@example.com
docker start novi
```

## On AWS

`deploy/aws/novi.yaml` is a CloudFormation template: Novi on ECS Fargate
behind an Application Load Balancer, RDS for PostgreSQL as the application
database, and secrets in Secrets Manager.

| It creates | Notes |
| --- | --- |
| A load balancer with HTTPS, redirecting HTTP | Uses a certificate you already have in ACM. |
| An ECS cluster and service | Servers in private subnets, replaced one at a time, rolled back if a new version does not become ready. |
| An RDS PostgreSQL instance | Encrypted, backed up for 7 days, protected from deletion, reachable only from the servers. |
| Secrets | The database's password and URL. Novi's secret key is yours, made beforehand, so deleting the stack cannot lose it. |
| A migration task | Runs `migrate` and exits. |

It expects a VPC with two public and two private subnets, the private ones
with a way out to pull the image and read secrets.

1. Make the secret key and keep its ARN:

   ```sh
   aws secretsmanager create-secret --name novi/secret-key \
     --secret-string "$(openssl rand -base64 32)"
   ```

2. Build the image with Amazon RDS's certificate authorities added, and
   push it to a registry such as ECR:

   ```sh
   docker build -f deploy/Dockerfile -t novi .
   docker build -f deploy/aws/Dockerfile -t <registry>/novi:<version> deploy/aws
   docker push <registry>/novi:<version>
   ```

3. Create the stack:

   ```sh
   aws cloudformation deploy --stack-name novi \
     --template-file deploy/aws/novi.yaml --capabilities CAPABILITY_IAM \
     --parameter-overrides \
       VpcId=vpc-... PublicSubnets=subnet-a,subnet-b PrivateSubnets=subnet-c,subnet-d \
       TrustedProxies=10.0.0.0/16 SiteHost=bi.example.com \
       CertificateArn=arn:aws:acm:... Image=<registry>/novi:<version> \
       SecretKeyArn=arn:aws:secretsmanager:...
   ```

4. Point the site's DNS name at the stack's `LoadBalancerDnsName` output.
5. Find the setup link in the stack's log group and open it.
6. Let Novi into the databases it should read: allow the stack's
   `ServiceSecurityGroup` in their security groups.

For a new version, push the image and update the stack with the new
`Image`: servers are replaced one at a time, and the first new one brings
the database up to date. To do that as a step of its own instead, update
the stack with only `MigrateImage` set to the new image, run the migration
task, and then set `Image`:

```sh
aws ecs run-task --cluster <Cluster> --launch-type FARGATE \
  --task-definition <MigrateTaskDefinition> \
  --network-configuration "awsvpcConfiguration={subnets=[subnet-c,subnet-d],securityGroups=[<ServiceSecurityGroup>]}"
```

Servers on Fargate have no shared disk: file data sources other than the
sample need a shared file system mounted at the same path on every server.
Treat the template as a starting point and review it against your
account's own rules before relying on it.
