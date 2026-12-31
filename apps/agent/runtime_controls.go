package main

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"time"
)

var runtimeMu sync.Mutex
var dockerImageIDPattern = regexp.MustCompile(`^sha256:[0-9a-f]{64}$`)

type rollbackCommand struct {
	Type               string `json:"type"`
	DeploymentID       string `json:"deploymentId"`
	TargetDeploymentID string `json:"targetDeploymentId"`
	ExpectedImageID    string `json:"expectedImageId"`
	ServiceName        string `json:"serviceName"`
	Artifact *struct {
		ImageRef           string `json:"imageRef"`
		SourceCommitSHA    string `json:"sourceCommitSha"`
		RegistryAuthTicket string `json:"registryAuthTicket,omitempty"`
	} `json:"artifact,omitempty"`
	Runtime            struct {
		ContainerName string            `json:"containerName"`
		ContainerPort int               `json:"containerPort"`
		HostPort      int               `json:"hostPort"`
		Environment   map[string]string `json:"environment"`
		Healthcheck   struct {
			Path           string `json:"path"`
			TimeoutSeconds int    `json:"timeoutSeconds"`
		} `json:"healthcheck"`
	} `json:"runtime"`
}

type restartCommand struct {
	Type         string `json:"type"`
	ActionID     string `json:"actionId"`
	DeploymentID string `json:"deploymentId"`
	ServiceName  string `json:"serviceName"`
	Runtime      struct {
		ContainerName string `json:"containerName"`
		HostPort      int    `json:"hostPort"`
		Healthcheck   struct {
			Path           string `json:"path"`
			TimeoutSeconds int    `json:"timeoutSeconds"`
		} `json:"healthcheck"`
	} `json:"runtime"`
}

func inspectImageID(ctx context.Context, image string) (string, error) {
	out, err := exec.CommandContext(ctx, "docker", "image", "inspect", "--format", "{{.Id}}", image).CombinedOutput()
	if err != nil {
		return "", fmt.Errorf("inspect image %s: %w: %s", image, err, strings.TrimSpace(string(out)))
	}
	id := strings.TrimSpace(string(out))
	if !dockerImageIDPattern.MatchString(id) {
		return "", fmt.Errorf("image %s returned invalid identity", image)
	}
	return id, nil
}

func sourceCommitSHA(ctx context.Context, sourceDir string) (string, error) {
	out, err := exec.CommandContext(ctx, "git", "-C", sourceDir, "rev-parse", "HEAD").CombinedOutput()
	if err != nil {
		return "", fmt.Errorf("resolve source commit: %w: %s", err, strings.TrimSpace(string(out)))
	}
	sha := strings.ToLower(strings.TrimSpace(string(out)))
	if len(sha) != 40 {
		return "", errors.New("resolved source commit is not a full Git SHA")
	}
	for _, r := range sha {
		if !((r >= '0' && r <= '9') || (r >= 'a' && r <= 'f')) {
			return "", errors.New("resolved source commit is not hexadecimal")
		}
	}
	return sha, nil
}

func validateRollbackCommand(cmd rollbackCommand) error {
	if cmd.DeploymentID == "" || cmd.TargetDeploymentID == "" || cmd.ServiceName == "" {
		return errors.New("rollback command is missing identity fields")
	}
	if !dockerImageIDPattern.MatchString(cmd.ExpectedImageID) {
		return errors.New("rollback command contains invalid expected image identity")
	}
	if cmd.Artifact != nil {
		if err := validateImmutableImageRef(cmd.Artifact.ImageRef); err != nil {
			return err
		}
		if !isFullGitCommit(strings.ToLower(strings.TrimSpace(cmd.Artifact.SourceCommitSHA))) {
			return errors.New("registry-backed rollback requires an exact source commit SHA")
		}
	}
	if cmd.Runtime.ContainerName == "" || cmd.Runtime.ContainerPort < 1 || cmd.Runtime.ContainerPort > 65535 || cmd.Runtime.HostPort < 1 || cmd.Runtime.HostPort > 65535 {
		return errors.New("rollback command contains invalid runtime fields")
	}
	if cmd.Runtime.HostPort == 80 || cmd.Runtime.HostPort == 443 || cmd.Runtime.HostPort == 2019 || cmd.Runtime.HostPort == 2020 {
		return fmt.Errorf("host port %d is reserved by Rundea routing", cmd.Runtime.HostPort)
	}
	return nil
}

func runRollback(cfg config, w *writer, cmd rollbackCommand) {
	runtimeMu.Lock()
	defer runtimeMu.Unlock()

	ctx := context.Background()
	fail := func(err error) {
		w.log(cmd.DeploymentID, "system", err.Error())
		_ = w.status(cmd.DeploymentID, "FAILED", err.Error(), "")
	}
	if err := validateRollbackCommand(cmd); err != nil {
		fail(err)
		return
	}
	if err := w.status(cmd.DeploymentID, "BUILDING", "validating retained rollback artifact", ""); err != nil {
		return
	}

	targetImageTag := "rundea/" + strings.ToLower(cmd.TargetDeploymentID) + ":build"
	rollbackImageTag := "rundea/" + strings.ToLower(cmd.DeploymentID) + ":build"

	actualImageID, localErr := inspectImageID(ctx, targetImageTag)
	if localErr == nil {
		if actualImageID != cmd.ExpectedImageID {
			fail(fmt.Errorf("retained rollback artifact identity mismatch: expected %s, found %s", cmd.ExpectedImageID, actualImageID))
			return
		}
		if out, err := exec.CommandContext(ctx, "docker", "image", "tag", targetImageTag, rollbackImageTag).CombinedOutput(); err != nil {
			fail(fmt.Errorf("retain rollback artifact under new revision: %w: %s", err, strings.TrimSpace(string(out))))
			return
		}
		w.log(cmd.DeploymentID, "system", "using node-local retained rollback artifact")
	} else {
		if cmd.Artifact == nil {
			fail(fmt.Errorf("retained rollback artifact is unavailable locally and no registry artifact was provided: %w", localErr))
			return
		}
		credentials, err := fetchRegistryPullCredentials(
			ctx,
			cfg,
			cmd.DeploymentID,
			cmd.Artifact.RegistryAuthTicket,
			cmd.Artifact.ImageRef,
		)
		if err != nil {
			fail(err)
			return
		}
		w.log(cmd.DeploymentID, "system", "pulling immutable rollback artifact from registry "+cmd.Artifact.ImageRef)
		pulledID, err := pullAndRetainPrebuiltImage(ctx, w, cmd.DeploymentID, cmd.Artifact.ImageRef, rollbackImageTag, credentials)
		if err != nil {
			fail(err)
			return
		}
		if pulledID != cmd.ExpectedImageID {
			fail(fmt.Errorf("registry rollback artifact identity mismatch: expected %s, pulled %s", cmd.ExpectedImageID, pulledID))
			return
		}
	}

	if retainedID, err := inspectImageID(ctx, rollbackImageTag); err != nil || retainedID != cmd.ExpectedImageID {
		if err != nil {
			fail(err)
		} else {
			fail(fmt.Errorf("new rollback artifact identity mismatch: expected %s, found %s", cmd.ExpectedImageID, retainedID))
		}
		return
	}
	if err := w.status(cmd.DeploymentID, "DEPLOYING", "starting isolated retained rollback backend", ""); err != nil {
		return
	}

	workspace := filepath.Join(cfg.WorkDir, "deployments", cmd.DeploymentID)
	_ = os.RemoveAll(workspace)
	if err := os.MkdirAll(workspace, 0o700); err != nil {
		fail(err)
		return
	}
	envFile, err := writeRuntimeEnvFile(workspace, cmd.Runtime.Environment, cmd.Runtime.ContainerPort)
	if err != nil {
		fail(fmt.Errorf("rollback runtime environment: %w", err))
		return
	}
	timeout := time.Duration(cmd.Runtime.Healthcheck.TimeoutSeconds) * time.Second
	if timeout <= 0 {
		timeout = 60 * time.Second
	}
	containerID, runtimeErr := runSafeRuntime(ctx, cfg, w, safeRuntimeSpec{
		WorkDir:       cfg.WorkDir,
		DeploymentID:  cmd.DeploymentID,
		ServiceName:   cmd.ServiceName,
		ContainerName: cmd.Runtime.ContainerName,
		ImageTag:      rollbackImageTag,
		EnvFile:       envFile,
		ContainerPort: cmd.Runtime.ContainerPort,
		HostPort:      cmd.Runtime.HostPort,
		HealthPath:    cmd.Runtime.Healthcheck.Path,
		HealthTimeout: timeout,
		Labels: map[string]string{
			"rundea.rollback_target": cmd.TargetDeploymentID,
		},
	})
	if removeErr := os.Remove(envFile); removeErr != nil && !errors.Is(removeErr, os.ErrNotExist) {
		w.log(cmd.DeploymentID, "system", "failed to remove temporary rollback environment file: "+removeErr.Error())
	}
	if runtimeErr != nil {
		fail(runtimeErr)
		return
	}
	if err := w.status(cmd.DeploymentID, "READY", "rollback backend is healthy and stable route switched without port rebinding", containerID); err != nil {
		return
	}
	go streamRuntimeLogs(context.Background(), w, cmd.DeploymentID, revisionContainerName(cmd.Runtime.ContainerName, cmd.DeploymentID))
}

func commitRestartRuntimeRoute(ctx context.Context, cfg config, next runtimeRoute, timeout time.Duration) error {
	runtimeRouterMu.Lock()
	defer runtimeRouterMu.Unlock()

	state, err := loadRuntimeRouterState(cfg)
	if err != nil {
		return err
	}
	current := routeForDeployment(state, next.DeploymentID)
	if current == nil || current.ServiceName != next.ServiceName || current.BackendContainer != next.BackendContainer || current.HostPort != next.HostPort {
		return errors.New("restart route no longer matches the committed active deployment")
	}
	nextState, err := upsertRuntimeRoute(state, next)
	if err != nil {
		return err
	}

	// Docker has already restarted the only backend for this deployment, so the
	// old random host port is no longer a viable fallback. Persist the verified
	// new socket first. If Agent crashes before Caddy reload, startup recovery
	// deterministically regenerates the router from this live committed state.
	if err := writeRuntimeRouterState(cfg, nextState); err != nil {
		return fmt.Errorf("commit restarted backend route: %w", err)
	}
	if err := applyCommittedRuntimeRouterState(cfg, nextState); err != nil {
		return fmt.Errorf("apply restarted backend route: %w", err)
	}
	if err := waitForRoutedHealth(ctx, next, timeout); err != nil {
		return fmt.Errorf("verify restarted backend route: %w", err)
	}
	return nil
}

func runRestart(cfg config, w *writer, cmd restartCommand) {
	runtimeMu.Lock()
	defer runtimeMu.Unlock()

	complete := func(ok bool, err error) {
		event := map[string]any{
			"type": "runtimeAction",
			"actionId": cmd.ActionID,
			"deploymentId": cmd.DeploymentID,
			"kind": "RESTART",
			"ok": ok,
			"completedAt": time.Now().UTC().Format(time.RFC3339Nano),
		}
		if err != nil {
			event["error"] = sanitizeProbeError(err.Error())
		}
		_ = w.send(event)
	}
	if cmd.ActionID == "" || cmd.DeploymentID == "" || cmd.Runtime.ContainerName == "" || cmd.Runtime.HostPort < 1 || cmd.Runtime.HostPort > 65535 {
		complete(false, errors.New("restart command contains invalid fields"))
		return
	}

	route, err := runtimeRouteForDeployment(cfg, cmd.DeploymentID)
	if err != nil {
		complete(false, fmt.Errorf("load restart runtime route: %w", err))
		return
	}
	if route == nil || route.Paused || route.HostPort != cmd.Runtime.HostPort {
		complete(false, errors.New("restart target is not the active stable runtime route"))
		return
	}
	ctx := context.Background()
	state, err := inspectContainerState(ctx, route.BackendContainer)
	if err != nil {
		complete(false, err)
		return
	}
	if !state.Exists || !state.Managed || state.DeploymentID != cmd.DeploymentID {
		complete(false, errors.New("restart target backend does not belong to the requested deployment"))
		return
	}
	if out, err := exec.CommandContext(ctx, "docker", "restart", route.BackendContainer).CombinedOutput(); err != nil {
		complete(false, fmt.Errorf("docker restart failed: %w: %s", err, strings.TrimSpace(string(out))))
		return
	}
	timeout := time.Duration(cmd.Runtime.Healthcheck.TimeoutSeconds) * time.Second
	if timeout <= 0 {
		timeout = 60 * time.Second
	}

	backendPort, err := publishedSingleLoopbackPort(ctx, route.BackendContainer)
	if err != nil {
		complete(false, err)
		return
	}
	if backendPort != route.BackendPort {
		if err := waitForHealth(ctx, backendPort, route.HealthPath, timeout); err != nil {
			complete(false, fmt.Errorf("restart backend healthcheck failed after Docker changed the published port: %w", err))
			return
		}
		next := *route
		next.BackendPort = backendPort
		if err := commitRestartRuntimeRoute(ctx, cfg, next, timeout); err != nil {
			complete(false, fmt.Errorf("restart route reconciliation failed after Docker changed the published port: %w", err))
			return
		}
	} else if err := waitForRoutedHealth(ctx, *route, timeout); err != nil {
		complete(false, fmt.Errorf("restart healthcheck failed: %w", err))
		return
	}
	complete(true, nil)
}
