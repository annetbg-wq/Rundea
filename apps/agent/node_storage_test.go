package main

import (
	"context"
	"fmt"
	"strings"
	"testing"
)

const storageTestDeployment = "741b0d47-bd5e-44dd-a0e9-8306e146462d"
const storageTestOther = "30ac58b2-120f-4b6b-96e0-64a5c5a11e9f"

func TestStorageCandidateProtectsContainersAndRollbackArtifacts(t *testing.T) {
	tag := "rundea/" + storageTestDeployment + ":build"
	imageID := "sha256:" + strings.Repeat("a", 64)
	candidate := storageCandidate{Tag: tag, ImageID: imageID}
	images := []storageImage{{Tag: tag, ImageID: imageID}}
	if err := safeStorageCandidates([]storageCandidate{candidate}, images, nil, nil); err != nil {
		t.Fatalf("valid unused old artifact rejected: %v", err)
	}
	for _, running := range []bool{true, false} {
		if err := safeStorageCandidates([]storageCandidate{candidate}, images, []storageContainer{{ImageID: imageID, Running: running}}, nil); err == nil {
			t.Fatalf("container reference ignored (running=%v)", running)
		}
	}
	if err := safeStorageCandidates([]storageCandidate{candidate}, images, nil, map[string]bool{storageTestDeployment: true}); err == nil {
		t.Fatal("retained or routed deployment may not be cleaned")
	}
	if err := safeStorageCandidates([]storageCandidate{candidate}, []storageImage{{Tag: tag, ImageID: "sha256:" + strings.Repeat("b", 64)}}, nil, nil); err == nil {
		t.Fatal("a changed tag identity must invalidate the plan")
	}
	if err := safeStorageCandidates([]storageCandidate{{Tag: "postgres:17", ImageID: imageID}}, images, nil, nil); err == nil {
		t.Fatal("non-Rundea image deletion accepted")
	}
	if err := safeStorageCandidates([]storageCandidate{candidate, candidate}, images, nil, nil); err == nil {
		t.Fatal("duplicate candidate accepted")
	}
	if err := safeStorageCandidates([]storageCandidate{{Tag: "rundea/" + storageTestOther + ":build", ImageID: imageID}}, images, nil, nil); err == nil {
		t.Fatal("missing tag accepted")
	}
}

func TestStorageVolumeParserNeverReturnsContainerCommands(t *testing.T) {
	output := "Containers space usage:\nSECRET_COMMAND ignore me\n\nLocal Volumes space usage:\nVOLUME NAME  LINKS  SIZE\nrundea_db  1  22.3MB\nunused_cache  0  2GB\n\nBuild cache usage: 3GB\nCACHE ID CACHE TYPE SIZE"
	rows := parseStorageVolumes(output)
	if len(rows) != 2 || rows[0].Name != "rundea_db" || rows[0].Size != "22.3MB" || rows[1].Links != "0" {
		t.Fatalf("unexpected volume inventory: %#v", rows)
	}
	if rows := parseStorageVolumes("Containers space usage:\nSECRET_COMMAND"); len(rows) != 0 {
		t.Fatalf("unexpected non-volume data: %#v", rows)
	}
}

func TestStorageCacheFingerprintAndOutputBounds(t *testing.T) {
	rows := []storageSummary{{Type: "Images", Size: "10GB"}, {Type: "Build Cache", TotalCount: "5", Active: "1", Size: "2GB", Reclaimable: "1GB"}}
	if got := storageCacheFingerprint(rows); got != "5|1|2GB|1GB" {
		t.Fatalf("unexpected cache fingerprint %q", got)
	}
	var buffer limitedStorageBuffer
	if _, err := buffer.Write(make([]byte, maxStorageOutput)); err != nil {
		t.Fatal(err)
	}
	if _, err := buffer.Write([]byte("x")); err == nil {
		t.Fatal("unbounded command output")
	}
}

func TestStorageInventorySupportsHundredsOfTaggedImages(t *testing.T) {
	var rows []string
	for i := 0; i < 350; i++ {
		rows = append(rows, fmt.Sprintf("sha256:%064x|rundea/test-%d|build|100MB", i, i))
	}
	run := func(_ context.Context, args ...string) (string, error) {
		if strings.Contains(strings.Join(args, " "), "--all") {
			t.Fatal("inventory should not expand intermediate build layers")
		}
		return strings.Join(rows, "\n"), nil
	}
	images, err := storageImages(context.Background(), run)
	if err != nil || len(images) != len(rows) {
		t.Fatalf("large tagged inventory rejected: %d/%d, %v", len(images), len(rows), err)
	}
	if _, err := storageLines(strings.Repeat("row\n", maxStorageRows+1)); err == nil {
		t.Fatal("oversized inventory must not be accepted as complete")
	}
}

func TestStorageOversizedResponsePreservesAggregateAndBlocksCleanup(t *testing.T) {
	s := nodeStorageSnapshot{
		MemoryTotalBytes: 4096, MemoryAvailableBytes: 1024,
		Summary: []storageSummary{{Type: "Images", Size: "20GB"}},
		CleanupInventoryComplete: true,
	}
	for i := 0; i < maxStorageRows; i++ {
		s.Images = append(s.Images, storageImage{Tag: strings.Repeat("a", 250), ImageID: "sha256:"+strings.Repeat("a",64), Size:"100MB"})
		s.Containers = append(s.Containers, storageContainer{ID:strings.Repeat("a",64),ImageID:"sha256:"+strings.Repeat("a",64),Name:strings.Repeat("a",128),WritableSize:strings.Repeat("a",128)})
	}
	s.boundDetails()
	if s.CleanupInventoryComplete || len(s.InventoryWarnings) == 0 || len(s.Images) != 0 || len(s.Containers) != 0 {
		t.Fatal("overflow must return explicit partial inventory, never a deletable subset")
	}
	if s.MemoryTotalBytes != 4096 || len(s.Summary)!=1 || s.Summary[0].Size!="20GB"{
		t.Fatal("aggregate evidence was lost on detail overflow")
	}
}
