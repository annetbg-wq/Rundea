package main

import (
	"context"
"errors"
	"fmt"
	"strings"
	"testing"
	"time"
)

func TestPlatformStorageRetentionAndProtectedReferences(t *testing.T) {
	revisions:=[]string{strings.Repeat("a",40),strings.Repeat("b",40),strings.Repeat("c",40),strings.Repeat("d",40),strings.Repeat("e",40),strings.Repeat("f",40)}
	policy:=&storagePlatformPolicy{RetainedRevisions:revisions[:3],AvailableRevision:revisions[4]}
	images:=[]storageImage{}
	containers:=[]storageContainer{}
	for i, rev:=range revisions{
		for j,role:=range []string{"api","web"}{
			im:=storageImage{Tag:"ghcr.io/annetbg-wq/rundea-"+role+":"+rev,ImageID:fmt.Sprintf("sha256:%064x",i*2+j+1),PlatformRevision:rev,PlatformCreatedAt:time.Date(2027,1,7-i,0,0,0,0,time.UTC).Format(time.RFC3339)}
			if i==5{im.PlatformCreatedAt="2027-01-08T00:00:00Z"}
			images=append(images,im)
			if i==0{containers=append(containers,storageContainer{ImageID:im.ImageID,Running:true,PlatformRole:role})}
		}
	}
	// Stopped containers protect image IDs even outside the rollback window.
	containers=append(containers,storageContainer{ImageID:images[6].ImageID})
	candidates,err:=platformStorageCandidates(images,containers,policy)
	if err!=nil||len(candidates)!=1||candidates[images[7].Tag]!=images[7].ImageID{t.Fatalf("unexpected safe platform candidates %v, %v",candidates,err)}
	if _,err:=platformStorageCandidates(images,containers[:1],policy);err==nil{t.Fatal("missing active web must prevent cleanup")}
	if _,err:=platformStorageCandidates(append(append([]storageImage{},images[:4]...),images[5:]...),containers,policy);err==nil{t.Fatal("missing retained API must prevent cleanup")}
	images[7].PlatformRevision=""
	if got,err:=platformStorageCandidates(images,containers,policy);err!=nil||len(got)!=0{t.Fatalf("unverified old label must protect tag %v %v",got,err)}
}

func TestBuildResidueFingerprintProtectsRuntimeAndMounts(t *testing.T) {
	id:=strings.Repeat("1",64)
	image:="sha256:"+strings.Repeat("2",64)
	now:=time.Date(2027,1,1,12,0,0,0,time.UTC)
	created:="2027-01-01T10:00:00Z"
	finished:="2027-01-01T10:05:00Z"
	fields:=[]string{id,image,"false","1024000000","","exited","137",created,finished,"no","0","0","0","0","0",image,"false","default","0","0","","",""}
	base:=storageContainer{ID:id,ImageID:image,MemoryLimitBytes:1024000000}
	c:=base
	parseStorageContainerDetails(&c,fields,now)
	candidate:=storageBuildCandidate{ID:id,ImageID:image,DeploymentID:storageTestDeployment,CreatedAt:created,FinishedAt:finished,ExitCode:137}
	if !matchStorageBuildCandidate(c,candidate){t.Fatal("valid exited build fingerprint not recognized")}
	for _,bad:=range []struct{index int;value string}{{5,"running"},{6,"0"},{9,"always"},{10,"1"},{11,"1"},{12,"1"},{13,"1"},{14,"1"},{15,"postgres:17"},{16,"true"},{17,"host"},{18,"1"},{19,"1"}}{
		changed:=append([]string{},fields...)
		changed[bad.index]=bad.value
		v:=base
		parseStorageContainerDetails(&v,changed,now)
		if v.BuildResidue!=nil{t.Fatalf("protected container accepted at field %d",bad.index)}
	}
	v:=base;v.Managed=true
	parseStorageContainerDetails(&v,fields,now)
	if v.BuildResidue!=nil{t.Fatal("managed container accepted")}
	v=base
	parseStorageContainerDetails(&v,fields,now.Add(-2*time.Hour))
	if v.BuildResidue!=nil{t.Fatal("recent container accepted")}
	candidate.ExitCode=1
	if matchStorageBuildCandidate(c,candidate){t.Fatal("changed fingerprint accepted")}
	// A recheck refuses if Docker reports the container now running.
	fields[2]="true"
	run:=func(_ context.Context,args ...string)(string,error){return strings.Join(fields,"|"),nil}
	if recheckStorageBuildCandidate(context.Background(),run,candidate){t.Fatal("running container accepted")}
}

func TestExtendedStorageUnavailablePreservesOriginalInventory(t *testing.T) {
	id:=strings.Repeat("1",64)
	image:="sha256:"+strings.Repeat("2",64)
	run:=func(_ context.Context,args ...string)(string,error){
		switch args[0] {
		case "ps": return id+"|test|1MB",nil
		case "inspect":
			if args[4]==storageContainerBaseInspectFormat {return id+"|"+image+"|true|0|true",nil}
			return "",errors.New("optional Docker inspect data unavailable")
		default: return "",errors.New("unexpected Docker command")
		}
	}
	got,extendedOK,err:=storageContainers(context.Background(),run,false)
	if err!=nil||extendedOK||len(got)!=1||got[0].ImageID!=image||!got[0].Running||!got[0].Managed||got[0].BuildResidue!=nil||got[0].PlatformRole!="" {
		t.Fatalf("base inventory not preserved: %v %v %v",got,extendedOK,err)
	}
}

func TestLegacyPlatformProofMatchesExactRegistryConfigDigest(t *testing.T) {
	rev:=strings.Repeat("a",40)
	tag:="ghcr.io/annetbg-wq/rundea-api:"+rev
	id:="sha256:"+strings.Repeat("b",64)
	digest:="sha256:"+strings.Repeat("c",64)
	manifest:=fmt.Sprintf(`{"Ref":%q,"Descriptor":{"digest":%q},"SchemaV2Manifest":{"schemaVersion":2,"config":{"digest":%q,"mediaType":"application/vnd.docker.container.image.v1+json"}}}`,tag,digest,id)
	if !platformManifestMatches(manifest,tag,id)||!platformManifestMatches("["+manifest+"]",tag,id){t.Fatal("exact registry config digest was not verified")}
	for _,bad:=range []string{strings.ReplaceAll(manifest,id,"sha256:"+strings.Repeat("d",64)),strings.ReplaceAll(manifest,tag,"other/repo:tag"),strings.ReplaceAll(manifest,"application/vnd.docker.container.image.v1+json","unknown"),"{}","[]"}{
		if platformManifestMatches(bad,tag,id){t.Fatal("unverified manifest accepted")}
	}
	im:=storageImage{Tag:tag,ImageID:id,PlatformCreatedAt:"2026-12-01T00:00:00Z",PlatformLegacyCandidate:true}
	images:=[]storageImage{im}
	calls:=0
	run:=func(_ context.Context,args ...string)(string,error){
		calls++
		if strings.Join(args," ")!="manifest inspect --verbose "+tag{t.Fatal("unexpected registry command")}
		return manifest,nil
	}
	verifyLegacyPlatformMetadata(context.Background(),run,images,map[string]string{tag:"sha256:"+strings.Repeat("e",64)})
	if calls!=0||images[0].PlatformRevision!=""{t.Fatal("stale identity was verified")}
	verifyLegacyPlatformMetadata(context.Background(),run,images,map[string]string{tag:id})
	if calls!=1||images[0].PlatformRevision!=rev||images[0].PlatformProof!="registry-config-digest"{t.Fatal("valid legacy proof missing")}
}
