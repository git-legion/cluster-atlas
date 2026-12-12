# Cluster Atlas

A local Kubernetes explorer, deployment UI and command console. One Docker container serves the browser UI. Browsing the map is read-only. **Deploy**, **Cluster Copilot → Run with agent**, the **Playground** kubectl console and Pod exec can make changes using your Kubernetes identity. Atlas installs no agent, CRD, or database in your cluster.

[Installation](#installation) · [Connect a cluster](#use-your-own-cluster) · [Configuration](#configuration) · [Troubleshooting](#troubleshooting) · [Cluster Copilot](#cluster-copilot) · [Development](#verify-or-develop)

## Installation

1. **Install Docker with Compose.** On Windows or macOS, install and start [Docker Desktop](https://docs.docker.com/desktop/). On Windows, use Linux containers. On Linux, use Docker Desktop or [Docker Engine](https://docs.docker.com/engine/install/) with the [Compose plugin](https://docs.docker.com/compose/install/linux/). Check both `docker version` (it should show a **Server** section) and `docker compose version`. The Docker installation of Atlas does not require Go, Node.js, host `kubectl`, or an AI key.
2. **Get the source.** On the GitHub repository page, choose **Code → Download ZIP** and extract it, or copy its HTTPS clone URL and use Git. Replace `YOUR-ACCOUNT/YOUR-REPOSITORY` below with the actual owner and repository:

   ```sh
   git clone https://github.com/YOUR-ACCOUNT/YOUR-REPOSITORY.git cluster-atlas
   cd cluster-atlas
   ```

3. **Start in demo mode.** From the directory containing [compose.yaml](compose.yaml), run the following in PowerShell or a terminal. The first build needs internet access to download images and dependencies.

   ```sh
   docker compose up --build -d --wait atlas
   docker compose ps atlas
   ```

4. **Open [Cluster Atlas](http://localhost:8080).** The container should show `healthy`, and [the health endpoint](http://localhost:8080/healthz) should return `ok`. On **Home**, the **Demo context** opens the simulated `storefront` namespace. Try **Resource map** or **Monitor** before connecting a cluster. Demo mode does not mount host credentials.

## Use your own cluster

**Standard kubeconfig:** Atlas looks for `config` in `%USERPROFILE%\.kube` (Windows) or `~/.kube` (macOS/Linux). The host directory must already exist. If you have host `kubectl`, `kubectl config get-contexts` shows the names you should expect in Atlas; it does not change your current context.

From the repository root, run:

```sh
docker compose -f compose.yaml -f compose.kube.yaml up --build -d --wait atlas
```

The [overlay](compose.kube.yaml) mounts the directory **read-only** at `/kube`. Open the **Kubernetes context** selector in the top banner, choose your context instead of **Demo context**, then choose a namespace on **Home**. Atlas uses the selected context’s existing Kubernetes permissions; it does not change `current-context`. For a restricted account, use **Enter a name** on Home if namespace listing is unavailable.

**Other kubeconfig locations:**
- **One directory:** Set `ATLAS_KUBE_DIR` to the absolute host directory and `ATLAS_KUBE_FILE` to the primary filename in [Configuration](#configuration). Atlas also discovers trusted kubeconfigs such as `production.yaml` directly in that directory. The picker refreshes every 10 seconds while visible and on focus. On name collisions the primary file wins, then `config`, then other files in filename order. Malformed extras, symlinks, and non-kubeconfig YAML are skipped.
- **A `KUBECONFIG` list across directories:** Install Node.js 22+ on the host and run `node scripts/start-with-kubeconfig.mjs` **from the same shell** where you use those configs. The [launcher](scripts/start-with-kubeconfig.mjs) starts Atlas with the files mounted in list order. Windows PowerShell example: `$env:KUBECONFIG='C:\clusters\east.yaml;C:\clusters\west.yaml'`. Bash/zsh example: `export KUBECONFIG="$HOME/clusters/east.yaml:$HOME/clusters/west.yaml"`. Rerun the launcher after changing the list or replacing an individually mounted external file. Ordinary additions and replacements inside the directory mount are picked up automatically.
- **Certificates and login helpers:** Embedded credentials and relative paths inside the mounted directory work. For external configs, the launcher can use host `kubectl` to mount referenced sibling certificate, key and token files. Host-absolute paths and login caches are not translated. A kubeconfig `exec` helper runs **inside** the container: if your provider requires `aws`, `gke-gcloud-auth-plugin`, or `kubelogin`, use an image with that helper and its credential configuration. Mount only trusted configs.

## Configuration

No `.env` file is required. To override defaults, create a plain-text file named `.env` **next to `compose.yaml`**. For example, to serve the UI at [localhost:8090](http://localhost:8090) and reconcile the inventory every 15 seconds:

```dotenv
ATLAS_PORT=8090
ATLAS_REFRESH_INTERVAL=15s
```

- **Browser port:** `ATLAS_PORT` defaults to `8080`. The published address stays on `127.0.0.1`; Atlas is a local, single-user dashboard.
- **Inventory refresh:** `ATLAS_REFRESH_INTERVAL` defaults to `30s` and accepts `5s` to `1h`. This is separate from the 5- or 10-second chart interval in Monitor.
- **Kubeconfig mount:** With the overlay, for example, set `ATLAS_KUBE_DIR=C:/clusters` and `ATLAS_KUBE_FILE=dev.yaml` on Windows. On Linux/macOS, use an absolute host directory such as `/home/alex/clusters`. Keep kubeconfigs, private keys and machine-specific `.env` files out of your GitHub repository.
- **Optional AI:** Open **Operate → Cluster Copilot → Configuration**, choose a provider and model, check the destination, and enter its key there—not in `.env`. **Local Ollama** needs an installed model and no key. For self-hosted endpoints, `ATLAS_OLLAMA_LOCAL_BASE_URL` defaults to `http://host.docker.internal:11434/api` and `ATLAS_LITELLM_BASE_URL` to `http://host.docker.internal:4000/v1`. See [Cluster Copilot](#cluster-copilot) for all providers and model settings.

**Apply changes:** Rerun the same `up` command (or kubeconfig launcher) you used to start Atlas. `docker compose restart` alone does not apply changed environment settings or mounts. To update after pulling new source, rerun with `--build` as shown above.

**Stop or remove:** From the same repository directory, `docker compose stop atlas` stops the app. To remove the container and Compose network, use `docker compose down` for demo or `docker compose -f compose.yaml -f compose.kube.yaml down` for the standard cluster setup. Neither command deletes Kubernetes resources.

## Troubleshooting

- **The UI won’t open:** Check `docker compose ps atlas` and `docker compose logs --tail=80 atlas`. If the port is already in use, change `ATLAS_PORT`, rerun the startup command, and open the new port.
- **Only Demo appears:** Confirm you started with the kubeconfig overlay or launcher, that the configured host directory exists, and that the container user can read the files. On Linux with owner-only permissions, run `ATLAS_UID=$(id -u) ATLAS_GID=$(id -g) docker compose -f compose.yaml -f compose.kube.yaml up -d --wait atlas` rather than making credentials world-readable.
- **A context appears but cannot connect:** The Kubernetes API endpoint must be reachable **from the container**. For local API addresses such as `https://127.0.0.1:6443`, the overlay routes via `host.docker.internal` while preserving the original TLS name and CA. Set `ATLAS_HOST_LOOPBACK=0` to disable that mapping. For remote clusters, check VPN access and any required login helper. A `Forbidden` response instead means the API was reached; check permissions for that resource and namespace.
- **Inventory works but CPU or memory is missing:** Check whether the cluster serves `metrics.k8s.io` and whether the selected identity may read Pod metrics. Missing readings are shown as gaps, not zeros. See [the workspace guide](#workspace-guide) for coverage and fallback details.

## Workspace guide

**Start on Home:** the demo opens on `storefront`. For a live cluster, choose a context and a **Namespace**, or use **Enter a name** if namespace listing is restricted. Home shows Pod readiness, scheduling by node and reported restarts. Under **Workload monitor**, choose any visible Pod or Deployment for CPU, memory, events and log activity at 5- or 10-second intervals. Select a **Container source** and use **Read & follow logs** or connect the **Terminal**. Deployments use containers from their verified member Pods. Opening Home never opens a shell or starts reading container logs.

**Compare all Pods:** select **Home → Monitoring view → All Pods · graphs & logs**. The two overview charts plot CPU and memory on shared scales across Pods. Open the color legend to highlight a Pod. Each matching card has its own CPU/memory history and live container log window. Filtering or paging through the cards does not filter the overview. Metrics refresh in a namespace batch every 5 or 10 seconds; only the cards on the current page follow logs. Choose a container or pause an individual tail, or use **Pause updates** for the whole board. **Single workload** returns to the detailed monitor and terminal.

Namespace metrics need `list` on Pods and `list` on `pods.metrics.k8s.io` (or the existing permitted kubelet fallback when Metrics Server is unavailable). Per-card logs need `get` on the Pod and `pods/log`. Check the **measured** count for coverage: each namespace poll inspects up to 2,000 records per list; the kubelet fallback covers up to eight assigned nodes. Partial results are flagged. A missing measurement is shown as a gap, not zero; denied log reads do not stop the charts.

The top navigation stays pinned while you scroll. It groups **Observe** (Home, Monitor, Live logs), **Explore** (Resource map, Wiring, Inventory), and **Operate** (Playground, Deploy, Cluster Copilot). **Browse resources** opens Inventory in the same namespace and category. Inventory has separate categories for workload, networking, configuration, storage, access, events/metrics, platform, and extension/other kinds. Use **All categories** to return to the full list. Views also have direct URLs such as `/?view=map` and `/?view=deploy`.

**Observe → Live logs** (`/?view=logs`) starts tailing automatically. It initially covers all visible namespaces of the selected cluster, independently of Home’s namespace. Choose **Combined** for a timeline, **Grouped** for separate color-coded feeds, or **Log category** to isolate one source type. Pod entries are actual container output, attributed to a Deployment or other controller when its owner chain is visible. Services and network objects don’t emit container logs: their entries are timestamped Kubernetes Events (reason, subject and occurrence count), not access logs or network traffic. Controller Pods’ own stdout appears with the Pod streams.

Use **Resource** to isolate one Pod, Deployment, Service, or network object. For a Deployment this includes member Pod output; for a Service it includes output from Pods referenced by its published endpoints, not guesses based on matching labels.

The console rotates through eligible containers (six per round, three concurrent reads, four seconds between rounds); it retains up to 400 Pod lines and 150 Events, not a durable or lossless cluster log archive. Coverage shows partial access, failures and possible gaps. **Pause logs** stops reads; **Follow latest** controls scrolling only. Background tabs suspend log reads. Collection needs `list` on Pods and Events and `get` on Pods and `pods/log`; namespace scope can work with narrower permissions.

**Try a trace:** open Inventory, choose the `storefront` namespace, filter to `Service`, and select `catalog`. Choose **Focus connections**. Inspect the EndpointSlice and follow the two Pod targets: one is ready and one is not. Selecting an edge explains exactly which API field produced it. A Service selector match does not, by itself, mean a Pod receives requests.

**Try a namespace:** in **Resource map → Namespace maps**, open `storefront`. Its map shows only that namespace's resources, plus its Namespace object if your identity can read it. Large namespaces have map pages; owner chains are kept together where possible. **Switch** changes namespaces, and **All namespaces** returns to the cluster overview.

**Try the monitor:** click **Monitor namespace**, or select a Pod, Service, or network resource and choose **Open in monitor**. Expand a Pod to see readiness, restarts, container logs (current or previous), and CPU/memory samples when Metrics Server is available. Expand a Service to see ports and EndpointSlice readiness. The **Network** tab shows declared routes, policies and endpoint addresses, not measured traffic.

**Live charts:** in **Monitor → Pods** or **Deployments**, choose a workload and **Open live charts**. Pick a **5-second** or **10-second** refresh, pause, or inspect a point with the pointer or arrow keys. CPU is millicores (1,000 mCPU = one core); RAM is working-set usage. Deployment totals include only confirmed, measured Pods in the Deployment → ReplicaSet → Pod ownership chain. Coverage is shown beside the sample timestamp. Select a **Log source** to follow a container and chart newly observed log lines alongside Normal and Warning event occurrences. These are counts between polls, not per-second rates; a bounded tail can miss lines on busy containers.

The monitor collects history while open, not before. The first event/log poll sets a baseline. Duplicate metric timestamps do not create new points, and missing measurements are gaps, not zeros. The primary metrics source is `metrics.k8s.io`; if it returns 404 or 503, Atlas can use the assigned nodes’ kubelet CPU/memory summaries when the current identity already has access. It never grants `nodes/proxy`, retries a metrics permission denial through the proxy, or installs cluster components. Live monitoring needs `get` on the chosen workload, `list` on its Events, and for Deployments `list` on ReplicaSets and Pods. Metrics Server additionally requires `get` (Pod) or `list` (Deployment) on `pods.metrics.k8s.io`; charting logs uses `get pods/log`. Unavailable sources are reported independently. Demo readings, events and logs are simulated.

For browser access, expand a Service and open a **Published URL** when shown. This includes observed Ingress rules pointing at that Service, even for a ClusterIP. Hostless routes use the Ingress's published address. These links open from your browser, so the address must be reachable from your machine. **Response preview** works through the Kubernetes API instead: it reads `/` on a declared Pod or Service TCP port using HTTP or HTTPS and shows the body as plain text. It does not open a shell or set up a port-forward. Logs and previews run only on request, and the demo labels simulated reads. Live log reads require `get` on `pods/log`; live previews require `get` on the Pod or Service and its `pods/proxy` or `services/proxy` subresource. A policy denial is shown as an error.

**Zoom shortcuts:** focus the ownership graph, then use `+` / `-` to zoom, `1` for 100%, `F` to fit all, `S` to frame the selection and its neighbors, or the arrow keys to pan. Wheel zoom stays anchored to the pointer. The camera also stays in place during live updates.

## Deploy workloads and watch placement

1. Select the Kubernetes context in the top bar and open **Deploy**. To try the whole flow without creating anything in Kubernetes, leave **Demo context** selected.
2. Drop `.yaml` / `.yml` files, choose **Browse files**, paste YAML, or load an example. Under **Use YAML namespaces**, each document’s `metadata.namespace` takes precedence. The workspace namespace is only a fallback for documents that omit it; you may change that fallback. For example, `employee-app/frontend` stays in `employee-app` even when browsing `default`. Choose **Restrict to one namespace** only if you want mismatches to block the batch. Review the resolved destinations and click **Deploy workloads** (or **Simulate deployment** in demo). Live namespaces must already exist.
3. **Follow a workload** opens the accepted object by UID and polls every three seconds while visible. Track a created object or choose a workload already visible in inventory. The graph shows the context, namespace, controller ownership, each Pod's state, and its actual assigned node. Node region and zone appear when the inventory exposes those labels. An unscheduled Pod has no node yet. Choose a Pod and container, then **Read logs** or **Follow logs** beside the rollout events.

Uploads support `v1/Pod`, `apps/v1/Deployment`, `apps/v1/StatefulSet`, and `v1/Service`, including `---`-separated documents (16 resources and 256 KiB per batch). A Deployment and its Service can have the same namespace and name. Review both rows, then choose **Deploy resources**. Track the Deployment’s Pods under **Follow a workload**; inspect a live Service and its endpoints under **Monitor → Services**.

This is **create**, not `kubectl apply`. An existing resource is not overwritten. If a batch mixes new and existing resources, choose **Skip resources already visible in inventory** to create only the remainder. The inventory may be partial or change; Kubernetes still rejects conflicts. Requests run in document order and stop on the first failure. Earlier successful creates remain. Secrets, storage classes, images and other dependencies not in the supported kinds must be provided separately.

Live operations honor Kubernetes RBAC and admission. Creating a Service uses `create` on `services` in its target namespace, separately from workload permissions. To watch, the current identity needs `get` on the tracked object, `list` on owned Pods and (for Deployments) ReplicaSets, and `list` on Events. Reading pinned container logs uses `get` on Pods and `pods/log`. You can still create when list access is restricted; missing observation permissions appear in the tracker. Demo rollouts are simulations in the browser, not resources in the shared demo inventory. Recent workload identities are kept in this tab's session; the uploaded YAML and log text are not saved there.

## Cluster Copilot

Open **Operate → Cluster Copilot** (`/?view=ai`) and select your cluster and namespace. In **Configuration**, choose a **Provider** and **Model ID**, check the destination, enter the provider’s key if required, and click **Enable Cluster Copilot**. This opens **Chat**. Select a resource to focus on its neighborhood, or leave **All resources in scope** selected. Try “Why is this Deployment not ready?” or “Draft a Deployment and matching Service for this namespace.”

Scroll inside the transcript to read older replies; the resource selector and message box stay in place. Use **New chat** for a blank thread and **Conversation** to reopen an earlier one. Both messages and drafts survive switching to Home, Monitor, Deploy, or another workspace and back. Threads are kept in this tab's memory and grouped by context, namespace, resource focus and model. A removed focused resource leaves a read-only archive with its action receipts. Reloading, disconnecting, or changing provider clears the history.

Replies use formatted headings, emphasis, lists and literal code/YAML across providers. **Enter** sends; **Shift+Enter** adds a line. Tap **Voice typing** once, dictate across pauses, then tap **Stop voice typing**. Dictation never sends a message. Sending or leaving the active chat stops its microphone. Browser speech services may process audio outside your machine even when the chat model runs locally.

- **OpenAI, Anthropic, Google Gemini:** use the vendor’s API key and a model available to your API project. For Gemini use the bare model ID, without `models/`.
- **Ollama Cloud:** use an Ollama API key and a cloud model ID. Atlas calls `https://ollama.com/api` directly; you don’t need Ollama installed locally.
- **Local Ollama:** run Ollama and choose a model already installed (`ollama list`). No key is required. Compose targets `http://host.docker.internal:11434/api`; Ollama must accept connections from the Atlas container. To keep inference local use a downloaded model, not an Ollama cloud model.
- **OpenRouter:** use an OpenRouter API key and its model slug, for example `openai/gpt-4.1-mini`. OpenRouter routes the request according to your account and model settings.
- **LiteLLM:** use your proxy/virtual key and an exact model alias configured on that proxy. Compose defaults to `http://host.docker.internal:4000/v1`. To use another gateway, set `ATLAS_LITELLM_BASE_URL` in the project’s `.env` to its API prefix, for example `https://llm.example.com/v1` (not the full `/chat/completions` endpoint). Recreate Atlas using the same Compose files you started it with.

Only **Send** can contact the selected AI provider, including when using the demo. Provider charges and gateway routing policies may apply. A provider request carries up to nine recent messages and a summary from Atlas’s current, RBAC-limited snapshot: resource names, kinds, statuses, relationships, and select diagnostic facts such as restarts, replica counts and event reason codes. The summary is capped at 16 KiB and identifies sampling and incomplete inventory. It excludes logs, raw manifests, Secret values, and kubeconfig; anything you type in chat may be sent. Keys stay in tab memory between views and authenticate only the selected destination. Switching providers, reloading, or **Disable & forget key** clears the key.

**Create, modify, or delete from Chat:** try “Delete a pod named nginx-pod from default namespace,” “Create a ConfigMap named web-settings in default with LOG_LEVEL set to info,” or “Scale Deployment web to 3 replicas in default.” Atlas shows the target and manual `kubectl` command; create and patch cards also show the exact JSON file to download. Nothing changes on Send. Use **Run with agent** to submit that one reviewed change under your selected Kubernetes identity. **Simulate with agent** in Demo does not contact Kubernetes or mutate its fixture. For a demo deletion, use `catalog-69d7dc8b7b-8nt2f` in `storefront`.

Exact named Pod deletions can be prepared locally without model inference. Other changes need a complete structured proposal from your model; ordinary shell or YAML snippets are never executed. Live support follows Kubernetes API discovery for named top-level resources, including custom resources. Create never overwrites; modify uses JSON merge patch; delete and patch require a metadata read and reject objects changed or replaced since review. Plans expire after five minutes and are single-use. The action result stays in the conversation. **Review in Deploy** remains available for editable YAML drafts and does not apply the manifest.

Model IDs are editable in the browser. To change the suggested model, set `ATLAS_OPENAI_MODEL`, `ATLAS_ANTHROPIC_MODEL`, `ATLAS_GEMINI_MODEL`, `ATLAS_OLLAMA_CLOUD_MODEL`, `ATLAS_OLLAMA_LOCAL_MODEL`, `ATLAS_OPENROUTER_MODEL`, or `ATLAS_LITELLM_MODEL` and recreate Atlas. To change the local Ollama destination, set `ATLAS_OLLAMA_LOCAL_BASE_URL` to its API prefix including `/api`. When running Atlas **outside** Docker, the Ollama and LiteLLM defaults use `127.0.0.1`. No provider is contacted during startup or needed to use the rest of the app.

## Playground

Open **Playground**, select your live context and namespace, type a command, and press **Run**. For example, `kubectl run nginx-pod --image=nginx --dry-run=server` submits a Pod to the API server without storing it. Remove `--dry-run=server` to actually create the Pod. With the offline demo selected, commands never contact Kubernetes.

Already created the Pod? Run `kubectl get pod nginx-pod` in its namespace to open the live walkthrough without recreating it. Existing events are shown as the Pod's history, not as effects of that read.

- **Command console:** the bundled `kubectl` runs noninteractive cluster commands with the selected context's permissions. Try `kubectl describe deployment frontend`, `kubectl get pods -l app=frontend -o wide`, `kubectl scale deployment/frontend --replicas=3`, or paste a manifest as standard input to `kubectl apply -f -`. Commands can change the cluster. Cancel stops the client; it cannot undo a write already accepted by Kubernetes. This is not a host shell: local files, credential overrides, plugins, shell pipelines, interactive editors and local listeners are outside the console.
- **Illustrated walkthrough → Live run:** opens automatically for `kubectl run` and workload writes. The client and API lanes follow the command; after an identifiable write, Atlas pins the Pod, Deployment, or StatefulSet by UID. Assigned Pods appear inside their actual worker nodes, alongside reported events such as `Scheduled`, `Pulled`, `Started`, or `FailedScheduling`. Watched inventory changes trigger fresh observations, with a three-second poll as a fallback. Click a Pod with a running container to open a terminal directly in the walkthrough; for multiple running containers, choose the one to enter. The API checks the selected Pod UID and container before requesting exec. Dry runs have no deployed Pod; demo previews cannot open a real shell.
- **Command path explorer:** shows client-observed methods, resource paths, HTTP responses, timings, output and exit status. A successful write is not evidence that a container started. The optional protocol guides still illustrate internal admission, etcd, scheduling and runtime calls separately from the live observations.
- **Console limits:** up to three concurrent commands, five minutes per run, 256 KiB of manifest input, and 64 KiB of displayed command output. Streams include completed stdout lines and recognizable kubectl diagnostics; credentials, raw transport diagnostics and sensitive projections are withheld. The terminal result retains the most recent 48 HTTP round trips. Command history lives in the current browser view, not on the server.
- **Pod shell:** select a running Pod and container, choose an installed shell, and connect. Live sessions use the Kubernetes `pods/exec` subresource and the container's own user and filesystem. A distroless image may have no shell. A Pod shell is separate from the kubectl console; it does not run inside the Atlas container.
- **Permissions:** inventory uses existing discovery/list permissions. Logs need `get` on `pods/log`. A live shell needs `get` on Pods and `create` on `pods/exec` for its Kubernetes POST upgrade. Atlas does not grant these permissions or install tooling in your Pods.
- **Manifests:** select a resource in the map, wiring view, inventory, or monitor inspector and open **Manifest**. YAML is the default; switch to JSON, copy the text, or download the selected format. Both formats show the same projected resource, not a backup suitable for `kubectl apply`.

## What it shows

- **Resource map, resource wiring, and inventory:** browse resources, filter by namespace/kind/name/labels, zoom, focus a neighborhood, follow incoming and outgoing links, or use the keyboard-accessible resource list. Use Dark, Light, or System appearance. Neon highlights identify selected connections and changes; reduced-motion preferences are respected.
- **Discovery:** lists available top-level, listable Kubernetes API resources, including custom resources. Shows partial-coverage warnings when APIs or namespaces cannot be read. An empty namespace is different from an inaccessible cluster. The graph is bounded for readability; the searchable inventory is not truncated to the graph limit.
- **Evidence:** ownership, selectors, endpoint publication/readiness, ingress backends, scheduling, configuration, storage, and RBAC bindings have different meanings. Click an edge for the evidence. No network traffic or packet rates are inferred. Custom resources without known relationship rules still appear as nodes.
- **Inspector:** status, labels, related events and a projected YAML or JSON manifest. Secrets are requested as metadata only. The backend omits Secret payloads, annotations and arbitrary custom-resource fields; the inspector is intentionally not a verbatim `kubectl get -o yaml`.
- **Updates:** while a scope is open, optional metadata watches on Pods, Services, Deployments, ReplicaSets, StatefulSets, EndpointSlices, Ingresses and NetworkPolicies trigger batched refreshes. Atlas also reconciles all resource kinds periodically; inventory monitoring still works with `list` permission alone. The server shares reads between tabs and streams changed snapshots to the browser. `ATLAS_REFRESH_INTERVAL` defaults to `30s` (range `5s`–`1h`). The active rollout graph reads its selected workload separately from this inventory cycle.

## Verify or develop

```sh
docker compose ps
curl http://localhost:8080/healthz
```

The multi-stage Docker build compiles the React/TypeScript frontend, runs the Go tests, and embeds the UI in the Go binary. The runtime includes the official `kubectl` binary but no Node or Go toolchain, and runs as an unprivileged user. To choose another published kubectl version for your cluster, run `docker compose build --build-arg KUBECTL_VERSION=vX.Y.Z atlas` before `docker compose up -d`. Kubernetes supports kubectl within one minor version of the API server.

For development, use Node 22.12+ (or 24) and Go 1.25:

```sh
cd web
npm ci
npm test
npm run build
cd ..
go test ./...
go run .
```

To exercise the **actual deployed UI**, start the container and run `npm ci` followed by `npm test` in `smoke/`. This opens headless Chrome against the demo and checks the graph, manifest viewer, Playground command flow, terminal I/O, logs, themes and mobile layout. Set `BROWSER_PATH` for a non-default Chrome/Edge executable or `ATLAS_URL` for a different local port. In `web/`, `npm run test:playground` exercises xterm input and resize against a local test fixture. For a live source-mode server outside Docker, set `ATLAS_KUBECTL_PATH` to an absolute path to your kubectl executable.

In `smoke/`, `node home.mjs` checks namespace switching, charts, demo logs and terminal, category navigation and YAML destination precedence. `node deployment.mjs` verifies drag-and-drop, file upload, placement and logs. To additionally observe an existing real Deployment, set `ATLAS_LIVE_CONTEXT`, `ATLAS_LIVE_NAMESPACE`, and `ATLAS_LIVE_DEPLOYMENT`. `node all-pods.mjs` checks the namespace comparison charts, card colors and logs. With `ATLAS_LIVE_CONTEXT` and `ATLAS_LIVE_NAMESPACE`, it also samples real Pods and reads bounded log tails in that namespace without printing or storing log contents. These checks do not create resources in a live context.

Source layout: `internal/cluster` makes scoped Kubernetes requests and projects responses; `internal/topology` builds evidence-bearing edges; `internal/changes` listens for watch hints; `internal/api` handles local HTTP, snapshot caching and server-sent events; `web/src` contains the browser application.
