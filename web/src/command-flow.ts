// Protocol models, not spans. A hop explains a typical interaction, not its
// duration or evidence that a specific machine was reached by this request.
export const zones = ['Your machine', 'Control plane', 'Worker node'] as const;
export const components = {
  browser: [0, 'Browser'], atlas: [0, 'Atlas / kubectl'], manifest: [0, 'Deployment YAML'], client: [0, 'kubectl'],
  api: [1, 'API server'], access: [1, 'API server access checks'], admission: [1, 'Admission'], store: [1, 'API storage'],
  etcd: [1, 'etcd'], deployment: [1, 'Deployment controller'], replica: [1, 'ReplicaSet controller'],
  scheduler: [1, 'Scheduler'], endpoints: [1, 'EndpointSlice controller'],
  kubelet: [2, 'Kubelet'], logFiles: [2, 'Container logs'], runtime: [2, 'CRI runtime'], cni: [2, 'CNI plugin'],
  pod: [2, 'Pod'], proxy: [2, 'kube-proxy'], rules: [2, 'Service routing'],
} as const;
export type ComponentId = keyof typeof components;
export type FlowKind = 'get' | 'logs' | 'rollout' | 'service';
export type FlowState = 'Running' | 'Completed' | 'Failed' | 'Canceled';
export type Hop = { from: ComponentId; to: ComponentId; title: string; detail: string };
const hop = (from: ComponentId, to: ComponentId, title: string, detail: string): Hop => ({ from, to, title, detail });
const launch = hop('browser', 'atlas', 'Hand the read to Atlas',
  'Your browser sends the scoped command to Atlas. In a local Docker install, Atlas validates it and runs its bundled kubectl inside the container, not in your browser or host shell.');
const dispatch = hop('atlas', 'api', 'Connect to the API server',
  'kubectl uses the selected context to send an authenticated HTTPS request. API discovery may add other requests.');
const display = hop('atlas', 'browser', 'Display command output',
  'Atlas returns bounded plain text and any reported execution stages. The browser displays those separately from this illustration.');

type Walkthrough = { title: string; caption: string; nodes: ComponentId[]; steps: Hop[] };
export const walkthroughs: Record<FlowKind, Walkthrough> = {
  get: {
    title: 'How Kubernetes handles a resource read', caption: 'Get one object or list a collection. No workload is started and no worker node is needed.',
    nodes: ['browser', 'atlas', 'api', 'access', 'store', 'kubelet'],
    steps: [
      launch, dispatch,
      hop('api', 'access', 'Identify the caller and authorize the read',
        'The API server authenticates the identity, then checks the get or list permission for the resource and scope. Admission for writes is not part of a normal get/list.'),
      hop('api', 'store', 'Read through the storage layer',
        'For a built-in resource, the API server can serve the read from its cache or consult etcd. A kubectl response does not establish which one served this request.'),
      hop('store', 'api', 'Assemble the resource response', 'The API server returns the requested object, list or table representation. It does not ask a Pod to produce the result.'),
      hop('api', 'atlas', 'Return the read to kubectl', 'kubectl receives the API response and formats the result as command output.'),
      display,
    ],
  },
  logs: {
    title: 'How Kubernetes handles a log request', caption: 'Follow a bounded Pod log read to the node that runs its containers.',
    nodes: ['browser', 'atlas', 'api', 'access', 'kubelet', 'logFiles'],
    steps: [
      launch, dispatch,
      hop('api', 'access', 'Authorize the log subresource', 'The API server authenticates the caller and checks access to pods/log. Pod lookup and other ordinary reads may also occur.'),
      hop('api', 'kubelet', 'Forward the log request to the node', 'For a scheduled Pod, the API server normally proxies the log request to the kubelet on its node. Container logs are not read from etcd.'),
      hop('kubelet', 'logFiles', 'Read the selected container’s log', 'The kubelet serves container log data written on the node by the runtime. Atlas requests a bounded tail, not a continuous stream.'),
      hop('kubelet', 'api', 'Return log data through the API server', 'The node returns the requested log bytes through the API server; the browser never connects directly to the worker.'),
      hop('api', 'atlas', 'Deliver log lines to kubectl', 'kubectl receives the log response and writes it to its output.'),
      display,
    ],
  },
  rollout: {
    title: 'How a Deployment becomes a ready Pod', caption: 'Hypothetical Deployment write from an external kubectl client. This guide sends no request and changes nothing.',
    nodes: ['manifest', 'client', 'api', 'access', 'admission', 'etcd', 'deployment', 'replica', 'scheduler', 'kubelet', 'runtime', 'cni', 'pod'],
    steps: [
      hop('manifest', 'client', 'Describe the desired Deployment', 'Imagine deployment.yaml requests three web replicas using the nginx image in its Pod template. Follow one new replica here; Atlas does not apply the manifest.'),
      hop('client', 'api', 'Submit the desired state', 'In a real rollout, an external kubectl client would create or patch the Deployment through the Kubernetes API. The request asks for desired state, not for a container to start immediately.'),
      hop('api', 'access', 'Authenticate and authorize the writer', 'The API server establishes the caller’s identity, then checks whether it may create or patch Deployments in the namespace, for example through RBAC.'),
      hop('access', 'admission', 'Apply admission and validation', 'Configured mutating admission may change the object. Schema validation and validating admission can reject it before the desired state is stored.'),
      hop('api', 'etcd', 'Persist the Deployment', 'The API server stores the accepted Deployment in etcd. Its response acknowledges this write; it does not mean any replica is Ready.'),
      hop('api', 'deployment', 'Watch the Deployment change', 'Controllers list and watch resources through the API server, not directly in etcd. A watch update queues the Deployment for reconciliation.'),
      hop('deployment', 'api', 'Reconcile the ReplicaSet', 'The Deployment controller creates or scales the ReplicaSet for this Pod template through the API server, adjusting older ReplicaSets according to the rollout strategy.'),
      hop('api', 'replica', 'Observe the ReplicaSet', 'The ReplicaSet controller watches ReplicaSets and Pods. It compares the desired replica count with the Pods it owns.'),
      hop('replica', 'api', 'Create missing Pod objects', 'The ReplicaSet controller submits Pod objects from the template to the API server. A new Pod has no assigned node yet.'),
      hop('api', 'scheduler', 'Watch for unassigned Pods', 'The scheduler watches for unscheduled Pods, filters eligible nodes and scores candidates using resource requests and placement constraints.'),
      hop('scheduler', 'api', 'Bind the Pod through the API server', 'The scheduler submits a binding for the selected node to the API server. It does not tell a kubelet to start the Pod directly.'),
      hop('api', 'kubelet', 'Watch Pods assigned to this node', 'The kubelet watches the API server for Pods assigned to its node. It reconciles the Pod spec with what is actually running.'),
      hop('kubelet', 'runtime', 'Request a Pod sandbox via CRI', 'The kubelet calls the container runtime over the Container Runtime Interface (CRI), asking it to prepare the Pod sandbox.'),
      hop('runtime', 'cni', 'Configure Pod networking', 'In a typical Linux setup, the runtime invokes CNI plugins during sandbox creation to attach the Pod network and allocate an IP. Implementations vary.'),
      hop('runtime', 'pod', 'Start the containers', 'Under kubelet direction, the CRI runtime obtains the images and creates and starts containers in the prepared Pod sandbox.'),
      hop('kubelet', 'pod', 'Check container readiness', 'The kubelet evaluates container state and any configured readiness probes. A Running container is not necessarily ready to receive traffic.'),
      hop('kubelet', 'api', 'Publish Pod status', 'The kubelet reports Pod status to the API server. Readiness conditions and any readiness gates determine Ready. Controllers reconcile status asynchronously; a Service is not required.'),
    ],
  },
  service: {
    title: 'How a Service can reach ready Pods', caption: 'Independent, optional side path. A Deployment does not create a Service, and Service routing does not make a Pod Ready.',
    nodes: ['manifest', 'api', 'endpoints', 'proxy', 'rules', 'pod'],
    steps: [
      hop('api', 'endpoints', 'Watch matching Services and Pods', 'If an existing selector-based Service matches the Pod, the EndpointSlice controller observes the Service, Pod IP and readiness through API watches.'),
      hop('endpoints', 'api', 'Publish EndpointSlices', 'The controller reconciles EndpointSlices via the API server, including endpoint addresses and readiness conditions.'),
      hop('api', 'proxy', 'Watch Services and EndpointSlices', 'Where kube-proxy is used, it watches these resources independently on each node. Some clusters use a different service dataplane.'),
      hop('proxy', 'rules', 'Program node forwarding rules', 'kube-proxy configures the node dataplane for the Service IP and ports, using eligible endpoints. It is not a step in starting the Pod.'),
      hop('rules', 'pod', 'Forward Service traffic', 'When a client actually uses the Service, the dataplane directs traffic to an eligible Pod. The API server is not in this packet path.'),
    ],
  },
};

// Classification only, never command validation or authorization. Match the
// backend's flag positions, so a Pod or namespace literally named "logs" does
// not turn a successful get into a logs walkthrough.
export function readKind(command: string): 'get' | 'logs' | undefined {
  const [binary, ...args] = command.trim().split(/\s+/);
  if (binary !== 'kubectl') return;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (/^(?:--namespace|-n|--output|-o|--container|-c)(?:=|$)/.test(arg)) {
      if (!arg.includes('=')) i++;
      continue;
    }
    return arg === 'get' || arg === 'logs' ? arg : undefined;
  }
}
