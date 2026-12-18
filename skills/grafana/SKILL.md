---
name: grafana
description: Read-only observability on the home K3s cluster through the `grafana` MCP server (mcp-grafana) — Loki logs (Traefik access logs, pod stdout), Prometheus metrics, datasource/dashboard/alert discovery. Use for "is it up / what's in the logs / how many requests / which app is noisy" questions about the homelab stack; no kubectl needed and none available.
---

# Grafana — homelab observability (read-only)

There is no local Prometheus/Loki. Everything goes through **Grafana**
(`https://grafana.int.hampusadamsson.com:9443`, Grafana 13.2.3) as the **Viewer**
service account, either via the `grafana` MCP server or its REST API.

The one rule: **read only.** `mcp-grafana` is started with `--disable-write
--disable-admin`. Do not create/edit dashboards, alerts, silences, annotations,
or service accounts. Changes to the monitoring stack are commits to
`github.com/hampusadamsson/homeserver` (`clusters/home-server/values.yaml`).

## Access

The `grafana` MCP server is declared in `~/.pi/agent/mcp.json` with
`exposure: deferred` — its tools are **not** in the tool list until you load
them:

```
tool_search  "grafana loki prometheus"
```

Then call the `mcp__grafana__*` tools. If `tool_search` fails or the MCP is not
running, query the REST API directly (same Viewer token, read out of
`mcp.json` — never print it):

```bash
TOK=$(python3 -c "import json;print(json.load(open('$HOME/.pi/agent/mcp.json'))['mcpServers']['grafana']['env']['GRAFANA_SERVICE_ACCOUNT_TOKEN'])")
G=https://grafana.int.hampusadamsson.com:9443

# Loki, via Grafana's datasource proxy (uid P8E80F9AEF21F6940)
curl -s -H "Authorization: Bearer $TOK" -G "$G/api/datasources/proxy/uid/P8E80F9AEF21F6940/loki/api/v1/query_range" \
  --data-urlencode 'query={namespace="traefik"} | json | DownstreamStatus >= 400' \
  --data-urlencode 'limit=20'

# Prometheus (uid prometheus), instant query
curl -s -H "Authorization: Bearer $TOK" -G "$G/api/datasources/proxy/uid/prometheus/api/v1/query" \
  --data-urlencode 'query=count by (job) (up)'
```

`$G/api/health` is the cheap "is Grafana alive" probe. Both `*.int` and the
`*.haadpi.duckdns.org` hostnames are LAN-only; the `.int` SAN is the one the
wildcard cert carries.

## Datasources

| Name | Type | UID (always pass this) |
| Loki | loki | `P8E80F9AEF21F6940` |
| Prometheus | prometheus | `prometheus` (default) |
| Alertmanager | alertmanager | `alertmanager` |

Datasource UIDs are stable; re-verify with `list_datasources` or
`GET /api/datasources` if a query 404s.

## Loki — what is in it

Labels: `namespace`, `pod`, `container`, `app`, `job`, `instance`, `node_name`,
`detected_level`, plus `stream`, `service_name`, `filename`.

Namespaces with log streams: `agent-router`, `argocd`, `bifrost`,
`cert-manager`, `golfkompis`, `golfkompis-dev`, `homepage`, `kaxnaswildlife`,
`kube-system`, `monitoring`, `myportfolio`, `syncthing`, `traefik`.
(`playtrader` has Prometheus series but **no** log streams — it is
`replicas: 0`.)

### Traefik access logs (the main source of truth for traffic)

Since 2026-12-17 Traefik emits one JSON line per request to pod stdout in ns
`traefik`. Fields: `ClientHost`, `ClientAddr`, `RequestMethod`, `RequestPath`,
`RequestHost`, `DownstreamStatus`, `OriginStatus`, `Duration` (ns),
`OriginDuration`, `RouterName`, `ServiceName`, `KubernetesServiceName`,
`KubernetesIngressRouteName`, `entryPointName`. `Authorization`/`Cookie`
headers are dropped by design — do not try to read them.

```
{namespace="traefik"} | json
{namespace="traefik"} | json | DownstreamStatus >= 400
{namespace="traefik"} | json | RequestPath=~"/api/.*"
{namespace="traefik"} | json | entryPointName="websecure"
{namespace="traefik"} | json | RouterName="myportfolio"
```

`entryPointName`: `internal` is LAN/9443; `web`/`websecure` are public;
`*-plain` are the node-port alternates (`bifrost-plain`, `mysharedbrain-plain`,
`kb-plain`, `agent-router-plain`).

Other namespaces: raw pod stdout, e.g.
`{namespace="myportfolio"} |= "error"`, `{namespace="argocd"} | json`.

## Prometheus — what is in it

`up` is the 18-target liveness list; always aggregate by job:

```
count by (job) (up)
sum by (job, namespace) (up)
```

Jobs: `traefik-metrics` (Traefik `:9100`, scraped every 30s), `kubelet`,
`coredns`, `apiserver`, `node-exporter`, `kube-state-metrics`,
`kube-prometheus-stack-operator`, `kube-prometheus-stack-prometheus`,
`kube-prometheus-stack-grafana`, `kube-prometheus-stack-alertmanager`,
`monitoring/loki`, `monitoring/loki-canary`, plus the loki cache jobs.

Namespaces with metric series: the 13 Loki ones plus `default`, `mdblogger`,
`mysharedbrain`, `playtrader`, `playtrader-dev`, `sealed-secrets`,
`kube-node-lease`, `kube-public`, `zeroclaw`.

Traefik request metrics: `traefik_entrypoint_requests_total`,
`traefik_service_requests_total`. Service names collide across routes — group
by `exported_service`:

```
sum by (exported_service, method, code) (traefik_service_requests_total)
```

There is **no** `bifrost_*` metric — Bifrost history lives in its own logs
(`{namespace="bifrost"} | json`).

## Gotchas

- **`query_loki_logs` caps at 100 lines** and sets `metadata.resultsTruncated`
  when clipped. Never count lines to answer "how many requests". For counts use
  `query_loki_stats` (label matchers only — a `|~ "error"` pipe returns 400
  `only label matchers are supported`), or hit Loki's `query_range` directly
  with an aggregate like
  `sum(count_over_time({namespace="traefik"}[1h]))`.
- **No alerting is provisioned.** `alerting_rules_read` / the provisioning API
  return **0 rules** (no rule groups). An empty alerts list is the current
  expected state, not a broken query.
- **28 dashboards exist**, all kube-prometheus-stack stock (Kubernetes
  Compute Resources, Node Exporter, Prometheus/Alertmanager/Loki/CoreDNS/etcd
  Overview). `get_dashboard_summary` / `search_dashboards` are for naming
  things; there are no custom app dashboards yet.
- **Loki has no retention configured** (filesystem store, 10Gi PVC). Old
  access-log chunks silently evict when it fills — a "missing" time range on
  old logs can be eviction, not a bug.
- `query_loki_patterns` returns 404: OSS Loki has no `/patterns` endpoint.
- Rows from `query_loki_logs` can omit `line` (blank stdout line, e.g. during
  a pod restart). Check for the key before parsing JSON.
- No `kubectl` in this role (shell policy blocks it). Cluster state comes
  from `argocd app get argocd/<app>` — the read-only wrapper in
  `~/.local/bin/argocd` — which reports Synced/Healthy and the pod list.
  Grafana is often faster for "is the app actually receiving traffic and
  logging errors".
- The admin password `admin:changeme` exists in the homeserver values file;
  **never** use it. The Viewer token is the only credential this skill touches,
  and it stays inside env vars.

## Order of operations for "what's the state of X"

1. `argocd app get argocd/<app>` — Synced/Healthy + pods (cluster view).
2. Loki: `{namespace="<app>"} | json` last 1h — container logs.
3. Prometheus: is the target `up` (`count by (job) (up)`)?
4. Traefik access logs for `<app>`: `{namespace="traefik"} | json |
   RouterName="<app>"` — is it receiving requests, what statuses?
5. If the app is not in Loki/Prometheus namespace lists, it is not running —
   check `replicas:` in its chart values before assuming a monitoring gap.

## Reading the underlying config (not the cluster)

- `github.com/hampusadamsson/homeserver` → `clusters/home-server/values.yaml`:
  the Grafana/Loki/kube-prometheus-stack Helm values (the `grafana:` block at
  ~line 423, `loki:` at ~line 530) and the internal route entries at ~line
  107.
- Vault note `1-wiki/private/projects/observability` — pipeline, datasource
  UIDs and the query surface. Read it through the `mysharedbrain` MCP.

## When in doubt

Say the query you ran and what it returned. Never print a token. Never edit
Grafana — propose a commit to the homeserver repo instead.
