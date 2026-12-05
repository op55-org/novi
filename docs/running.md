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
docker run --name novi -p 127.0.0.1:3000:3000 -v novi:/data novi
```

`-p 127.0.0.1:3000:3000` publishes Novi to this machine only. Without the
address, Docker publishes it on every network the machine is on. To keep
the data in a folder instead of a volume, make the folder writable by user
1000, which is who Novi runs as in the image.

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

- Whoever opens the link first becomes the administrator: until setup is
  done, treat the log as a secret.
- The link is not printed when `NOVI_LOG_LEVEL` is `error`.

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
| `NOVI_PUBLISH` | Where Novi is published: `127.0.0.1:3000` by default, for a proxy on the same machine. |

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
whatever is allowed.

- Give each data source a database user that can only read.
- Set `NOVI_ALLOWED_HOSTS` to the databases people analyze. Left empty, it
  also allows Novi's own application database; never give that database's
  user to a data source.

## Behind a proxy

Novi serves plain HTTP on one port. Put a proxy or load balancer that
terminates TLS in front of it.

- Set `NOVI_SITE_URL` to the public HTTPS address. Cookies are then marked
  `Secure`.
- Set `NOVI_TRUSTED_PROXIES` to the proxy's address, so sign-in limits
  count each person's own address and not the proxy's. Keep it narrow:
  anything at a trusted address can claim to be any address.
- Publish Novi's own port only where the proxy can reach it, so nothing
  goes around the proxy.
- Do not buffer responses under `/api/`: a running question answers as a
  stream, a line at a time. Novi sends a line every few seconds while a
  database works, so an idle timeout of a minute or more is enough.

| Path | Answers |
| --- | --- |
| `/api/v1/health/live` | The process is up. |
| `/api/v1/health/ready` | Novi can serve: its database is reachable and its schema is current. Use this one for load balancers. |

## New versions

A server serves only a database at exactly the version it was built for.
Moving to a new version is therefore a short pause, not a rolling change:
once the database moves ahead, servers of the old version report not ready
until they are replaced.

1. Back up ([Backups](#backups)).
2. Start the new image in place of the old one. It brings its database up
   to date at startup; when several servers start together, one does it
   and the others wait.

```sh
docker compose -f deploy/compose.yaml build
docker compose -f deploy/compose.yaml up -d
```

The server's `migrate` command does the database's part alone and exits,
for setups that want it as a step with its own log and result:

```sh
docker compose -f deploy/compose.yaml run --rm novi migrate
```

**Going back.** An older version does not serve a newer database. To
return to it, restore the backup taken in step 1 and start the old image.

## Backups

| Mode | Back up | Restore |
| --- | --- | --- |
| Embedded | Stop Novi, then copy the whole data directory: the database, `secret.key`, and `files`. | Put the copy back and start Novi. |
| PostgreSQL | The database, with PostgreSQL's own tools (`pg_dump`, snapshots), and `NOVI_SECRET_KEY`, kept apart from the dump. | Restore the database and start Novi with the same key. |

In both modes, also keep:

- **The key, wherever it is.** An embedded installation started with
  `NOVI_SECRET_KEY` set has no `secret.key` file: the key is only in that
  setting. The database without its key is not enough, because data source
  passwords and sign-in provider secrets are encrypted with it.
- **Files used as data sources.** SQLite and DuckDB files in the `files`
  folder (the `files` volume of the compose file) and in `NOVI_FILE_ROOTS`
  are not in the database. Restore them at the same paths.

## Locked out

When no administrator can sign in, the server's own command writes a link
that sets a new password. It works for an hour.

```sh
# PostgreSQL mode: beside the running server
docker compose -f deploy/compose.yaml exec novi node apps/server/src/main.ts recovery-link you@example.com

# Embedded mode: only one process may use the data directory, so stop Novi first
docker stop -t 30 novi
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
| An ECS cluster and service | Servers in private subnets; a new version that does not become ready is rolled back. |
| An RDS PostgreSQL instance | Encrypted, backed up for 7 days, protected from deletion, reachable only from the servers. |
| Secrets | The database's password and URL. Novi's secret key is yours, made beforehand, so deleting the stack cannot lose it. |
| A migration task | Runs `migrate` and exits. |

It expects a VPC with two public subnets, for the load balancer, and two
private ones, for the servers and the database.

- The private subnets need a way out to pull the image and read secrets: a
  NAT gateway, or VPC endpoints for ECR (`ecr.api` and `ecr.dkr`), S3 (a
  gateway endpoint; image layers come from it), Secrets Manager, and
  CloudWatch Logs.
- Keep other machines out of the public subnets. Novi believes the
  forwarding header of anything in them (`TrustedProxies`).

1. Make the secret key and keep its ARN. With a KMS key of your own, pass
   that key's ARN to the stack as `SecretKeyKmsKeyArn`.

   ```sh
   aws secretsmanager create-secret --name novi/secret-key \
     --secret-string "$(openssl rand -base64 32)"
   ```

2. Build the image for the servers' architecture, add Amazon RDS's
   certificate authorities, and push it to a registry such as ECR. The
   stack runs `linux/amd64` unless `CpuArchitecture` is `ARM64`.

   ```sh
   docker build --platform linux/amd64 -f deploy/Dockerfile -t novi .
   docker build --platform linux/amd64 -f deploy/aws/Dockerfile \
     -t <registry>/novi:<version> deploy/aws
   docker push <registry>/novi:<version>
   ```

3. Create the stack. `TrustedProxies` is the public subnets' CIDR blocks.

   ```sh
   aws cloudformation deploy --stack-name novi \
     --template-file deploy/aws/novi.yaml --capabilities CAPABILITY_IAM \
     --parameter-overrides \
       VpcId=vpc-... PublicSubnets=subnet-a,subnet-b PrivateSubnets=subnet-c,subnet-d \
       TrustedProxies=10.0.0.0/24,10.0.1.0/24 SiteHost=bi.example.com \
       CertificateArn=arn:aws:acm:... Image=<registry>/novi:<version> \
       SecretKeyArn=arn:aws:secretsmanager:...
   ```

4. Point the site's DNS name at the stack's `LoadBalancerDnsName` output.
5. Find the setup link in the stack's log group and open it.
6. Let Novi into the databases it should read: allow the stack's
   `ServiceSecurityGroup` in their security groups.

`ServerSize` chooses each server's CPU and memory (`medium`, 1 vCPU with
4 GiB, by default) and `DesiredCount` how many run.

### A new version on AWS

Take a snapshot of the database, push the new image, and update the stack
with the new `Image`. The first new server brings the database up to date;
from then until the new servers are ready, the old ones report not ready
([New versions](#new-versions)).

To bring the database up to date as a step of its own, update the stack
with only `MigrateImage` set to the new image, run the migration task,
check that it ended with exit code 0, and then set `Image`:

```sh
task=$(aws ecs run-task --cluster <Cluster> --launch-type FARGATE \
  --task-definition <MigrateTaskDefinition> \
  --network-configuration "awsvpcConfiguration={subnets=[subnet-c,subnet-d],securityGroups=[<ServiceSecurityGroup>]}" \
  --query "tasks[0].taskArn" --output text)
aws ecs wait tasks-stopped --cluster <Cluster> --tasks "$task"
aws ecs describe-tasks --cluster <Cluster> --tasks "$task" \
  --query "tasks[0].containers[0].exitCode"
```

### Things to know

- **Removing the stack.** The database is protected from deletion, so
  deleting the stack stops there. To remove it, turn the protection off
  first (`aws rds modify-db-instance --no-deletion-protection`); deleting
  the stack then leaves a final snapshot.
- **Changes that replace the database.** Some changes to the database's
  settings make CloudFormation create a new, empty instance. Review the
  change set before applying one that touches it, and restore from a
  snapshot rather than letting it be replaced.
- **Files.** Servers on Fargate have no shared disk: file data sources
  other than the sample need a shared file system mounted at the same path
  on every server.
- Treat the template as a starting point and review it against your
  account's own rules before relying on it.
