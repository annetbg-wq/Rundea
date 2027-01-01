package main

import (
	"context"
	"errors"
	"regexp"
	"strconv"
	"strings"
	"time"
)

// Only these immutable Control Plane tags are in scope. The local Docker
// revision label must independently match the tag before considering deletion.
var platformStorageTag = regexp.MustCompile(`^ghcr\.io/annetbg-wq/rundea-(api|web):([0-9a-f]{40})$`)
var platformStorageSHA = regexp.MustCompile(`^[0-9a-f]{40}$`)
var storageContainerID = regexp.MustCompile(`^[0-9a-f]{64}$`)

type storagePlatformPolicy struct {
	RetainedRevisions []string `json:"retainedRevisions"`
	AvailableRevision string `json:"availableRevision,omitempty"`
}

type storageBuildResidue struct {
	CreatedAt string `json:"createdAt"`
	FinishedAt string `json:"finishedAt"`
	ExitCode int `json:"exitCode"`
}

type storageBuildCandidate struct {
	ID string `json:"id"`
	ImageID string `json:"imageId"`
	DeploymentID string `json:"deploymentId"`
	CreatedAt string `json:"createdAt"`
	FinishedAt string `json:"finishedAt"`
	ExitCode int `json:"exitCode"`
}

// Query only immutable image identity, revision label and creation time; never
// relay arbitrary image labels or environment. Missing metadata protects a tag.
func storagePlatformMetadata(ctx context.Context, run storageRunner, images []storageImage) {
	ids := []string{}
	seen := map[string]bool{}
	for _, im := range images {
		if platformStorageTag.MatchString(im.Tag) && !seen[im.ImageID] {
			ids = append(ids, im.ImageID)
			seen[im.ImageID] = true
		}
	}
	if len(ids) == 0 { return }
	out, err := run(ctx, append([]string{"image", "inspect", "--format", "{{.Id}}|{{.Created}}|{{with index .Config \"Labels\"}}{{index . \"org.opencontainers.image.revision\"}}{{end}}"}, ids...)...)
	if err != nil { return }
	rows, err := storageLines(out)
	if err != nil || len(rows)!=len(ids) { return }
	type meta struct { at, revision string }
	metadata := map[string]meta{}
	for _, row := range rows {
		f := strings.Split(row, "|")
		if len(f)!=3 || !seen[f[0]] { return }
		if _, exists:=metadata[f[0]];exists{return}
		if _, err:=time.Parse(time.RFC3339Nano,f[1]);err!=nil{return}
		metadata[f[0]]=meta{f[1],f[2]}
	}
	for i:=range images {
		m:=platformStorageTag.FindStringSubmatch(images[i].Tag)
		if m==nil{continue}
		v:=metadata[images[i].ImageID]
		if v.revision==m[2] && platformStorageSHA.MatchString(v.revision){
			images[i].PlatformRevision=v.revision
			images[i].PlatformCreatedAt=v.at
		}
	}
}

// Current and two actual successful predecessors must have complete, verified
// image pairs. Protect every tag with a referenced image, all unknown or newer
// tags, and any pending/available revision. Active Compose API/Web identities
// must match the current revision on THIS node.
func platformStorageCandidates(images []storageImage, containers []storageContainer, policy *storagePlatformPolicy) (map[string]string,error) {
	if policy==nil||len(policy.RetainedRevisions)!=3{return nil,errors.New("platform rollback history unavailable")}
	protected:=map[string]bool{}
	for _,rev:=range policy.RetainedRevisions{
		if !platformStorageSHA.MatchString(rev)||protected[rev]{return nil,errors.New("invalid protected platform revisions")}
		protected[rev]=true
	}
	if policy.AvailableRevision!=""{
		if !platformStorageSHA.MatchString(policy.AvailableRevision){return nil,errors.New("invalid available platform revision")}
		protected[policy.AvailableRevision]=true
	}
	byTag:=map[string]storageImage{}
	for _,im:=range images{byTag[im.Tag]=im}
	refs:=map[string]bool{}
	for _,c:=range containers{refs[c.ImageID]=true}
	var cutoff time.Time
	for _,rev:=range policy.RetainedRevisions{
		for _,role:=range []string{"api","web"}{
			im,ok:=byTag["ghcr.io/annetbg-wq/rundea-"+role+":"+rev]
			at,err:=time.Parse(time.RFC3339Nano,im.PlatformCreatedAt)
			if !ok||err!=nil||im.PlatformRevision!=rev{return nil,errors.New("protected platform image pair is missing or unverifiable")}
			if cutoff.IsZero()||at.Before(cutoff){cutoff=at}
			if rev==policy.RetainedRevisions[0]{
				matches:=0
				for _,c:=range containers{if c.Running&&c.PlatformRole==role&&c.ImageID==im.ImageID{matches++}}
				if matches!=1{return nil,errors.New("active platform pair does not match expected revision")}
			}
		}
	}
	result:=map[string]string{}
	for _,im:=range images{
		m:=platformStorageTag.FindStringSubmatch(im.Tag)
		if m==nil||protected[m[2]]||refs[im.ImageID]||im.PlatformRevision!=m[2]{continue}
		at,err:=time.Parse(time.RFC3339Nano,im.PlatformCreatedAt)
		if err==nil&&at.Before(cutoff){result[im.Tag]=im.ImageID}
	}
	return result,nil
}

// The Docker inspect projection is intentionally narrow; it never returns
// command lines, environment variables, mount paths or arbitrary labels.
// The fingerprint is only emitted for exited, unlabelled, mount-free,
// non-restarting containers whose configured image is the exact image ID.
const storageContainerBaseInspectFormat = `{{.Id}}|{{.Image}}|{{.State.Running}}|{{.HostConfig.Memory}}|{{index .Config.Labels "rundea.managed"}}`

const storageContainerInspectFormat = `{{.Id}}|{{.Image}}|{{.State.Running}}|{{.HostConfig.Memory}}|{{with index .Config "Labels"}}{{index . "rundea.managed"}}{{end}}|{{.State.Status}}|{{.State.ExitCode}}|{{.Created}}|{{.State.FinishedAt}}|{{.HostConfig.RestartPolicy.Name}}|{{if .Mounts}}{{len .Mounts}}{{else}}0{{end}}|{{with index .HostConfig "Binds"}}{{len .}}{{else}}0{{end}}|{{with index .HostConfig "VolumesFrom"}}{{len .}}{{else}}0{{end}}|{{with index .Config "Labels"}}{{len .}}{{else}}0{{end}}|{{with index .HostConfig "PortBindings"}}{{len .}}{{else}}0{{end}}|{{.Config.Image}}|{{.HostConfig.Privileged}}|{{.HostConfig.NetworkMode}}|{{.RestartCount}}|{{with index .Config "Volumes"}}{{len .}}{{else}}0{{end}}|{{with index .Config "Labels"}}{{index . "com.docker.compose.project"}}{{end}}|{{with index .Config "Labels"}}{{index . "com.docker.compose.service"}}{{end}}|{{with index .State "Health"}}{{index . "Status"}}{{end}}`

// Extended evidence is optional for the original diagnostic/cleanup path.
// Never replace a valid base inventory with incomplete extended metadata.
func enrichStorageContainers(ctx context.Context, run storageRunner, containers []storageContainer, ids []string, byID map[string]int) bool {
	out, err := run(ctx, append([]string{"inspect","--type","container","--format",storageContainerInspectFormat}, ids...)...)
	if err != nil { return false }
	lines, err := storageLines(out)
	if err != nil || len(lines) != len(ids) { return false }
	updated := append([]storageContainer{}, containers...)
	seen := map[string]bool{}
	now := time.Now()
	for _, line := range lines {
		f := strings.Split(line, "|")
		if len(f) != 23 { return false }
		i, ok := byID[f[0]]
		if !ok || seen[f[0]] { return false }
		seen[f[0]] = true
		c := &updated[i]
		memory, err := strconv.ParseUint(f[3],10,64)
		if err != nil || c.ID != f[0] || c.ImageID != f[1] || strconv.FormatBool(c.Running) != f[2] ||
			c.MemoryLimitBytes != memory || c.Managed != (f[4]=="true") { return false }
		parseStorageContainerDetails(c,f,now)
	}
	copy(containers,updated)
	return true
}

func parseStorageContainerDetails(c *storageContainer, f []string, now time.Time) {
	if len(f)!=23{return}
	if c.Running && f[20]=="rundea-staging" && (f[21]=="api"||f[21]=="web") && f[22]=="healthy"{
		c.PlatformRole=f[21]
	}
	// Reject even unlabelled containers if there is any hint of persistent
	// state or runtime ownership. Unknown historical containers remain protected.
	if c.Running||c.Managed||f[5]!="exited"||(f[9]!="no"&&f[9]!="")||
		f[10]!="0"||f[11]!="0"||f[12]!="0"||f[13]!="0"||f[14]!="0"||
		f[16]!="false"||(f[17]!="default"&&f[17]!="bridge")||f[18]!="0"||f[19]!="0"||
		(f[15]!=c.ImageID&&"sha256:"+f[15]!=c.ImageID)||c.MemoryLimitBytes==0||c.MemoryLimitBytes>buildMemoryLimitBytes{return}
	exitCode,err:=strconv.Atoi(f[6])
	created,createdErr:=time.Parse(time.RFC3339Nano,f[7])
	finished,finishedErr:=time.Parse(time.RFC3339Nano,f[8])
	if err!=nil||exitCode<=0||exitCode>255||createdErr!=nil||finishedErr!=nil||finished.Before(created)||now.Sub(finished)<15*time.Minute{return}
	c.BuildResidue=&storageBuildResidue{CreatedAt:f[7],FinishedAt:f[8],ExitCode:exitCode}
}

func matchStorageBuildCandidate(c storageContainer, candidate storageBuildCandidate) bool {
	return storageContainerID.MatchString(candidate.ID)&&storageImageID.MatchString(candidate.ImageID)&&
		metricDeploymentIDPattern.MatchString(candidate.DeploymentID)&&c.ID==candidate.ID&&c.ImageID==candidate.ImageID&&
		c.BuildResidue!=nil&&c.BuildResidue.CreatedAt==candidate.CreatedAt&&c.BuildResidue.FinishedAt==candidate.FinishedAt&&c.BuildResidue.ExitCode==candidate.ExitCode
}

func recheckStorageBuildCandidate(ctx context.Context,run storageRunner,candidate storageBuildCandidate) bool {
	if !storageContainerID.MatchString(candidate.ID){return false}
	out,err:=run(ctx,"inspect","--type","container","--format",storageContainerInspectFormat,candidate.ID)
	if err!=nil{return false}
	f:=strings.Split(out,"|")
	if len(f)!=23||f[0]!=candidate.ID||f[1]!=candidate.ImageID||f[2]!="false"{return false}
	memory,err:=strconv.ParseUint(f[3],10,64)
	if err!=nil{return false}
	c:=storageContainer{ID:f[0],ImageID:f[1],Managed:f[4]=="true",MemoryLimitBytes:memory}
	parseStorageContainerDetails(&c,f,time.Now())
	return matchStorageBuildCandidate(c,candidate)
}
