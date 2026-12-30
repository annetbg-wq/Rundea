package main

import (
	"context"
	"errors"
	"fmt"
	"os/exec"
	"strconv"
	"strings"
	"time"
)

type lifecycleCommand struct {
	Type string `json:"type"`
	ActionID string `json:"actionId"`
	DeploymentID string `json:"deploymentId"`
}

func reportRuntimeLifecycle(w *writer, deploymentID string, paused bool) error {
	return w.send(map[string]any{"type":"runtimeLifecycle", "deploymentId":deploymentID, "paused":paused, "at":time.Now().UTC().Format(time.RFC3339Nano)})
}

func ensurePausedRuntimeStopped(ctx context.Context, route runtimeRoute) error {
	state, err := inspectContainerState(ctx, route.BackendContainer)
	if err != nil { return err }
	if !state.Exists || !state.Managed || state.DeploymentID != route.DeploymentID {
		return errors.New("lifecycle target is not the retained Rundea-owned container")
	}
	if state.Running {
		if out, err := exec.CommandContext(ctx, "docker", "stop", "--time", "20", route.BackendContainer).CombinedOutput(); err != nil {
			return fmt.Errorf("stop retained runtime: %w: %s", err, strings.TrimSpace(string(out)))
		}
	}
	state, err = inspectContainerState(ctx, route.BackendContainer)
	if err != nil { return err }
	if !state.Exists || !state.Managed || state.DeploymentID != route.DeploymentID || state.Running {
		return errors.New("pause was not verified against the retained stopped container")
	}
	return nil
}

// Commit desired lifecycle before touching the container, so router recovery
// never inadvertently starts a deliberately paused backend.
func commitLifecycleRoute(cfg config, next runtimeRoute) error {
	runtimeRouterMu.Lock()
	defer runtimeRouterMu.Unlock()
	state, err := loadRuntimeRouterState(cfg)
	if err != nil { return err }
	current := routeForDeployment(state, next.DeploymentID)
	if current == nil || current.BackendContainer != next.BackendContainer || current.HostPort != next.HostPort || current.ServiceName != next.ServiceName {
		return errors.New("lifecycle route no longer matches active deployment")
	}
	nextState, err := upsertRuntimeRoute(state, next)
	if err != nil { return err }
	if err := writeRuntimeRouterState(cfg, nextState); err != nil { return err }
	return applyCommittedRuntimeRouterState(cfg, nextState)
}

func runLifecycle(cfg config, w *writer, cmd lifecycleCommand) {
	runtimeMu.Lock()
	defer runtimeMu.Unlock()
	kind := strings.ToUpper(cmd.Type)
	if (kind != "PAUSE" && kind != "RESUME") || cmd.ActionID == "" || cmd.DeploymentID == "" { return }
	complete := func(err error) {
		event := map[string]any{"type":"runtimeAction", "actionId":cmd.ActionID, "deploymentId":cmd.DeploymentID, "kind":kind, "ok":err == nil, "completedAt":time.Now().UTC().Format(time.RFC3339Nano)}
		if err != nil { event["error"] = sanitizeProbeError(err.Error()) }
		_ = w.send(event)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Minute)
	defer cancel()
	route, err := runtimeRouteForDeployment(cfg, cmd.DeploymentID)
	if err != nil { complete(err); return }
	if route == nil { complete(errors.New("lifecycle target is not the active stable route")); return }
	state, err := inspectContainerState(ctx, route.BackendContainer)
	if err != nil { complete(err); return }
	if !state.Exists || !state.Managed || state.DeploymentID != cmd.DeploymentID {
		complete(errors.New("lifecycle target backend does not belong to requested deployment")); return
	}
	if kind == "PAUSE" {
		next := *route
		next.Paused = true
		if err := commitLifecycleRoute(cfg, next); err != nil {
			complete(errors.Join(err, commitLifecycleRoute(cfg, *route))); return
		}
		if err := ensurePausedRuntimeStopped(ctx, next); err != nil {
			checkCtx, cancelCheck := context.WithTimeout(context.Background(), 15*time.Second)
			defer cancelCheck()
			actual, inspectErr := inspectContainerState(checkCtx, next.BackendContainer)
			if inspectErr == nil && actual.Exists && actual.Managed && actual.DeploymentID == next.DeploymentID {
				if !actual.Running { complete(nil); return }
				if !route.Paused { err = errors.Join(err, commitLifecycleRoute(cfg, *route)) }
			}
			complete(errors.Join(err, inspectErr)); return
		}
		complete(nil)
		return
	}
	if !route.Paused {
		complete(waitForRoutedHealth(ctx, *route, 60*time.Second)); return
	}
	if !state.Running {
		out, err := exec.CommandContext(ctx, "docker", "inspect", "--format", "{{.HostConfig.Memory}}", route.BackendContainer).CombinedOutput()
		if err != nil { complete(err); return }
		limit, err := strconv.ParseUint(strings.TrimSpace(string(out)), 10, 64)
		if err != nil || limit == 0 { complete(errors.New("resume target has no enforceable memory limit")); return }
		if err = requireNodeMemoryCapacity(ctx, limit, "resume admission"); err != nil { complete(err); return }
		if out, err = exec.CommandContext(ctx, "docker", "start", route.BackendContainer).CombinedOutput(); err != nil {
			recoveryCtx, recoveryCancel := context.WithTimeout(context.Background(), 60*time.Second)
			defer recoveryCancel()
			complete(errors.Join(fmt.Errorf("resume retained runtime: %w: %s", err, strings.TrimSpace(string(out))), ensurePausedRuntimeStopped(recoveryCtx, *route))); return
		}
	}
	rollback := func(cause error) {
		recoveryCtx, recoveryCancel := context.WithTimeout(context.Background(), 60*time.Second)
		defer recoveryCancel()
		routeErr := commitLifecycleRoute(cfg, *route)
		stopErr := ensurePausedRuntimeStopped(recoveryCtx, *route)
		complete(errors.Join(cause, routeErr, stopErr))
	}
	port, err := publishedSingleLoopbackPort(ctx, route.BackendContainer)
	if err != nil { rollback(err); return }
	if err = waitForHealth(ctx, port, route.HealthPath, 60*time.Second); err != nil { rollback(err); return }
	next := *route
	next.BackendPort, next.Paused = port, false
	if err = commitLifecycleRoute(cfg, next); err != nil { rollback(err); return }
	if err = waitForRoutedHealth(ctx, next, 60*time.Second); err != nil { rollback(err); return }
	complete(nil)
}
