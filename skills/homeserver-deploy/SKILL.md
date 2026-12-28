---
name: homeserver-deploy
description: Add or change a deployment in the home K3s cluster (github.com/hampusadamsson/homeserver, ArgoCD app-of-apps). Encodes the conventions derived from every past deploy — GHCR image built by GitHub Actions with both `sha-<7>` and `latest` on one digest, public package (no pull secret exists), single arch amd64, own PVC + SQLite by default, internal route + Homepage tile, quoted sync wave, no secrets in git. Use when asked to deploy/add/expose an app on the homeserver, or to review whether a chart matches house style.
---

# Deploying an app on the homeserver

Read `/Users/hampus/program/homeserver/AGENTS.md` first — it is the real spec
(895 lines). This skill is the decision layer: what this user has chosen every
time, in what order, and which defaults not to re-litigate.

Cluster facts: single K3s node `server` @ `192.168.1.156`, **amd64 only**, one
cluster, one values file (`clusters/home-server/values.yaml` = whole declared
state). Load the `kubectl` skill for read-only cluster commands and the `github`
skill before any `gh` call.

## Non-negotiables (violating one = the change is wrong)

1. **kubectl is read-only.** Changes are commits to `homeserver`. No `apply`,
   `create`, `edit`, `scale`, `exec`, no `helm install/uninstall`, no
   `kubectl create secret` (the *user* runs those; the chart documents the
   command in a comment).
2. **Commit straight to `main`.** This repo has zero merge commits in 292
   commits and ArgoCD tracks `main`. No feature branch, no PR. State that you
   did it in one line when reporting.
3. **Image is pinned to `sha-<7>`, never a floating tag**, `pullPolicy: Always`.
   After the first CI publish, `scripts/bump_image_tags.py` (nightly, 04:23 UTC)
   owns that `tag:` line — never hand-edit it afterwards.
4. **The GHCR package must be public.** `ghcr-creds` does not exist in this
   cluster; a private package is `ImagePullBackOff` (that is exactly why
   `playtrader` sits at `replicas: 0`). Private *source* repo is fine — only the
   package visibility matters.
5. **State gets a PVC.** Own `ReadWriteOnce` claim, size from `values.storage`.
   No `emptyDir`, no "it'll be fine on restart". `hostPath` only with a comment
   naming who else touches the directory (one user today: `mdblogger`).
6. **Internal unless the user explicitly says public.** No silent exposure, no
   edge auth exists.
7. **Every exposed service gets exactly one Homepage tile.** A route without a
   tile is an unfinished deploy, not a cosmetic gap.
8. **No credential in git.** SealedSecret, `existingSecret`/`secretKeyRef`, or an
   out-of-band secret whose exact `kubectl create secret` command is in a
   comment. **One credential per Secret** — the bifrost virtual key
   (`sk-bf-…`) and the OpenCode key (`oc_sk_…`) are different and mixing them
   caused a silent 401 across every bifrost model.

## Order of operations (the chicken-and-egg that has bitten before)

The image must exist *before* the chart pins it — a chart whose image is missing
fails even in its root init container.

1. App repo: Dockerfile + `.dockerignore` + `.github/workflows/docker.yml`,
   health endpoint if missing (`kb` gained `/api/health` for this reason).
2. Push → CI publishes `ghcr.io/hampusadamsson/<app>:sha-<7>` **and** `latest`
   on the *same digest* → confirm anonymous pull works.
3. Verify visibility: `curl -s "https://ghcr.io/token?scope=repository:hampusadamsson/<app>:pull&service=ghcr.io"`
   → `200` means public (`401` = private, stop and fix).
4. `homeserver`: `charts/<app>/` + `applications` entry + route + Homepage tile
   + AGENTS.md/README count updates.
5. `helm template` both charts locally, commit to `main`, push.
6. Read-only verify: `argocd app get argocd/<app>`, `kubectl -n <ns> get pods`,
   then `curl` the route.

## Image build preferences

| Choice | Value |
| Registry | `ghcr.io/hampusadamsson/<app>` — in `imagePolicy.allowedRegistries` already. A new registry is a separate reviewed change |
| Tags | `sha-<7>` (immutable, required) + `latest` (channel, main only) on one digest |
| Platforms | `linux/amd64` only. No QEMU, no arm64 (no arm node) |
| PR builds | build, do **not** push; smoke-test the image in the runner (kb pattern) |
| Auth | `permissions: {contents: read, packages: write}`, `secrets.GITHUB_TOKEN` |
| Cache | `cache-from: type=gha,cache-to: type=gha,mode=max` |
| Actions | pinned to commit SHA with a version comment in `homeserver`'s own workflow; semver in app repos (`@v7`) |

Two accepted shapes — both satisfy "immutable tag shares the digest with the
channel tag":

- **metadata-action** (`pi`): `type=sha,prefix=sha-` + `type=raw,value=latest,enable={{is_default_branch}}`, then one `build-push-action`.
- **build-by-digest → merge** (`kb`, `uipi`, `mysharedbrain`): `prepare` computes
  `image` (lowercase) + `sha_tag`; build job pushes by digest and uploads it;
  `merge` job runs `docker buildx imagetools create -t $IMAGE:$SHA_TAG -t $IMAGE:latest $IMAGE@sha256:…`.

Publishing only a channel tag (`main`, `dev`) with no `sha-*` sibling breaks the
bumper and the app never rolls out — `mdblogger` and `golfkompis-dev` are the
live examples of that mistake. Dev builds need their own `sha-*` too.

If CI must bake another repo (agent config, etc.), pin it to a resolved commit
SHA in `prepare` and pass it as a build arg (uipi's `PI_CONFIG_REF`), or hold the
ref in a `.pi-config-ref` file as the rebuild trigger.

## Chart shape

```
charts/<app>/
|-- Chart.yaml          apiVersion v2, type: application, version: 0.1.0
|-- values.yaml         flat: image / app / storage / resources
`-- templates/
    |-- deployment.yaml  replicas 1, port named `http`, requests+limits, probes
    |-- service.yaml     ClusterIP, port -> targetPort: http
    |-- pvc.yaml         own state only
    |-- configmap.yaml   only for file-configured apps
    `-- ingressroute.yaml only if the route ships with the app (rare)
```

`values.yaml` baseline:

```yaml
image:
  repository: ghcr.io/hampusadamsson/<app>
  tag: sha-<7>            # bumper owns this line after the first publish
  pullPolicy: Always
app:
  host: <app>.int.hampusadamsson.com   # documentation only when the route is central
  port: 8000
storage:                  # only when the app owns a PVC
  size: 1Gi
  accessMode: ReadWriteOnce
resources:
  requests: { memory: 128Mi, cpu: 50m }
  limits:   { memory: 512Mi, cpu: 500m }
```

Sizing precedent: small web app `50m/128Mi -> 500m/512Mi`; agent runtime
(`pi`, `uipi`, `openhands`) `250m/512Mi -> 1/2Gi`; storage 50Mi for a markdown
board, 1Gi typical, 5–10Gi for agent homes/models.

Deployment rules: `replicas: 1` (0 only with a comment saying why), named
container port `http`, `livenessProbe` + `readinessProbe` on the app's real
health path, both `requests` and `limits`, service `ClusterIP` only (Traefik owns
the edge).

## State: the actual preferences

- **Own PVC per chart, `ReadWriteOnce`, local-path.** That is the default for
  anything that writes.
- **SQLite on the PVC is the database.** `golfkompis`, `myportfolio`, `zeroclaw`,
  `bifrost`, `openhands`, `kb` all do this. There is no Postgres in the cluster
  and no managed DB. Backup = copy the file; restore = replace it while scaled
  to 0.
- **SQLite ⇒ single writer ⇒ `strategy: Recreate`, `replicas: 1`, never an HPA,
  never scale out.** Comment it in the chart (`kb`, `zeroclaw`, `uipi`).
- **Shared vault data** (Obsidian notes) lives on `syncthing-data`, owned by the
  `syncthing` app. Consumers **must live in namespace `syncthing`** (PVC is
  namespace-scoped) and mount via `existingPvc` + `subPath`
  `Sync/obsidian/work`; books use `Sync/obsidian/writing/<book>`. Their
  `templates/pvc.yaml` is a comment-only stub. Never create a second claim over
  the vault. An app that moves to its own namespace loses the vault mount —
  grant it via the vault's own MCP/API instead of a cross-namespace PVC.
- **`readOnly: false` on the vault is a real write path into the notes.** Grant
  it only when editing the vault is the app's job (pi, mysharedbrain,
  openhands) and say so in a comment.
- **Permissions:** prefer the `kb` pattern — app runs as its own uid with a root
  init container doing `chown -R <uid>:<uid> /data`. Use `runAsUser: 0` only for
  vault writers, and **never add pod-level `fsGroup` on shared volumes**: on a
  hostPath-backed local-path provisioner it silently does nothing, and on the
  vault it would `chgrp` the notes.
- **Config-file apps:** ConfigMap + `subPath` mount at the exact path the binary
  reads, plus a `checksum/config` pod annotation (or `restartedAt`) so a config
  edit actually rolls the pod — a subPath mount is never updated in place and
  ArgoCD does not roll for a ConfigMap-only change. Consequence to state loudly:
  in-UI settings writes to that file cannot persist (`kb` Settings → Config).
  If the app *rewrites* its config at runtime, seed it from the image with a
  no-clobber `cp -a -n` init container instead (uipi, zeroclaw).

## Exposure: the three route shapes

Default host `<app>.int.hampusadamsson.com`, entrypoint `internal` (port 9443), LAN
allowlist attached automatically by the root chart.

| Shape | How | Use when |
| Internal TLS | central `ingressRoutes:` entry, `issuerName` omitted → `selfsigned` | default |
| Internal TLS, trusted | `issuerName: internal-ca` | a client/agent must verify the cert (`mysharedbrain`) |
| Plain HTTP by node IP | `<app>-plain`, `skipCert: true`, own `entryPoints` on node port 8085+ (8081–8084 taken), `middlewares: [{name: internal-lan-only}]` | an agent/CLI that cannot use the private CA |
| Public | `entryPoints: [websecure]`, `issuerName: letsencrypt-prod`, host `<app>.hampusadamsson.com` | **only** on explicit user approval |

- **Prefer the central `ingressRoutes:` list** (18 of 26 routes). It keeps
  `charts/` reusable and puts every exposure decision in one file. Only 8 apps
  declare their own `ingressroute.yaml`.
- **Exactly one owner.** A route present in both places means two Applications
  fight over the same Certificate/IngressRoute (`kaxnaswildlife` was that bug).
- **Every object gets the automatic allowlist on `internal`.** `skipInternalAllowList`
  opts out and needs justification; a `-plain` route is *not* `internal`, so it
  must list `internal-lan-only` explicitly.
- **Public exposure means anonymous internet access** — nothing authenticates at
  the edge. Update the "Currently public" list in AGENTS.md in the same commit.
- Public certs only work for `hampusadamsson.com` (Cloudflare DNS-01 solver). A
  new public domain needs a new `ClusterIssuer` solver, not just a route.
- Un-expose by deleting the route. Never scale to 0 and never delete the PVC —
  the data must survive.

## Homepage tile (mandatory)

Lives in the `homepage` app's inline `values.config.services` in the same file.
Internal hrefs get `:9443`; public hrefs do not. `description` required, one
line, lowercase, no trailing period. Icons: bare `name.svg` → dashboard-icons,
`sh-` → selfh.st, `mdi-` → Material Design Icons — **a wrong filename renders a
silent blank tile**, so verify each with `curl -sfLo /dev/null <cdn-url>`; for a
self-built app with no logo use a representative `mdi-`. A new group must also be
added to `config.settingsString`'s `layout:` block. `-plain` routes reuse the
tile of the service they expose (no second tile).

## Wiring in `clusters/home-server/values.yaml`

```yaml
applications:
  - name: <app>
    namespace: <app>                # or `syncthing` if it reads the vault
    sourceType: git
    repoURL: git@github.com:hampusadamsson/homeserver.git   # SSH, not https
    path: charts/<app>
    targetRevision: main
    syncWave: "21"                  # quoted string; next free >= 21
```

- `syncWave` **must be quoted**; an unquoted number breaks the annotation.
- Never add `CreateNamespace=true` — `apps/templates/namespaces.yaml` (wave -2)
  owns namespaces, derived from the application list.
- Take the next free wave (currently 21) unless there is a real ordering reason;
  never renumber existing waves.
- Upstream chart instead: `chart:` + helm `repoURL` + `targetRevision: <semver
  range>` + inline `values:` — no directory in `charts/`.

## Verify before pushing (zero cluster contact)

```bash
cd ~/program/homeserver
helm template root apps -f clusters/home-server/values.yaml   # must render
helm template <app> charts/<app> --namespace <app>            # must render
```

Smell tests after a change (numbers drift — recompute, do not trust the docs):

```bash
helm template root apps -f clusters/home-server/values.yaml | grep -c 'kind: Application'   # 25 before you, +1 after
sed -n '/^ingressRoutes:/,/^imagePolicy:/p' clusters/home-server/values.yaml | grep -c '^  - name:'
ls charts/*/templates/ingressroute.yaml | wc -l
grep -c 'href: https://' clusters/home-server/values.yaml
```

Then commit + push to `main` (message style: `feat(<app>): …`,
`fix(<app>): …`, `chore(images): bump <app>`), and verify read-only:
`argocd app get argocd/<app>`, `kubectl -n <app> get pods,pvc`, then `curl` the
route (plain routes: `http://192.168.1.156:80xx`; internal:
`https://<app>.int.hampusadamsson.com:9443`).

## Assumptions to confirm before building, not after

Ask only what changes the shape — one batch of options, each with a
recommendation:

1. **Public or internal?** Default internal; public needs a yes.
2. **Vault access?** Own PVC (default) vs `syncthing-data` subPath, and read-write
   vs read-only. Read-write is a write path into personal notes.
3. **Where does state live?** Assume SQLite/embedded file on the PVC. Say so if
   the app wants Postgres/external services — that is a new decision.
4. **Which credential, from where?** Reuse an existing Secret (`pi`,
   `bifrost-api-key`) if the identity is the same; otherwise name the Secret and
   leave the `kubectl create secret` command in the chart for the user.
5. **Does the image exist yet?** If not, the app repo + CI comes first (see order
   of operations).
6. **Port and node port** — never reuse 8081–8084 or an existing service port.

Do not ask about: namespace-per-app, internal host naming, chart layout, sync
wave, PVC vs emptyDir, Homepage tile, image registry. Those are settled.

## Known traps (all observed, all cost a deploy)

- Committing `charts/` untracked or unpushed: ArgoCD syncs `main` only, so the
  deploy silently does not exist (`kb`, `zeroclaw` both hit this).
- Pinning a tag whose image is not published yet → `ImagePullBackOff`, and the
  root init container uses the same image so nothing starts at all.
- `imagePullPolicy: Always` + non-existent package: no cached fallback.
- A floating tag reports `Synced` forever and never rolls out — the pin is the
  whole rollout mechanism.
- two owners of one Certificate/IngressRoute; a `<name>-tls` naming mismatch
  (`golfkompis-dev`); cross-namespace Middleware references (Traefik rejects
  them, the root chart replicates per namespace).
- pod-level `fsGroup` on local-path/vault — silent no-op or chgrp of the notes.
- Editing a ConfigMap `subPath` file expecting the pod to pick it up.
- Adding a Secret value because it "looks like a dev value" — still a credential.
- Running `argocd app sync --local` / `--file`: pushes an unreviewed working tree
  into the cluster. `argocd app sync <app>` (committed revision) is fine.
