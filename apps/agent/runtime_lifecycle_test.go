package main

import (
	"strings"
	"testing"
)

func TestPausedRuntimeKeepsListenerButDoesNotProxy(t *testing.T) {
	route := testRuntimeRoute("api", "12345678-1234-4234-9234-123456789abc", 18081, 49152)
	route.Paused = true
	cfg := config{WorkDir:t.TempDir()}
	state := runtimeRouterState{Version:1, Routes:[]runtimeRoute{route}}
	if err := writeRuntimeRouterState(cfg, state); err != nil { t.Fatal(err) }
	restored, err := loadRuntimeRouterState(cfg)
	if err != nil { t.Fatal(err) }
	if len(restored.Routes) != 1 || !restored.Routes[0].Paused { t.Fatal("pause was not retained") }
	rendered := renderRuntimeRouterCaddyfile(restored)
	if !strings.Contains(rendered, "http://127.0.0.1:18081") || !strings.Contains(rendered, "respond \"Service paused\" 503") || strings.Contains(rendered, "reverse_proxy") {
		t.Fatalf("unexpected paused route: %s", rendered)
	}
}
