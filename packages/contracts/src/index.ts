export const deploymentStatuses = [
  "QUEUED",
  "BUILDING",
  "DEPLOYING",
  "HEALTHCHECK",
  "READY",
  "FAILED",
  "CANCELLED",
  "ROLLED_BACK",
] as const;

export type DeploymentStatus = (typeof deploymentStatuses)[number];
export const runtimeHealthStatuses = ["HEALTHY", "DEGRADED", "DOWN"] as const;
export type RuntimeHealthStatus = (typeof runtimeHealthStatuses)[number];

export const nodeQualificationProfiles = ["sendina-egress-v1"] as const;
export type NodeQualificationProfile = (typeof nodeQualificationProfiles)[number];

export type RuntimeSpec = {
  containerName: string;
  containerPort: number;
  hostPort: number;
  environment: Record<string, string>;
  healthcheck: {
    path: string;
    timeoutSeconds: number;
  };
};

export type BuildSpec = {
  args: Record<string, string>;
};

export type DirectGitSourceSpec = {
  mode?: "git";
  repository: string;
  ref: string;
  dockerfile?: string;
};

export type BrokeredSourceSpec = {
  mode: "bundle";
  ref: string;
  ticket: string;
  dockerfile?: string;
};

export type PrebuiltArtifactSpec = {
  imageRef: string;
  sourceCommitSha: string;
  registryAuthTicket?: string;
};

export type DeployCommand = {
  type: "deploy";
  deploymentId: string;
  serviceName: string;
  source?: DirectGitSourceSpec | BrokeredSourceSpec;
  artifact?: PrebuiltArtifactSpec;
  build?: BuildSpec;
  runtime: RuntimeSpec;
};

export type RollbackCommand = {
  type: "rollback";
  deploymentId: string;
  targetDeploymentId: string;
  expectedImageId: string;
  serviceName: string;
  artifact?: PrebuiltArtifactSpec;
  runtime: RuntimeSpec;
};

export type RestartCommand = {
  type: "restart";
  actionId: string;
  deploymentId: string;
  serviceName: string;
  runtime: {
    containerName: string;
    hostPort: number;
    healthcheck: {
      path: string;
      timeoutSeconds: number;
    };
  };
};

export type QualifyNodeCommand = {
  type: "qualify";
  qualificationId: string;
  profile: NodeQualificationProfile;
};

export type IngressRoute = {
  hostname: string;
  hostPort: number;
  healthPath?: string;
};

export type ReconcileIngressCommand = {
  type: "reconcileIngress";
  reconciliationId: string;
  routes: IngressRoute[];
};

export type UpdateAgentCommand = {
  type: "updateAgent";
  actionId: string;
};

export type CleanupNodeCommand = {
  type: "cleanupNode";
  actionId: string;
};

export type LifecycleCommand = { type: "pause" | "resume"; actionId: string; deploymentId: string };

export type AgentCommand =
  | DeployCommand
  | RollbackCommand
  | RestartCommand
  | LifecycleCommand
  | QualifyNodeCommand
  | ReconcileIngressCommand
  | UpdateAgentCommand
  | CleanupNodeCommand
  | { type: "nodeStorage"; requestId: string; action: "inspect" | "apply" | "hostInventory" | "hostMaintenancePlan" | "hostMaintenanceApply" | "hostBootIdentity" | "hostMaintenanceIdle"; hostSpec?: {kind:string;unit?:string;days?:number}; hostFingerprint?:string; inventoryVersion?: 2; candidates?: Array<{ tag: string; imageId: string }>; pruneBuildCache?: boolean; verifyLegacyPlatformImages?: boolean; cacheFingerprint?: string; platformPolicy?: { retainedRevisions: string[]; availableRevision?: string }; platformCandidates?: Array<{ tag: string; imageId: string }>; buildCandidates?: Array<{ id: string; imageId: string; deploymentId: string; createdAt: string; finishedAt: string; exitCode: number }> };

export type NodeProbeResult = {
  name: string;
  host: string;
  port: number;
  ok: boolean;
  latencyMs?: number;
  error?: string;
};

export type AgentHelloEvent = {
  type: "hello";
  agentVersion: string;
  buildSha: string;
  capabilities: string[];
  publicAddresses?: string[];
};

export type AgentEvent =
  | AgentHelloEvent
  | { type: "nodeStorage"; requestId: string; ok: boolean; result?: unknown; error?: string }
  | { type: "heartbeat"; at: string }
  | { type: "status"; deploymentId: string; status: DeploymentStatus; message?: string; containerId?: string }
  | { type: "artifact"; deploymentId: string; sourceCommitSha: string; imageId: string; healthcheckPath: string }
  | { type: "log"; deploymentId: string; stream: "build" | "runtime" | "system"; message: string; at: string }
  | { type: "runtimeRecovered"; deploymentId: string; containerId: string; at: string }
  | { type: "runtimeLifecycle"; deploymentId: string; paused: boolean; at: string }
  | {
      type: "metric";
      deploymentId: string;
      cpuPercent: number;
      memoryUsageBytes: number;
      memoryLimitBytes: number;
      networkRxBytes: number;
      networkTxBytes: number;
      runtimeHealth?: RuntimeHealthStatus;
      restartDelta?: number;
      uptimeSeconds?: number;
      healthError?: string;
      at: string;
    }
  | {
      type: "qualification";
      qualificationId: string;
      profile: NodeQualificationProfile;
      ok: boolean;
      startedAt: string;
      completedAt: string;
      probes: NodeProbeResult[];
    }
  | {
      type: "ingress";
      reconciliationId: string;
      applied: boolean;
      ok: boolean;
      routes: Array<{ hostname: string; ok: boolean; error?: string }>;
      error?: string;
      completedAt: string;
    }
  | {
      type: "runtimeAction";
      actionId: string;
      deploymentId: string;
      kind: "RESTART" | "PAUSE" | "RESUME";
      ok: boolean;
      error?: string;
      completedAt: string;
    }
  | {
      type: "managedRedis";
      addonId: string;
      projectId: string;
      ok: boolean;
      error?: string;
      completedAt: string;
    }
  | {
      type: "nodeMaintenance";
      actionId: string;
      kind: "UPDATE_AGENT" | "CLEANUP_NODE";
      ok: boolean;
      error?: string;
      agentVersion?: string;
      buildSha?: string;
      completedAt: string;
    };
